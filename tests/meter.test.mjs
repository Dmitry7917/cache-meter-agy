import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { evaluateHook } from '../hooks/hook.mjs';
import { resolveActiveConversationId } from '../lib/antigravity.mjs';
import {
  cacheColor,
  cacheHitPercent,
  cacheLossReason,
  contextColor,
  DEFAULT_SETTINGS,
  describeToolCall,
  formatClock,
  formatTokens,
  GREEN,
  inputEquivalent,
  KEEPALIVE_PROMPT,
  ORANGE,
  RED,
  turnSummaryLine,
  YELLOW,
} from '../lib/format.mjs';
import { getKeepaliveStatus, setDataDir, tryClaimKeepalive } from '../lib/store.mjs';
import { analyzeSteps } from '../lib/transcript.mjs';

test('format helpers and color thresholds', () => {
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(25_400), '25k');
  assert.equal(formatTokens(1_460_000), '1.5M');
  assert.equal(formatClock(65_000), '1:05');
  assert.equal(cacheHitPercent(10_000, 90_000), 90);
  assert.equal(contextColor(100_000, DEFAULT_SETTINGS), GREEN);
  assert.equal(contextColor(220_000, DEFAULT_SETTINGS), YELLOW);
  assert.equal(contextColor(320_000, DEFAULT_SETTINGS), ORANGE);
  assert.equal(contextColor(410_000, DEFAULT_SETTINGS), RED);
  assert.equal(cacheColor(600_000, 900_000), GREEN);
  assert.equal(cacheColor(300_000, 900_000), YELLOW);
  assert.equal(cacheColor(150_000, 900_000), ORANGE);
  assert.equal(cacheColor(30_000, 900_000), RED);
  assert.equal(inputEquivalent({ input: 1000, read: 10_000, output: 200 }), 3000);
});

test('describeToolCall unquotes JSON-quoted args', () => {
  const label = describeToolCall({
    name: 'read_file',
    args: { Path: '"/home/user/project/SKILL.md"' },
  });
  assert.equal(label, 'read_file SKILL.md');
});

test('cacheLossReason detects model switch within TTL', () => {
  const reason = cacheLossReason(
    { at: 1000, model: 'gemini-4-hydrogen-high', hitPercent: 95, totalContext: 50_000 },
    { at: 60_000, model: 'claude-opus-5-5-high', hitPercent: 0, totalContext: 50_000 },
    900_000,
  );
  assert.match(reason, /смена модели/);
});

test('analyzeSteps tracks turns, big outputs, repeated reads, and losses', () => {
  const bigBody = 'x'.repeat(70_000); // ~17.5k tokens
  const steps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-11-29T10:00:00Z',
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-29T10:00:05Z',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 20_000,
      cache_read_tokens: 0,
      output_tokens: 300,
      tool_calls: [
        { name: 'read_file', args: { Path: '"/app/foo.ts"' } },
        { name: 'read_file', args: { Path: '"/app/foo.ts"' } },
        { name: 'read_file', args: { Path: '"/app/foo.ts"' } },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      source: 'MODEL',
      created_at: '2026-11-29T10:00:06Z',
      content: bigBody,
    },
    {
      step_index: 3,
      type: 'GENERIC',
      source: 'MODEL',
      created_at: '2026-11-29T10:00:06Z',
      content: 'small',
    },
    {
      step_index: 4,
      type: 'GENERIC',
      source: 'MODEL',
      created_at: '2026-11-29T10:00:06Z',
      content: 'small',
    },
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-29T10:00:10Z',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 25_000,
      cache_read_tokens: 20_000,
      output_tokens: 500,
      tool_calls: [],
    },
  ];

  const res = analyzeSteps(steps, DEFAULT_SETTINGS);
  assert.equal(res.turnCount, 1);
  assert.equal(res.requestCount, 2);
  assert.equal(res.contextTokens, 45_000);
  assert.equal(res.lastHitPercent, 44);
  assert.equal(res.losses.length, 1);
  assert.equal(res.repeatedReads[0].reads, 3);
  assert.equal(res.lastTurn.bigResults.length, 1);
  assert.match(turnSummaryLine(res.lastTurn, res.contextTokens, DEFAULT_SETTINGS), /ответ: 2 запроса/);
});

test('evaluateHook emits deduplicated PostInvocation and PreInvocation user_markdown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-hook-test-'));
  try {
    setDataDir(dir);
    const tPath = join(dir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-29T10:00:00Z' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T10:00:05Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 10_000,
        cache_read_tokens: 110_000,
        output_tokens: 400,
        tool_calls: [],
      }),
    ];
    writeFileSync(tPath, `${lines.join('\n')}\n`, 'utf-8');

    const post1 = evaluateHook({
      hookEventName: 'PostInvocation',
      conversationId: 'conv-1',
      transcriptPath: tPath,
    });
    assert.ok(post1.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown.includes('ответ: 1 запрос'));

    // Second invocation for same step is deduplicated
    const post2 = evaluateHook({
      hookEventName: 'PostInvocation',
      conversationId: 'conv-1',
      transcriptPath: tPath,
    });
    assert.deepEqual(post2, {});

    // PreInvocation 25 minutes later warns on expired cache (>100k context)
    const laterMs = Date.parse('2026-11-29T10:25:00Z');
    const pre1 = evaluateHook(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        transcriptPath: tPath,
      },
      laterMs,
    );
    assert.ok(pre1.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown.includes('кэш истёк'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeSteps updates context immediately on CHECKPOINT compaction without false loss alert', () => {
  const preCompact = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      created_at: '2026-11-29T10:00:00Z',
      content: 'a'.repeat(4_000), // ~1k tokens
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-29T10:00:05Z',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 20_000, // ~19k system overhead + 1k prompt
      cache_read_tokens: 0,
      output_tokens: 500,
      tool_calls: [],
    },
    {
      step_index: 2,
      type: 'USER_INPUT',
      created_at: '2026-11-29T10:05:00Z',
      content: 'continue',
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-29T10:05:05Z',
      model: 'gemini-4-hydrogen-high',
      input_tokens: 5_000,
      cache_read_tokens: 235_000,
      output_tokens: 400,
      tool_calls: [],
    },
    {
      step_index: 4,
      type: 'USER_INPUT',
      created_at: '2026-11-29T10:06:00Z',
      content: '/compact',
    },
    {
      step_index: 5,
      type: 'CHECKPOINT',
      status: 'DONE',
      created_at: '2026-11-29T10:06:02Z',
      input_tokens: 3_000,
      cache_read_tokens: 240_000,
      output_tokens: 4_000,
      content: 's'.repeat(16_000), // ~4k summary -> ~23k total
    },
  ];

  const afterCompact = analyzeSteps(preCompact, DEFAULT_SETTINGS);
  assert.equal(afterCompact.contextTokens, 23_000);
  assert.equal(afterCompact.isContextEstimate, true);
  assert.equal(afterCompact.lastHitPercent, 0);
  assert.equal(afterCompact.totals.input, 28_000);
  assert.equal(afterCompact.totals.read, 475_000);
  assert.equal(afterCompact.contextHistory.at(-1)?.isCompaction, true);

  const afterNextTurn = analyzeSteps(
    [
      ...preCompact,
      {
        step_index: 6,
        type: 'USER_INPUT',
        created_at: '2026-11-29T10:07:00Z',
        content: 'next question',
      },
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T10:07:05Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 24_500,
        cache_read_tokens: 0,
        output_tokens: 300,
        tool_calls: [],
      },
    ],
    DEFAULT_SETTINGS,
  );
  assert.equal(afterNextTurn.contextTokens, 24_500);
  assert.equal(afterNextTurn.isContextEstimate, false);
  assert.equal(afterNextTurn.losses.length, 0);
});

test('evaluateHook emits instant mid-turn PostInvocation alert for truncated heavy tool output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-hook-big-'));
  try {
    setDataDir(dir);
    const tPath = join(dir, 'transcript.jsonl');
    const fullPath = join(dir, 'transcript_full.jsonl');

    const compactLines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-11-29T10:00:00Z' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T10:00:02Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 20_000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: 'read_file', args: { Path: '"/app/huge.log"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        created_at: '2026-11-29T10:00:03Z',
        content: 'truncated preview',
        truncated_fields: ['content'],
      }),
    ];
    const fullLines = [
      compactLines[0],
      compactLines[1],
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        source: 'MODEL',
        created_at: '2026-11-29T10:00:03Z',
        content: 'z'.repeat(120_000), // ~30k tokens
      }),
    ];
    writeFileSync(tPath, `${compactLines.join('\n')}\n`, 'utf-8');
    writeFileSync(fullPath, `${fullLines.join('\n')}\n`, 'utf-8');

    const midAlert = evaluateHook({
      hookEventName: 'PostInvocation',
      conversationId: 'conv-big',
      transcriptPath: tPath,
    });
    const md = midAlert.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '';
    assert.match(md, /Крупный результат инструмента/);
    assert.match(md, /read_file huge\.log/);
    assert.match(md, /~30k/);

    // Same step is deduplicated
    assert.deepEqual(
      evaluateHook({
        hookEventName: 'PostInvocation',
        conversationId: 'conv-big',
        transcriptPath: tPath,
      }),
      {},
    );

    // Final step summary should NOT repeat the already-alerted heavy tool
    writeFileSync(
      tPath,
      `${compactLines.join('\n')}\n${JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T10:00:06Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 30_000,
        cache_read_tokens: 20_000,
        output_tokens: 300,
        tool_calls: [],
      })}\n`,
      'utf-8',
    );
    const finalSummary = evaluateHook({
      hookEventName: 'PostInvocation',
      conversationId: 'conv-big',
      transcriptPath: tPath,
    });
    const finalMd = finalSummary.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || '';
    assert.match(finalMd, /ответ: 2 запроса/);
    assert.ok(!finalMd.includes('добавил в контекст'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keepalive fires once after 9 min idle and resets only after a new user prompt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-keepalive-'));
  setDataDir(dir);
  try {
    const convId = 'conv-ka-1';
    const stepsAfterPrompt1 = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-29T10:00:00Z',
        content: 'Analyze this module',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T10:00:10Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 40_000,
        cache_read_tokens: 0,
        output_tokens: 400,
        tool_calls: [],
      },
    ];

    const a1 = analyzeSteps(stepsAfterPrompt1, DEFAULT_SETTINGS);
    assert.equal(a1.lastRealUserStep.stepIndex, 0);
    assert.equal(a1.keepaliveSentForLastUser, false);

    // 8 min 59s idle -> not ready yet
    const sBefore = getKeepaliveStatus(
      convId,
      a1,
      DEFAULT_SETTINGS,
      Date.parse('2026-11-29T10:09:09Z'),
    );
    assert.equal(sBefore.readyNow, false);
    assert.equal(sBefore.usedForTurn, false);

    // 9 min 00s idle -> ready, single claim succeeds
    const at9m = Date.parse('2026-11-29T10:09:10Z');
    const sAt9 = getKeepaliveStatus(convId, a1, DEFAULT_SETTINGS, at9m);
    assert.equal(sAt9.readyNow, true);

    const claim1 = tryClaimKeepalive({
      conversationId: convId,
      userStepIndex: sAt9.userStepIndex,
      keepaliveSentInTranscript: a1.keepaliveSentForLastUser,
      lastRequestAt: a1.lastRequestAt,
      now: at9m,
    });
    assert.equal(claim1.granted, true);
    assert.equal(claim1.prompt, KEEPALIVE_PROMPT);

    // Second claim for the same turn is rejected
    const claimDup = tryClaimKeepalive({
      conversationId: convId,
      userStepIndex: sAt9.userStepIndex,
      keepaliveSentInTranscript: a1.keepaliveSentForLastUser,
      lastRequestAt: a1.lastRequestAt,
      now: at9m + 1000,
    });
    assert.equal(claimDup.granted, false);

    // After keepalive runs and another 10 min elapses, keepalive MUST NOT fire again
    const stepsAfterKeepalive = [
      ...stepsAfterPrompt1,
      {
        step_index: 2,
        type: 'USER_INPUT',
        created_at: '2026-11-29T10:09:11Z',
        content: KEEPALIVE_PROMPT,
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T10:09:13Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 1_000,
        cache_read_tokens: 40_400,
        output_tokens: 5,
        tool_calls: [],
      },
    ];
    const a2 = analyzeSteps(stepsAfterKeepalive, DEFAULT_SETTINGS);
    assert.equal(a2.lastRealUserStep.stepIndex, 0);
    assert.equal(a2.keepaliveSentForLastUser, true);
    const sAt19m = getKeepaliveStatus(
      convId,
      a2,
      DEFAULT_SETTINGS,
      Date.parse('2026-11-29T10:19:00Z'),
    );
    assert.equal(sAt19m.usedForTurn, true);
    assert.equal(sAt19m.readyNow, false);

    // User sends ANY new prompt -> counter resets cleanly
    const stepsAfterPrompt2 = [
      ...stepsAfterKeepalive,
      {
        step_index: 4,
        type: 'USER_INPUT',
        created_at: '2026-11-29T10:20:00Z',
        content: 'Next real question',
      },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-11-29T10:20:05Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 500,
        cache_read_tokens: 41_500,
        output_tokens: 200,
        tool_calls: [],
      },
    ];
    const a3 = analyzeSteps(stepsAfterPrompt2, DEFAULT_SETTINGS);
    assert.equal(a3.lastRealUserStep.stepIndex, 4);
    assert.equal(a3.keepaliveSentForLastUser, false);
    const sReset = getKeepaliveStatus(
      convId,
      a3,
      DEFAULT_SETTINGS,
      Date.parse('2026-11-29T10:29:05Z'),
    );
    assert.equal(sReset.usedForTurn, false);
    assert.equal(sReset.readyNow, true);

    const claim2 = tryClaimKeepalive({
      conversationId: convId,
      userStepIndex: sReset.userStepIndex,
      keepaliveSentInTranscript: a3.keepaliveSentForLastUser,
      lastRequestAt: a3.lastRequestAt,
      now: Date.parse('2026-11-29T10:29:05Z'),
    });
    assert.equal(claim2.granted, true);

    // Explicitly disabling keepalive via keepaliveEnabled: false turns it off cleanly
    const sDisabled = getKeepaliveStatus(
      convId,
      a3,
      { ...DEFAULT_SETTINGS, keepaliveEnabled: false, keepaliveMinutes: 9 },
      Date.parse('2026-11-29T10:35:00Z'),
    );
    assert.equal(sDisabled.enabled, false);
    assert.equal(sDisabled.readyNow, false);

    // If cache TTL already expired (e.g. reopened chat after 15+ min idle), keepalive MUST NOT fire
    const expiredConvId = 'conv-ka-expired';
    const sExpiredExact = getKeepaliveStatus(
      expiredConvId,
      a1,
      { ...DEFAULT_SETTINGS, ttlMinutes: 15, keepaliveMinutes: 9 },
      Date.parse('2026-11-29T10:15:10Z'),
    );
    assert.equal(sExpiredExact.usedForTurn, false);
    assert.equal(sExpiredExact.cacheExpired, true);
    assert.equal(sExpiredExact.dueAt, 0);
    assert.equal(sExpiredExact.readyNow, false);

    const sExpiredLater = getKeepaliveStatus(
      expiredConvId,
      a1,
      { ...DEFAULT_SETTINGS, ttlMinutes: 15, keepaliveMinutes: 9 },
      Date.parse('2026-11-29T11:30:00Z'),
    );
    assert.equal(sExpiredLater.usedForTurn, false);
    assert.equal(sExpiredLater.cacheExpired, true);
    assert.equal(sExpiredLater.dueAt, 0);
    assert.equal(sExpiredLater.readyNow, false);

    // If keepalive delay >= TTL (e.g. Claude 5m TTL with 9m keepalive), keepalive cannot fire before expiry
    const sExceedsTtl = getKeepaliveStatus(
      expiredConvId,
      a1,
      { ...DEFAULT_SETTINGS, ttlMinutes: 5, keepaliveMinutes: 9 },
      Date.parse('2026-11-29T10:04:00Z'),
    );
    assert.equal(sExceedsTtl.usedForTurn, false);
    assert.equal(sExceedsTtl.exceedsTtl, true);
    assert.equal(sExceedsTtl.dueAt, 0);
    assert.equal(sExceedsTtl.readyNow, false);

    // While the AI is still running, keepalive timer MUST pause and MUST NOT fire even past 9m
    const sRunning = getKeepaliveStatus(
      expiredConvId,
      a1,
      DEFAULT_SETTINGS,
      Date.parse('2026-11-29T10:12:00Z'),
      { isRunning: true },
    );
    assert.equal(sRunning.waitingForCompletion, true);
    assert.equal(sRunning.dueAt, 0);
    assert.equal(sRunning.remainingMs, null);
    assert.equal(sRunning.readyNow, false);

    // Once AI completes at completedAt > lastRequestAt, idle countdown starts cleanly after completion
    const completedAt = Date.parse('2026-11-29T10:01:00Z');
    const sAfterCompleteBefore = getKeepaliveStatus(
      expiredConvId,
      a1,
      DEFAULT_SETTINGS,
      Date.parse('2026-11-29T10:09:59Z'),
      { isRunning: false, completedAt },
    );
    assert.equal(sAfterCompleteBefore.waitingForCompletion, false);
    assert.equal(sAfterCompleteBefore.readyNow, false);
    assert.equal(sAfterCompleteBefore.remainingMs, 1000);

    const sAfterCompleteReady = getKeepaliveStatus(
      expiredConvId,
      a1,
      DEFAULT_SETTINGS,
      Date.parse('2026-11-29T10:10:00Z'),
      { isRunning: false, completedAt },
    );
    assert.equal(sAfterCompleteReady.readyNow, true);
    assert.equal(sAfterCompleteReady.remainingMs, 0);

    // If AI completed so late that remaining cache TTL < keepaliveMinutes, don't immediately fire on stop
    const sTtlTooShort = getKeepaliveStatus(
      expiredConvId,
      a1,
      DEFAULT_SETTINGS,
      Date.parse('2026-11-29T10:08:00Z'),
      { isRunning: false, completedAt: Date.parse('2026-11-29T10:08:00Z') },
    );
    assert.equal(sTtlTooShort.exceedsTtl, false);
    assert.equal(sTtlTooShort.ttlTooShort, true);
    assert.equal(sTtlTooShort.dueAt, 0);
    assert.equal(sTtlTooShort.readyNow, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveActiveConversationId prefers recently viewed and user-prompted conversations across projects', () => {
  const appDir = mkdtempSync(join(tmpdir(), 'cm-resolve-conv-'));
  try {
    mkdirSync(join(appDir, 'annotations'), { recursive: true });
    const db = new DatabaseSync(join(appDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL,
        last_user_input_time TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        agent_name TEXT NOT NULL DEFAULT ''
      );
    `);

    const insert = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        last_user_input_time, workspace_uris, status, parent_conversation_id, agent_name
      ) VALUES (?, ?, '', 10, ?, ?, ?, ?, '', '')
    `);

    const makeTranscript = (id) => {
      const dir = join(appDir, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'transcript.jsonl'), '{"step_index":0,"type":"USER_INPUT"}\n');
    };

    const writeAnnotation = (id, epochMs) => {
      const sec = Math.floor(epochMs / 1000);
      const ns = (epochMs % 1000) * 1_000_000;
      writeFileSync(
        join(appDir, 'annotations', `${id}.pbtxt`),
        `title:"${id}"  last_user_view_time:{seconds:${sec}  nanos:${ns}}`,
      );
    };

    const convA = 'conv-proj-a-running';
    const convB = 'conv-proj-b-viewed';
    const convOld = 'conv-proj-old-viewed';

    makeTranscript(convA);
    makeTranscript(convB);
    makeTranscript(convOld);

    // Conv A in Project A is running and modified at 18:10, viewed at 18:05
    insert.run(
      convA,
      'Project A Running',
      '2026-11-30T18:10:00Z',
      '2026-11-30T18:04:00Z',
      '["file:///work/proj-a"]',
      'CASCADE_RUN_STATUS_RUNNING',
    );
    writeAnnotation(convA, Date.parse('2026-11-30T18:05:00Z'));

    // Conv B in Project B was modified earlier (14:00), but user switched to view it at 18:20 without sending a prompt
    insert.run(
      convB,
      'Project B Idle',
      '2026-11-30T14:00:00Z',
      '2026-11-30T13:59:00Z',
      '["file:///work/proj-b"]',
      'CASCADE_RUN_STATUS_IDLE',
    );
    writeAnnotation(convB, Date.parse('2026-11-30T18:20:00Z'));

    assert.equal(resolveActiveConversationId(appDir), convB);

    // User immediately sends a prompt in Conv A at 18:22 before Conv A's annotation flushes: userInput wins
    db.prepare('UPDATE conversation_summaries SET last_user_input_time = ? WHERE conversation_id = ?').run(
      '2026-11-30T18:22:00Z',
      convA,
    );
    assert.equal(resolveActiveConversationId(appDir), convA);

    // Fill 65 newer filler rows so convOld falls outside LIMIT 60 by last_modified_time
    for (let i = 0; i < 65; i += 1) {
      const fid = `filler-${String(i).padStart(2, '0')}`;
      insert.run(
        fid,
        fid,
        `2026-11-29T10:${String(i % 60).padStart(2, '0')}:00Z`,
        '0001-01-01T00:00:00Z',
        '["file:///work/other"]',
        'CASCADE_RUN_STATUS_IDLE',
      );
    }
    insert.run(
      convOld,
      'Old Viewed Chat',
      '2026-11-20T10:00:00Z',
      '0001-01-01T00:00:00Z',
      '["file:///work/proj-old"]',
      'CASCADE_RUN_STATUS_IDLE',
    );
    writeAnnotation(convOld, Date.parse('2026-11-30T18:25:00Z'));
    assert.equal(resolveActiveConversationId(appDir), convOld);

    db.close();
  } finally {
    rmSync(appDir, { recursive: true, force: true });
  }
});
