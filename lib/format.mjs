/**
 * Shared formatting, thresholds, token cost equivalence, and color helpers
 * for cache-meter (Antigravity App).
 */

export const GREEN = '#4caf50';
export const YELLOW = '#e5c000';
export const ORANGE = '#ff8c00';
export const RED = '#f44336';

export const KEEPALIVE_MARKER = '[cache-meter keepalive]';
export const KEEPALIVE_PROMPT = `${KEEPALIVE_MARKER} Ответь одним словом: ok`;

export const DEFAULT_SETTINGS = {
  ttlMinutes: 15,
  yellowK: 200,
  orangeK: 300,
  redK: 400,
  windowTokens: 1_000_000,
  warnBeforeExpiryMin: 5,
  warnExpiredOverK: 100,
  warnBigResultK: 15,
  warnRepeatedRead: 3,
  inlineSummaryHook: true,
  expiredPreHook: true,
  keepaliveEnabled: true,
  keepaliveMinutes: 9,
  keepaliveMinContextK: 0,
};

const LOSS_MIN_PROMPT = 20_000;
const LOSS_MAX_HIT_PERCENT = 50;
const BAR_CELLS = 20;
const PARTIAL = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉'];
const SPARK = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

/**
 * Relative weight against uncached input tokens:
 * cache read 0.1x (Gemini/Claude cached input discount), output 5x.
 */
const WEIGHT = { input: 1, read: 0.1, output: 5 };
export const CACHE_COST_MULTIPLIER = Math.round(WEIGHT.input / WEIGHT.read);

export const NO_TOKENS = { input: 0, read: 0, output: 0 };

export function addTokens(a, b) {
  return {
    input: (a?.input || 0) + (b?.input || 0),
    read: (a?.read || 0) + (b?.read || 0),
    output: (a?.output || 0) + (b?.output || 0),
  };
}

export function totalTokens(t) {
  return (t?.input || 0) + (t?.read || 0) + (t?.output || 0);
}

/** What the tokens cost in uncached-input equivalent tokens, so answers can be compared. */
export function inputEquivalent(t) {
  return Math.round(
    (t?.input || 0) * WEIGHT.input +
      (t?.read || 0) * WEIGHT.read +
      (t?.output || 0) * WEIGHT.output,
  );
}

/** Tokens saved by reading from prompt cache instead of paying uncached input price. */
export function cacheSavings(t) {
  return Math.round((t?.read || 0) * (1 - WEIGHT.read));
}

export function cacheHitPercent(inputTokens, cacheReadTokens) {
  const total = (inputTokens || 0) + (cacheReadTokens || 0);
  if (total <= 0) return 0;
  return Math.round((cacheReadTokens / total) * 100);
}

export function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${+(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}k`;
  return `${Math.round(v)}`;
}

export function formatClock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatTtlLabel(minutes) {
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

export function formatBar(fraction) {
  const eighths = Math.round(Math.min(1, Math.max(0, fraction)) * BAR_CELLS * 8);
  const full = Math.floor(eighths / 8);
  const partial = PARTIAL[eighths % 8] ?? '';
  const empty = Math.max(0, BAR_CELLS - full - (partial === '' ? 0 : 1));
  return '█'.repeat(full) + partial + '░'.repeat(empty);
}

export function sparkline(values) {
  if (!values?.length) return '';
  const max = Math.max(1, ...values);
  return values
    .map((v) => SPARK[Math.min(7, Math.floor((v / max) * 7.999))] ?? '▁')
    .join('');
}

export function plural(n, one, few, many) {
  const mod10 = Math.abs(n) % 10;
  const mod100 = Math.abs(n) % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

export function formatTime(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatReset(resetsAt, now = Date.now()) {
  if (!resetsAt) return null;
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return null;
  const d = new Date(at);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (at - now < 24 * 60 * 60_000 && at > now - 60_000) return hhmm;
  return `${WEEKDAYS[d.getDay()]} ${hhmm}`;
}

export function dayKeyLocal(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function contextColor(tokens, settings = DEFAULT_SETTINGS) {
  if (tokens >= settings.redK * 1000) return RED;
  if (tokens >= settings.orangeK * 1000) return ORANGE;
  if (tokens >= settings.yellowK * 1000) return YELLOW;
  return GREEN;
}

export function cacheColor(leftMs, ttlMs) {
  if (ttlMs <= 0) return RED;
  const share = leftMs / ttlMs;
  if (share <= 0.1) return RED;
  if (share <= 0.25) return ORANGE;
  if (share <= 0.5) return YELLOW;
  return GREEN;
}

export function limitColor(percentUsed) {
  if (percentUsed >= 90) return RED;
  if (percentUsed >= 75) return ORANGE;
  if (percentUsed >= 50) return YELLOW;
  return GREEN;
}

/**
 * Explains why a request whose cache should still be warm missed most of it,
 * or returns null when hit rate is healthy or prompt was too small to matter.
 */
export function cacheLossReason(prev, next, ttlMs) {
  if (!prev || !next) return null;
  if (next.at - prev.at >= ttlMs) return null;
  if (next.totalContext < LOSS_MIN_PROMPT || next.hitPercent >= LOSS_MAX_HIT_PERCENT) {
    return null;
  }
  if (prev.model && next.model && prev.model !== next.model) {
    return `смена модели: ${prev.model} → ${next.model}`;
  }
  const gapMin = Math.floor((next.at - prev.at) / 60_000);
  if (gapMin >= 5) {
    return `возможный сброс/короткий TTL кэша (пауза ${gapMin} мин) или изменение префикса`;
  }
  return 'изменился префикс промпта (правила, инструменты, MCP или системный блок)';
}

export function baseName(p) {
  if (!p) return '';
  const clean = String(p).replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function clip(text, max = 48) {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function unquote(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

export function describeToolCall(tc) {
  const name = tc?.name || '';
  if (!name) return 'unknown';
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};
  const filePath = unquote(
    args.Path || args.AbsolutePath || args.TargetFile || args.file_path || args.path,
  );
  if (filePath) {
    return `${name} ${baseName(filePath)}`;
  }
  const cmd = unquote(args.CommandLine || args.command);
  if (cmd) {
    return `${name} ${clip(cmd, 36)}`;
  }
  const q = unquote(args.Query || args.Pattern || args.query || args.url || args.Url);
  if (q) {
    return `${name} ${clip(q, 36)}`;
  }
  return name;
}

export function turnSummaryLine(turn, contextTokens, settings = DEFAULT_SETTINGS) {
  const reqLabel = `${turn.requests} ${plural(turn.requests, 'запрос', 'запроса', 'запросов')}`;
  const t = turn.tokens;
  const hit = cacheHitPercent(t.input, t.read);
  const redTokens = (settings.redK || 400) * 1000;
  const ctxPct = contextTokens > 0 ? Math.round((contextTokens / redTokens) * 100) : 0;
  const ctxPart =
    contextTokens > 0
      ? ` · ctx ${formatTokens(contextTokens)} (${ctxPct}% от ${settings.redK}k)`
      : '';
  const agentsPart =
    turn.agentRuns > 0
      ? ` · агенты ${turn.agentRuns} (${formatTokens(turn.agentTokens)})`
      : '';
  return (
    `ответ: ${reqLabel}${ctxPart} · кэш: чтение ${formatTokens(t.read)} / ввод ${formatTokens(t.input)}` +
    ` · вывод ${formatTokens(t.output)} · hit ${hit}%${agentsPart} · ≈${formatTokens(inputEquivalent(t))} вх.`
  );
}
