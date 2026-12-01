/**
 * Persistent settings and hook deduplication store backed by PLUGIN_DATA.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, KEEPALIVE_PROMPT } from './format.mjs';

let customDataDir = '';

export function setDataDir(dir) {
  if (typeof dir === 'string' && dir.trim()) {
    customDataDir = dir.trim();
  }
}

export function resolveDataDir() {
  if (customDataDir) return customDataDir;
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  if (process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) {
    return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'cache-meter');
}

function readJson(path, fallback) {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(path, data) {
  const dir = resolveDataDir();
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  renameSync(tmp, path);
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function sanitizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const yellowK = clampInt(s.yellowK, 10, 900, DEFAULT_SETTINGS.yellowK);
  const orangeK = clampInt(s.orangeK, yellowK, 950, Math.max(yellowK, DEFAULT_SETTINGS.orangeK));
  const redK = clampInt(s.redK, orangeK, 1000, Math.max(orangeK, DEFAULT_SETTINGS.redK));
  return {
    ttlMinutes: clampInt(s.ttlMinutes, 1, 180, DEFAULT_SETTINGS.ttlMinutes),
    yellowK,
    orangeK,
    redK,
    windowTokens: clampInt(s.windowTokens, 100_000, 2_000_000, DEFAULT_SETTINGS.windowTokens),
    warnBeforeExpiryMin: clampInt(s.warnBeforeExpiryMin, 0, 60, DEFAULT_SETTINGS.warnBeforeExpiryMin),
    warnExpiredOverK: clampInt(s.warnExpiredOverK, 0, 1000, DEFAULT_SETTINGS.warnExpiredOverK),
    warnBigResultK: clampInt(s.warnBigResultK, 0, 500, DEFAULT_SETTINGS.warnBigResultK),
    warnRepeatedRead: clampInt(s.warnRepeatedRead, 0, 50, DEFAULT_SETTINGS.warnRepeatedRead),
    inlineSummaryHook: s.inlineSummaryHook !== false,
    expiredPreHook: s.expiredPreHook !== false,
    keepaliveEnabled: s.keepaliveEnabled !== false,
    keepaliveMinutes: clampInt(s.keepaliveMinutes, 0, 60, DEFAULT_SETTINGS.keepaliveMinutes),
    keepaliveMinContextK: clampInt(s.keepaliveMinContextK, 0, 500, DEFAULT_SETTINGS.keepaliveMinContextK),
  };
}

export function loadSettings() {
  const file = join(resolveDataDir(), 'settings.json');
  return sanitizeSettings(readJson(file, {}));
}

export function saveSettings(patch) {
  const current = loadSettings();
  const next = sanitizeSettings({ ...current, ...(patch || {}) });
  writeJsonAtomic(join(resolveDataDir(), 'settings.json'), next);
  return next;
}

export function loadHookState() {
  const file = join(resolveDataDir(), 'hook_state.json');
  const data = readJson(file, {});
  return data && typeof data === 'object' ? data : {};
}

export function saveHookState(state) {
  // Keep at most 200 recent conversations to prevent unbounded growth.
  const entries = Object.entries(state || {});
  if (entries.length > 200) {
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    state = Object.fromEntries(entries.slice(0, 200));
  }
  writeJsonAtomic(join(resolveDataDir(), 'hook_state.json'), state);
}

export function loadKeepaliveState() {
  const file = join(resolveDataDir(), 'keepalive_state.json');
  const data = readJson(file, {});
  return data && typeof data === 'object' ? data : {};
}

export function saveKeepaliveState(state) {
  const entries = Object.entries(state || {});
  if (entries.length > 200) {
    entries.sort((a, b) => (b[1]?.claimedAt || 0) - (a[1]?.claimedAt || 0));
    state = Object.fromEntries(entries.slice(0, 200));
  }
  writeJsonAtomic(join(resolveDataDir(), 'keepalive_state.json'), state);
}

/**
 * Atomically claims the single keepalive slot for the latest real user prompt.
 * Automatically resets as soon as the user sends a new real prompt (higher stepIndex).
 */
export function tryClaimKeepalive({
  conversationId,
  userStepIndex,
  keepaliveSentInTranscript = false,
  lastRequestAt = 0,
  now = Date.now(),
}) {
  if (!conversationId || userStepIndex == null || userStepIndex < 0) {
    return { granted: false, reason: 'no_user_step' };
  }
  if (keepaliveSentInTranscript) {
    return { granted: false, reason: 'already_sent_in_transcript' };
  }
  const state = loadKeepaliveState();
  const prev = state[conversationId];
  if (prev && prev.userStepIndex === userStepIndex) {
    return { granted: false, reason: 'already_claimed_for_turn' };
  }
  state[conversationId] = {
    userStepIndex,
    lastRequestAt,
    claimedAt: now,
  };
  saveKeepaliveState(state);
  return { granted: true, reason: 'ok', prompt: KEEPALIVE_PROMPT };
}

export function getKeepaliveStatus(
  conversationId,
  analysis,
  settings,
  now = Date.now(),
  { isRunning = false, completedAt = 0 } = {},
) {
  const minutes = Number(settings?.keepaliveMinutes) || 0;
  const ttlMinutes = Number(settings?.ttlMinutes) || DEFAULT_SETTINGS.ttlMinutes;
  const minContextK = Number(settings?.keepaliveMinContextK) || 0;
  const enabled = settings?.keepaliveEnabled !== false && minutes > 0;
  const userStepIndex = analysis?.lastRealUserStep?.stepIndex ?? null;
  const lastRequestAt = analysis?.lastRequestAt || 0;
  const contextTokens = analysis?.contextTokens || 0;

  const state = conversationId ? loadKeepaliveState() : {};
  const claimed = conversationId ? state[conversationId] : null;
  const claimedForTurn = Boolean(
    claimed && userStepIndex !== null && claimed.userStepIndex === userStepIndex,
  );
  const usedForTurn = Boolean(analysis?.keepaliveSentForLastUser || claimedForTurn);

  const ttlMs = ttlMinutes * 60_000;
  const expiresAt = lastRequestAt > 0 ? lastRequestAt + ttlMs : 0;
  const cacheExpired = Boolean(expiresAt > 0 && now >= expiresAt);

  const thresholdMs = minutes * 60_000;
  const exceedsTtl = Boolean(enabled && thresholdMs >= ttlMs);
  const waitingForCompletion = Boolean(
    enabled && !usedForTurn && !cacheExpired && !exceedsTtl && isRunning,
  );

  // Idle timer only starts after the agent finishes working.
  const idleSinceAt =
    !isRunning && lastRequestAt > 0 ? Math.max(lastRequestAt, Number(completedAt) || 0) : 0;
  const rawDueAt =
    enabled && !usedForTurn && !isRunning && idleSinceAt > 0 ? idleSinceAt + thresholdMs : 0;
  const ttlTooShort = Boolean(!exceedsTtl && rawDueAt > 0 && expiresAt > 0 && rawDueAt >= expiresAt);
  const dueAt =
    rawDueAt > 0 && !cacheExpired && !exceedsTtl && !ttlTooShort ? rawDueAt : 0;
  const remainingMs = dueAt > 0 ? Math.max(0, dueAt - now) : null;
  const meetsContext = contextTokens >= minContextK * 1000;

  return {
    enabled,
    minutes,
    minContextK,
    userStepIndex,
    usedForTurn,
    meetsContext,
    expiresAt,
    cacheExpired,
    exceedsTtl,
    ttlTooShort,
    waitingForCompletion,
    dueAt,
    remainingMs,
    readyNow: Boolean(
      enabled &&
        !isRunning &&
        !usedForTurn &&
        !cacheExpired &&
        !exceedsTtl &&
        !ttlTooShort &&
        userStepIndex !== null &&
        lastRequestAt > 0 &&
        meetsContext &&
        dueAt > 0 &&
        remainingMs === 0,
    ),
  };
}
