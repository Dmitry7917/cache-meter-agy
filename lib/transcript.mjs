/**
 * Parses and summarizes Antigravity conversation transcripts (transcript.jsonl
 * and optional transcript_full.jsonl size inspection) with mtime/size/ino caching.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  addTokens,
  cacheHitPercent,
  cacheLossReason,
  DEFAULT_SETTINGS,
  describeToolCall,
  estimateTokens,
  KEEPALIVE_MARKER,
  NO_TOKENS,
  unquote,
} from './format.mjs';

const parsedCache = new Map(); // path -> { key, ttlMinutes, data }

export function statOf(path) {
  try {
    const s = statSync(path);
    return { mtime: s.mtimeMs, size: s.size, ino: s.ino };
  } catch {
    return { mtime: 0, size: -1, ino: 0 };
  }
}

export function transcriptPathFor(appDataDir, convId) {
  return join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
}

export function fullTranscriptPathFor(transcriptPath) {
  return transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl');
}

function parseTimestamp(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function parseJsonLines(text) {
  const steps = [];
  for (const line of (text || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') steps.push(obj);
    } catch {
      // Torn trailing line while the writer is flushing; picked up on next poll.
    }
  }
  return steps;
}

/**
 * Reads only content lengths for truncated GENERIC steps from transcript_full.jsonl
 * without retaining full step bodies in memory.
 */
function readFullStepSizes(fullPath, neededStepIndices) {
  const sizes = new Map();
  if (!neededStepIndices.size || !existsSync(fullPath)) return sizes;
  try {
    const raw = readFileSync(fullPath, 'utf-8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (neededStepIndices.has(obj.step_index) && typeof obj.content === 'string') {
        sizes.set(obj.step_index, obj.content.length);
      }
    }
  } catch {
    // Optional enrichment; fall back to compact transcript lengths.
  }
  return sizes;
}

function extractFileReadPath(tc) {
  const name = tc?.name || '';
  if (name !== 'read_file' && name !== 'view_file' && name !== 'Read') return null;
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const p = unquote(args.Path || args.AbsolutePath || args.file_path || args.path);
  return p || null;
}

export function analyzeSteps(steps, settings = DEFAULT_SETTINGS, fullSizes = new Map()) {
  const ttlMs = (settings.ttlMinutes || 15) * 60_000;
  const plannerRequests = [];
  const turns = [];
  const contextHistory = [];
  const losses = [];
  const toolUsage = new Map(); // toolName -> { calls, tokens }
  const fileReads = new Map(); // path -> { reads, tokens }
  const bigResults = [];
  const alerts = [];

  let totals = { ...NO_TOKENS };
  let currentTurn = null;
  let pendingToolCalls = [];
  let prevHit = null;
  let lastPlannerStep = null;
  let firstUserTokens = 0;
  let seenFirstUser = false;
  let firstPlannerContext = 0;
  let lastContextTokens = 0;
  let lastContextHitPercent = 0;
  let isContextEstimate = false;
  let lastRealUserStep = null;
  let lastKeepaliveStep = null;

  const ensureTurn = (at) => {
    if (!currentTurn) {
      currentTurn = {
        index: turns.length + 1,
        startedAt: at,
        endedAt: at,
        requests: 0,
        tokens: { ...NO_TOKENS },
        contextTokens: 0,
        hitPercent: 0,
        model: '',
        isComplete: false,
        bigResults: [],
        repeatedFiles: [],
      };
      turns.push(currentTurn);
    }
    return currentTurn;
  };

  for (const step of steps) {
    const at = parseTimestamp(step.created_at);
    const type = step.type;

    if (type === 'USER_INPUT') {
      const contentStr = typeof step.content === 'string' ? step.content : '';
      const isKeepalive = contentStr.includes(KEEPALIVE_MARKER);
      if (isKeepalive) {
        lastKeepaliveStep = { stepIndex: step.step_index, at };
      } else {
        lastRealUserStep = { stepIndex: step.step_index, at };
      }
      if (!seenFirstUser) {
        seenFirstUser = true;
        const firstLen =
          fullSizes.get(step.step_index) ??
          (typeof step.content === 'string' ? step.content.length : 0);
        firstUserTokens = Math.ceil(firstLen / 4);
      }
      if (currentTurn) currentTurn.isComplete = true;
      currentTurn = {
        index: turns.length + 1,
        startedAt: at,
        endedAt: at,
        requests: 0,
        tokens: { ...NO_TOKENS },
        contextTokens: 0,
        hitPercent: 0,
        model: '',
        isComplete: false,
        bigResults: [],
        repeatedFiles: [],
      };
      turns.push(currentTurn);
      pendingToolCalls = [];
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const turn = ensureTurn(at);
      const inputTokens = Number(step.input_tokens) || 0;
      const cacheReadTokens = Number(step.cache_read_tokens) || 0;
      const outputTokens = Number(step.output_tokens) || 0;
      const totalContext = inputTokens + cacheReadTokens;
      const hitPercent = cacheHitPercent(inputTokens, cacheReadTokens);
      const model = step.model || '';
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];

      const reqTokens = { input: inputTokens, read: cacheReadTokens, output: outputTokens };
      totals = addTokens(totals, reqTokens);

      turn.requests += 1;
      turn.tokens = addTokens(turn.tokens, reqTokens);
      turn.endedAt = at || turn.endedAt;
      turn.model = model || turn.model;
      if (totalContext > 0) {
        turn.contextTokens = totalContext;
        turn.hitPercent = hitPercent;
      }
      turn.isComplete = toolCalls.length === 0 && step.status === 'DONE';

      const req = {
        stepIndex: step.step_index,
        at,
        model,
        inputTokens,
        cacheReadTokens,
        outputTokens,
        totalContext,
        hitPercent,
        toolCallsCount: toolCalls.length,
        hasToolCalls: toolCalls.length > 0,
        status: step.status || '',
      };
      plannerRequests.push(req);
      lastPlannerStep = req;

      if (totalContext > 0) {
        if (firstPlannerContext === 0) {
          firstPlannerContext = totalContext;
        }
        lastContextTokens = totalContext;
        lastContextHitPercent = hitPercent;
        isContextEstimate = false;
        contextHistory.push({
          stepIndex: step.step_index,
          at,
          tokens: totalContext,
          hitPercent,
          model,
        });
      }

      if (prevHit && totalContext > 0) {
        const reason = cacheLossReason(prevHit, req, ttlMs);
        if (reason) {
          losses.push({
            at,
            stepIndex: step.step_index,
            hitPercent,
            written: inputTokens,
            reason,
          });
        }
      }
      if (totalContext > 0) {
        prevHit = req;
      }

      pendingToolCalls = [...toolCalls];
      for (const tc of toolCalls) {
        const tName = tc?.name || 'unknown';
        const prevTool = toolUsage.get(tName) || { calls: 0, tokens: 0 };
        prevTool.calls += 1;
        toolUsage.set(tName, prevTool);

        const readPath = extractFileReadPath(tc);
        if (readPath) {
          const prevRead = fileReads.get(readPath) || { reads: 0, tokens: 0 };
          prevRead.reads += 1;
          fileReads.set(readPath, prevRead);
          if (settings.warnRepeatedRead > 0 && prevRead.reads === settings.warnRepeatedRead) {
            const alert = {
              type: 'repeated_read',
              at,
              stepIndex: step.step_index,
              path: readPath,
              reads: prevRead.reads,
            };
            alerts.push(alert);
            turn.repeatedFiles.push({ path: readPath, reads: prevRead.reads });
          }
        }
      }
      continue;
    }

    if (type === 'CHECKPOINT') {
      const inputTokens = Number(step.input_tokens) || 0;
      const cacheReadTokens = Number(step.cache_read_tokens) || 0;
      const outputTokens = Number(step.output_tokens) || 0;
      totals = addTokens(totals, {
        input: inputTokens,
        read: cacheReadTokens,
        output: outputTokens,
      });

      const fullLen = fullSizes.get(step.step_index);
      const charLen = fullLen ?? (typeof step.content === 'string' ? step.content.length : 0);
      const summaryTokens = Math.ceil(charLen / 4);
      const systemOverhead =
        firstPlannerContext > 0 ? Math.max(0, firstPlannerContext - firstUserTokens) : 0;
      const compactedTokens = summaryTokens + systemOverhead;

      if (compactedTokens > 0) {
        lastContextTokens = compactedTokens;
        lastContextHitPercent = 0;
        isContextEstimate = true;
        contextHistory.push({
          stepIndex: step.step_index,
          at,
          tokens: compactedTokens,
          hitPercent: 0,
          model: lastPlannerStep?.model || '',
          estimated: true,
          isCompaction: true,
        });
      }

      // Compaction rewrites the prompt prefix, so a 0% cache hit on the next turn is expected.
      prevHit = null;
      pendingToolCalls = [];
      continue;
    }

    if (type === 'GENERIC' && step.source === 'MODEL') {
      const turn = ensureTurn(at);
      const tc = pendingToolCalls.shift() || null;
      const fullLen = fullSizes.get(step.step_index);
      const charLen = fullLen ?? (typeof step.content === 'string' ? step.content.length : 0);
      const estTokens = Math.ceil(charLen / 4);

      if (tc) {
        const tName = tc.name || 'unknown';
        const usage = toolUsage.get(tName) || { calls: 0, tokens: 0 };
        usage.tokens += estTokens;
        toolUsage.set(tName, usage);

        const readPath = extractFileReadPath(tc);
        if (readPath && fileReads.has(readPath)) {
          fileReads.get(readPath).tokens += estTokens;
        }

        const label = describeToolCall(tc);
        if (estTokens > 0) {
          bigResults.push({ at, stepIndex: step.step_index, label, tokens: estTokens });
          if (settings.warnBigResultK > 0 && estTokens >= settings.warnBigResultK * 1000) {
            turn.bigResults.push({ label, tokens: estTokens, stepIndex: step.step_index });
            alerts.push({
              type: 'big_result',
              at,
              stepIndex: step.step_index,
              label,
              tokens: estTokens,
            });
          }
        }
      }
    }
  }

  bigResults.sort((a, b) => b.tokens - a.tokens);

  const toolsSorted = [...toolUsage.entries()]
    .map(([name, v]) => ({ name, calls: v.calls, tokens: v.tokens }))
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls);

  const fileReadsSorted = [...fileReads.entries()]
    .map(([path, v]) => ({ path, reads: v.reads, tokens: v.tokens }))
    .sort((a, b) => b.tokens - a.tokens || b.reads - a.reads);

  const repeatedReads = fileReadsSorted
    .filter((r) => r.reads >= 2)
    .sort((a, b) => b.reads - a.reads || b.tokens - a.tokens);

  const latestReq = plannerRequests[plannerRequests.length - 1] || null;

  return {
    stepCount: steps.length,
    requestCount: plannerRequests.length,
    turnCount: turns.length,
    totals,
    overallHitPercent: cacheHitPercent(totals.input, totals.read),
    contextTokens: lastContextTokens,
    isContextEstimate,
    lastHitPercent: lastContextHitPercent,
    lastRequestAt: latestReq?.at || 0,
    lastModel: latestReq?.model || '',
    lastPlannerStep,
    lastRealUserStep,
    lastKeepaliveStep,
    keepaliveSentForLastUser: Boolean(
      lastRealUserStep && lastKeepaliveStep && lastKeepaliveStep.stepIndex > lastRealUserStep.stepIndex,
    ),
    turns,
    lastTurn: turns[turns.length - 1] || null,
    contextHistory,
    losses,
    toolUsage: toolsSorted,
    fileUsage: fileReadsSorted,
    bigResults: bigResults.slice(0, 10),
    repeatedReads: repeatedReads.slice(0, 15),
    alerts,
  };
}

/**
 * Reads and analyzes a transcript file on disk, using an mtime/size/ino cache.
 */
export function readTranscriptAnalysis(transcriptPath, settings = DEFAULT_SETTINGS, options = {}) {
  const { includeFullSizes = true } = options;
  const st = statOf(transcriptPath);
  if (st.size < 0) return null;

  const key = `${st.mtime}:${st.size}:${st.ino}:${settings.ttlMinutes}:${settings.warnBigResultK}:${settings.warnRepeatedRead}:${includeFullSizes}`;
  const cached = parsedCache.get(transcriptPath);
  if (cached && cached.key === key) {
    return cached.data;
  }

  let raw;
  try {
    raw = readFileSync(transcriptPath, 'utf-8');
  } catch {
    return null;
  }

  const steps = parseJsonLines(raw);
  let fullSizes = new Map();
  if (includeFullSizes) {
    let lastUserIdx = 0;
    if (includeFullSizes === 'recent') {
      for (let i = steps.length - 1; i >= 0; i--) {
        if (steps[i].type === 'USER_INPUT') {
          lastUserIdx = i;
          break;
        }
      }
    }
    const truncatedSteps = new Set();
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (!Array.isArray(s.truncated_fields) || !s.truncated_fields.includes('content')) {
        continue;
      }
      const needed =
        includeFullSizes === 'recent'
          ? s.step_index === 0 || s.type === 'CHECKPOINT' || (s.type === 'GENERIC' && i >= lastUserIdx)
          : s.type === 'GENERIC' || s.type === 'CHECKPOINT' || s.step_index === 0;
      if (needed) {
        truncatedSteps.add(s.step_index);
      }
    }
    if (truncatedSteps.size > 0) {
      fullSizes = readFullStepSizes(fullTranscriptPathFor(transcriptPath), truncatedSteps);
    }
  }

  const data = analyzeSteps(steps, settings, fullSizes);
  parsedCache.set(transcriptPath, { key, data });
  if (parsedCache.size > 128) {
    parsedCache.delete(parsedCache.keys().next().value);
  }
  return data;
}
