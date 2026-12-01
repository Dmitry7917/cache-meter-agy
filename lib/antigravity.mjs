/**
 * Interfaces with Antigravity local state:
 * - appData directory & brain transcripts
 * - conversation_summaries.db (via node:sqlite read-only)
 * - LanguageServerService/GetUserStatus (live model quotas & plan credits)
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  addTokens,
  baseName,
  CACHE_COST_MULTIPLIER,
  cacheColor,
  cacheHitPercent,
  contextColor,
  formatClock,
  formatReset,
  formatTokens,
  formatTtlLabel,
  inputEquivalent,
  limitColor,
  NO_TOKENS,
  totalTokens,
} from './format.mjs';
import { getKeepaliveStatus } from './store.mjs';
import { readTranscriptAnalysis, statOf, transcriptPathFor } from './transcript.mjs';

let cachedUserStatus = { fetchedAt: 0, data: null };
const USER_STATUS_TTL_MS = 10_000;

export function findAppDataDir() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dataDir) {
    for (let d = dataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        const appData = dirname(d);
        if (existsSync(join(appData, 'brain'))) return appData;
      }
    }
  }
  const primary = join(homedir(), '.gemini', 'antigravity');
  if (existsSync(join(primary, 'brain'))) return primary;

  const geminiRoot = join(homedir(), '.gemini');
  try {
    for (const name of readdirSync(geminiRoot)) {
      const candidate = join(geminiRoot, name);
      if (existsSync(join(candidate, 'brain'))) return candidate;
    }
  } catch {
    // ignore
  }
  return primary;
}

export function parseWorkspaceProject(workspaceUrisJson) {
  try {
    const arr = JSON.parse(workspaceUrisJson || '[]');
    if (Array.isArray(arr) && arr.length > 0 && typeof arr[0] === 'string') {
      const uri = arr[0].replace(/^file:\/\//, '');
      return { uri, name: baseName(uri) || uri };
    }
  } catch {
    // ignore
  }
  return { uri: '', name: 'Без проекта' };
}

function parseDbTimestamp(iso) {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function mapSummaryRow(r) {
  const proj = parseWorkspaceProject(r.workspace_uris);
  return {
    id: r.conversation_id,
    title: r.title || r.preview || r.conversation_id.slice(0, 8),
    stepCount: Number(r.step_count) || 0,
    lastModifiedMs: parseDbTimestamp(r.last_modified_time),
    lastUserInputMs: parseDbTimestamp(r.last_user_input_time),
    projectUri: proj.uri,
    projectName: proj.name,
    status: r.status || '',
    isRunning: r.status === 'CASCADE_RUN_STATUS_RUNNING',
    parentId: r.parent_conversation_id || '',
    agentName: r.agent_name || '',
  };
}

const SUMMARY_COLUMNS = `conversation_id, title, preview, step_count, last_modified_time,
                last_user_input_time, workspace_uris, status, parent_conversation_id, agent_name`;

function openSummariesDbReadOnly(appDataDir) {
  const dbPath = join(appDataDir, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 500;');
  return db;
}

export function listConversationsFromDb(appDataDir, limit = 150) {
  let db = null;
  try {
    db = openSummariesDbReadOnly(appDataDir);
    if (!db) return [];
    const rows = db
      .prepare(
        `SELECT ${SUMMARY_COLUMNS}
         FROM conversation_summaries
         ORDER BY last_modified_time DESC
         LIMIT ?`,
      )
      .all(limit);
    return rows.map(mapSummaryRow);
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function listConversationsByIds(appDataDir, ids) {
  if (!ids.length) return [];
  let db = null;
  try {
    db = openSummariesDbReadOnly(appDataDir);
    if (!db) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT ${SUMMARY_COLUMNS}
         FROM conversation_summaries
         WHERE conversation_id IN (${placeholders})`,
      )
      .all(...ids);
    return rows.map(mapSummaryRow);
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function parseAnnotationViewTime(appDataDir, convId) {
  const p = join(appDataDir, 'annotations', `${convId}.pbtxt`);
  if (!existsSync(p)) return 0;
  try {
    const raw = readFileSync(p, 'utf-8');
    const m = raw.match(/last_user_view_time\s*:\s*\{\s*seconds\s*:\s*(\d+)(?:\s+nanos\s*:\s*(\d+))?/);
    if (!m) return 0;
    const ms = Number(m[1]) * 1000 + Math.floor(Number(m[2] || 0) / 1e6);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  } catch {
    return 0;
  }
}

function listRecentViewedIds(appDataDir, limit = 20) {
  const dir = join(appDataDir, 'annotations');
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.pbtxt'))
      .map((name) => ({
        id: name.slice(0, -'.pbtxt'.length),
        mtime: statOf(join(dir, name)).mtime,
      }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
      .map((x) => x.id);
  } catch {
    return [];
  }
}

function compareConversationsByFocus(a, b) {
  if (b.focusMs !== a.focusMs) return b.focusMs - a.focusMs;
  if (b.isRunning !== a.isRunning) return (b.isRunning ? 1 : 0) - (a.isRunning ? 1 : 0);
  return b.lastModifiedMs - a.lastModifiedMs;
}

function loadCandidateConversations(appDataDir, limit = 60) {
  const byId = new Map();
  for (const c of listConversationsFromDb(appDataDir, limit)) {
    if (!c.parentId) byId.set(c.id, c);
  }
  const missingViewedIds = listRecentViewedIds(appDataDir, 20).filter((id) => !byId.has(id));
  for (const c of listConversationsByIds(appDataDir, missingViewedIds)) {
    if (!c.parentId) byId.set(c.id, c);
  }

  return [...byId.values()]
    .map((c) => {
      const lastUserViewMs = parseAnnotationViewTime(appDataDir, c.id);
      const userTouchMs = Math.max(lastUserViewMs, c.lastUserInputMs);
      const focusMs = userTouchMs > 0 ? userTouchMs : c.lastModifiedMs;
      return { ...c, lastUserViewMs, focusMs };
    })
    .sort(compareConversationsByFocus);
}

export function findSubagentConversations(appDataDir, parentConvId) {
  const dbPath = join(appDataDir, 'conversation_summaries.db');
  const results = new Map();

  if (existsSync(dbPath)) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 500;');
      const rows = db
        .prepare(
          `SELECT conversation_id, title, preview, status, agent_name, last_modified_time
           FROM conversation_summaries
           WHERE parent_conversation_id = ?
           ORDER BY last_modified_time DESC`,
        )
        .all(parentConvId);
      for (const r of rows) {
        results.set(r.conversation_id, {
          id: r.conversation_id,
          name: r.agent_name || r.title || r.conversation_id.slice(0, 8),
          role: 'subagent',
          isRunning: r.status === 'CASCADE_RUN_STATUS_RUNNING',
          status: r.status || '',
        });
      }
    } catch {
      // ignore
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  // Also check native swarm roster if present.
  const membersPath = join(appDataDir, 'brain', parentConvId, '.system_generated', 'swarm', 'members.json');
  if (existsSync(membersPath)) {
    try {
      const roster = JSON.parse(readFileSync(membersPath, 'utf-8'));
      for (const [name, m] of Object.entries(roster?.members || {})) {
        const cid = m?.conversation_id;
        if (!cid || cid === parentConvId) continue;
        const existing = results.get(cid);
        results.set(cid, {
          id: cid,
          name,
          role: m?.role || 'swarm',
          isRunning: existing?.isRunning || (!m?.killed && m?.wake_mode !== 'sleeping'),
          status: m?.killed ? 'KILLED' : existing?.status || '',
        });
      }
    } catch {
      // ignore
    }
  }

  return [...results.values()];
}

export function resolveActiveConversationId(
  appDataDir,
  preferredId = '',
  workspaceUris = [],
  preloadedConvs = null,
) {
  if (preferredId && existsSync(transcriptPathFor(appDataDir, preferredId))) {
    return preferredId;
  }
  const convs = preloadedConvs || loadCandidateConversations(appDataDir, 60);
  const wsSet = new Set((workspaceUris || []).map((u) => String(u).replace(/^file:\/\//, '')));
  if (wsSet.size > 0) {
    const bestInWs = convs.find(
      (c) => wsSet.has(c.projectUri) && existsSync(transcriptPathFor(appDataDir, c.id)),
    );
    if (bestInWs) return bestInWs.id;
  }
  const bestWithTranscript = convs.find((c) => existsSync(transcriptPathFor(appDataDir, c.id)));
  if (bestWithTranscript) return bestWithTranscript.id;

  // Fallback: newest transcript mtime in brain/
  try {
    const brainDir = join(appDataDir, 'brain');
    let best = '';
    let bestMtime = 0;
    for (const id of readdirSync(brainDir)) {
      const st = statOf(transcriptPathFor(appDataDir, id));
      if (st.size > 0 && st.mtime > bestMtime) {
        bestMtime = st.mtime;
        best = id;
      }
    }
    return best;
  } catch {
    return '';
  }
}

/**
 * Groups model configs from GetUserStatus into clean quota buckets.
 */
export function groupQuotaBuckets(userStatus, now = Date.now()) {
  const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
  const buckets = new Map();

  for (const cfg of configs) {
    const q = cfg?.quotaInfo;
    if (!q || typeof q.remainingFraction !== 'number') continue;
    const label = cfg.label || cfg.modelId || '';
    let groupName = 'Модели';
    if (/gemini/i.test(label) || /orchestrator/i.test(label)) {
      groupName = 'Gemini';
    } else if (/claude/i.test(label) || /gpt/i.test(label)) {
      groupName = 'Claude / OSS';
    }
    const bucketKey = `${groupName}:${q.resetTime || ''}:${q.remainingFraction.toFixed(4)}`;
    if (!buckets.has(bucketKey)) {
      const remainingPct = Math.max(0, Math.min(100, q.remainingFraction * 100));
      const usedPct = Math.round((100 - remainingPct) * 10) / 10;
      buckets.set(bucketKey, {
        group: groupName,
        models: [],
        usedPercent: usedPct,
        remainingPercent: Math.round(remainingPct * 10) / 10,
        resetTime: q.resetTime || '',
        resetLabel: formatReset(q.resetTime, now),
        color: limitColor(usedPct),
      });
    }
    if (label) buckets.get(bucketKey).models.push(label);
  }

  return [...buckets.values()].map((b) => ({
    ...b,
    modelsCount: b.models.length,
    sampleModels: b.models.slice(0, 3),
  }));
}

export async function fetchUserStatus() {
  const now = Date.now();
  if (cachedUserStatus.data && now - cachedUserStatus.fetchedAt < USER_STATUS_TTL_MS) {
    return cachedUserStatus.data;
  }
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return null;

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const res = await fetch(
      `http://${addr}/exa.language_server_pb.LanguageServerService/GetUserStatus`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': csrf,
        },
        body: '{}',
        signal: ctrl.signal,
      },
    );
    clearTimeout(timer);
    if (!res.ok) return cachedUserStatus.data;
    const json = await res.json();
    const status = json?.userStatus || null;
    if (status) {
      cachedUserStatus = { fetchedAt: now, data: status };
    }
    return status;
  } catch {
    return cachedUserStatus.data;
  }
}

export async function buildLiveMeterState({
  conversationId = '',
  workspaceUris = [],
  settings,
  now = Date.now(),
}) {
  const appDataDir = findAppDataDir();
  const allConvs = loadCandidateConversations(appDataDir, 60);
  const defaultActiveId = resolveActiveConversationId(appDataDir, '', workspaceUris, allConvs);
  const activeId = conversationId
    ? resolveActiveConversationId(appDataDir, conversationId, workspaceUris, allConvs)
    : defaultActiveId;
  let convMeta = allConvs.find((c) => c.id === activeId) || null;
  if (!convMeta && activeId) {
    convMeta = listConversationsByIds(appDataDir, [activeId])[0] || null;
  }
  const dropdownConvs = allConvs.slice(0, 20);
  if (convMeta && !dropdownConvs.some((c) => c.id === convMeta.id)) {
    dropdownConvs.unshift(convMeta);
  }
  const tPath = activeId ? transcriptPathFor(appDataDir, activeId) : '';
  const analysis = tPath ? readTranscriptAnalysis(tPath, settings) : null;

  // Subagent aggregation for the active conversation
  const childRefs = activeId ? findSubagentConversations(appDataDir, activeId) : [];
  let agentTokensTotal = { ...NO_TOKENS };
  const subagents = [];
  for (const child of childRefs) {
    const childAnalysis = readTranscriptAnalysis(
      transcriptPathFor(appDataDir, child.id),
      settings,
      { includeFullSizes: false },
    );
    const tok = childAnalysis?.totals || NO_TOKENS;
    agentTokensTotal = addTokens(agentTokensTotal, tok);
    subagents.push({
      id: child.id,
      name: child.name,
      role: child.role,
      isRunning: child.isRunning,
      model: childAnalysis?.lastModel || '',
      requests: childAnalysis?.requestCount || 0,
      tokens: totalTokens(tok),
      hitPercent: childAnalysis?.overallHitPercent || 0,
    });
  }

  const userStatus = await fetchUserStatus();
  const quotas = groupQuotaBuckets(userStatus, now);
  const plan = userStatus?.planStatus
    ? {
        tierName: userStatus?.userTier?.name || userStatus.planStatus.planInfo?.planName || '',
        promptCredits: userStatus.planStatus.availablePromptCredits ?? null,
        monthlyPromptCredits: userStatus.planStatus.planInfo?.monthlyPromptCredits ?? null,
        flowCredits: userStatus.planStatus.availableFlowCredits ?? null,
        monthlyFlowCredits: userStatus.planStatus.planInfo?.monthlyFlowCredits ?? null,
      }
    : null;

  const ttlMs = (settings.ttlMinutes || 15) * 60_000;
  const lastAt = analysis?.lastRequestAt || 0;
  const elapsedMs = lastAt > 0 ? Math.max(0, now - lastAt) : null;
  const leftMs = elapsedMs !== null ? ttlMs - elapsedMs : null;
  const isExpired = leftMs !== null && leftMs <= 0;

  const ctxTokens = analysis?.contextTokens || 0;
  const redTokens = (settings.redK || 400) * 1000;
  const windowTokens = settings.windowTokens || 1_000_000;
  const hasRunningDbSubagent = childRefs.some(
    (c) => c.status === 'CASCADE_RUN_STATUS_RUNNING',
  );
  const agentRunning = Boolean(convMeta?.isRunning || hasRunningDbSubagent);
  const completedAt = !agentRunning ? Math.max(lastAt, convMeta?.lastModifiedMs || 0) : 0;
  const keepalive = getKeepaliveStatus(activeId, analysis, settings, now, {
    isRunning: agentRunning,
    completedAt,
  });

  return {
    now,
    conversationId: activeId,
    defaultConversationId: defaultActiveId,
    isActiveTarget: Boolean(activeId && activeId === defaultActiveId),
    conversationTitle: convMeta?.title || (activeId ? activeId.slice(0, 8) : 'Нет диалога'),
    projectName: convMeta?.projectName || '',
    isRunning: agentRunning,
    conversations: dropdownConvs.map((c) => ({
      id: c.id,
      title: c.title,
      projectName: c.projectName,
      isRunning: c.isRunning,
      lastModifiedMs: c.lastModifiedMs,
    })),
    settings,
    meter: {
      model: analysis?.lastModel || '',
      contextTokens: ctxTokens,
      isContextEstimate: Boolean(analysis?.isContextEstimate),
      windowTokens,
      windowPercent: Math.round((ctxTokens / windowTokens) * 100),
      thresholdPercent: Math.min(100, Math.round((ctxTokens / redTokens) * 100)),
      contextColor: contextColor(ctxTokens, settings),
      overRedThreshold: ctxTokens >= redTokens,
      hitPercent: analysis?.lastHitPercent ?? 0,
      ttlLabel: formatTtlLabel(settings.ttlMinutes),
      ttlMs,
      lastRequestAt: lastAt,
      leftMs,
      isExpired,
      expiredMinutes: isExpired ? Math.floor(-leftMs / 60_000) : 0,
      clockText:
        leftMs === null
          ? '—'
          : isExpired
            ? `истёк ${Math.floor(-leftMs / 60_000)} мин назад`
            : formatClock(leftMs),
      cacheColor: leftMs === null ? '#888' : cacheColor(Math.max(0, leftMs), ttlMs),
      rewriteEstimateTokens: ctxTokens,
      cacheCostMultiplier: CACHE_COST_MULTIPLIER,
    },
    keepalive,
    quotas,
    plan,
    subagents: {
      count: subagents.length,
      runningCount: subagents.filter((s) => s.isRunning).length,
      totalTokens: totalTokens(agentTokensTotal),
      items: subagents,
    },
    session: analysis
      ? {
          requestCount: analysis.requestCount,
          turnCount: analysis.turnCount,
          totals: analysis.totals,
          inputEquivalent: inputEquivalent(analysis.totals),
          overallHitPercent: analysis.overallHitPercent,
          contextHistory: analysis.contextHistory,
          turns: analysis.turns.slice(-25).reverse(),
          losses: analysis.losses.slice(-15).reverse(),
          toolUsage: analysis.toolUsage.slice(0, 20),
          bigResults: analysis.bigResults.slice(0, 10),
          repeatedReads: analysis.repeatedReads.slice(0, 15),
        }
      : null,
  };
}
