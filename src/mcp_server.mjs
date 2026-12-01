/**
 * MCP Server + MCP App host for cache-meter.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { buildLiveMeterState } from '../lib/antigravity.mjs';
import {
  formatBar,
  formatTokens,
  plural,
  turnSummaryLine,
} from '../lib/format.mjs';
import { buildGlobalStats } from '../lib/stats.mjs';
import { loadSettings, saveSettings, setDataDir, tryClaimKeepalive } from '../lib/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://cache-meter/app.html';

function parseDataDirArg() {
  const idx = process.argv.indexOf('--data-dir');
  if (idx >= 0 && process.argv[idx + 1]) {
    setDataDir(process.argv[idx + 1]);
  }
  const eqArg = process.argv.find((a) => a.startsWith('--data-dir='));
  if (eqArg) setDataDir(eqArg.slice('--data-dir='.length));
}

function loadAppHtml() {
  const envPath = process.env.CACHE_METER_APP_HTML;
  if (envPath && existsSync(envPath)) {
    return readFileSync(envPath, 'utf-8');
  }
  const localPath = join(__dirname, 'app.html');
  if (existsSync(localPath)) {
    return readFileSync(localPath, 'utf-8');
  }
  return '<!doctype html><html><body><p>cache-meter app.html not found</p></body></html>';
}

function formatMeterText(live) {
  const m = live.meter;
  const bar = formatBar((m.thresholdPercent || 0) / 100);
  const ctxPrefix = m.isContextEstimate ? '~' : '';
  const estNote = m.isContextEstimate ? ' [оценка после /compact]' : '';
  const mult = m.cacheCostMultiplier || 10;
  const idleNote =
    m.contextTokens > 0 && m.lastRequestAt > 0
      ? ` · ${m.isExpired ? 'перезапись' : 'простой = перезапись'} ~${formatTokens(m.contextTokens)} (${mult}×)`
      : '';
  const lines = [
    `Диалог: ${live.conversationTitle} (${live.projectName || 'без проекта'})`,
    `ctx ${bar} ${ctxPrefix}${formatTokens(m.contextTokens)}/${formatTokens(m.windowTokens)} (${m.windowPercent}%, ${m.thresholdPercent}% от порога ${live.settings.redK}k)${estNote}`,
    `кэш ${m.ttlLabel}: ${m.clockText}${idleNote} · hit ${m.hitPercent}%${m.model ? ` · модель ${m.model}` : ''}`,
  ];
  if (live.subagents.count > 0) {
    lines.push(
      `агенты: ${live.subagents.count} (${formatTokens(live.subagents.totalTokens)} токенов)`,
    );
  }
  if (live.quotas.length > 0) {
    lines.push(
      'квоты: ' +
        live.quotas
          .map(
            (q) =>
              `${q.group} ${q.usedPercent}% исп. (ост. ${q.remainingPercent}%${q.resetLabel ? `, сброс ${q.resetLabel}` : ''})`,
          )
          .join(' | '),
    );
  }
  if (live.session?.lastTurn) {
    lines.push(turnSummaryLine(live.session.lastTurn, m.contextTokens, live.settings));
  }
  return lines.join('\n');
}

function formatStatsText(stats) {
  const p = stats.periods;
  const row = (label, s) =>
    `${label}: ≈${formatTokens(s.inputEquivalent)} вх. (${s.answers} ${plural(s.answers, 'ответ', 'ответа', 'ответов')}, ${s.requests} запр., hit ${s.hitPercent}%, сэкономлено ${formatTokens(s.savedTokens)})`;
  const lines = [
    row('Сегодня', p.today),
    row('Вчера', p.yesterday),
    row('7 дней', p.d7),
    row('30 дней', p.d30),
  ];
  if (p.d30.agentsEq > 0 || p.d30.mainEq > 0) {
    lines.push(
      `Основные vs субагенты (30д): основные ≈${formatTokens(p.d30.mainEq)} (${p.d30.mainSharePercent}%, hit ${p.d30.mainHitPercent}%) · субагенты ≈${formatTokens(p.d30.agentsEq)} (${p.d30.agentSharePercent}%, ${p.d30.agentConversations} диал., hit ${p.d30.agentsHitPercent}%)`,
    );
  }
  if (stats.projects.length > 0) {
    lines.push(
      'Топ проектов (30д): ' +
        stats.projects
          .slice(0, 5)
          .map(
            (pr) =>
              `${pr.name} ≈${formatTokens(pr.d30Eq)} (hit ${pr.hit30}%${pr.agentShare30 > 0 ? `, агенты ${pr.agentShare30}%` : ''})`,
          )
          .join(', '),
    );
    const topProj = stats.projects[0];
    if (topProj?.topTools?.length > 0) {
      lines.push(
        `Пожиратели контекста в ${topProj.name}: ` +
          topProj.topTools
            .slice(0, 3)
            .map((t) => `${t.name} ~${formatTokens(t.tokens)} (${t.calls}×)`)
            .join(', '),
      );
    }
  }
  return lines.join('\n');
}

parseDataDirArg();

const server = new McpServer({
  name: 'cache-meter',
  version: '1.0.2',
});

registerAppResource(
  server,
  'Cache Meter UI',
  APP_URI,
  {
    description: 'Interactive token, prompt-cache TTL, and quota meter UI',
    mimeType: RESOURCE_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: loadAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }),
);

function hintConversationId(extra) {
  const m = extra?._meta;
  if (!m || typeof m !== 'object') return '';
  return String(
    m.conversationId ||
      m.conversation_id ||
      m['com.google.antigravity/conversationId'] ||
      '',
  );
}

async function buildMeterToolResponse(conversationId = '', initialTab = 'session') {
  const settings = loadSettings();
  const live = await buildLiveMeterState({ conversationId, settings });
  const stats = initialTab === 'stats' ? buildGlobalStats(settings) : null;
  const text =
    initialTab === 'stats' && stats
      ? `${formatStatsText(stats)}\n\n${formatMeterText(live)}`
      : formatMeterText(live);
  return {
    content: [{ type: 'text', text }],
    structuredContent: {
      initialTab,
      live,
      stats,
    },
  };
}

registerAppTool(
  server,
  'open_cache_meter',
  {
    title: 'Cache Meter',
    description:
      'Open the Cache Meter side panel or full-page dashboard showing live token consumption, prompt-cache TTL, model quotas, and 30-day analytics.',
    inputSchema: {
      conversationId: z.string().optional().describe('Optional conversation UUID'),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Cache Meter' },
          { type: 'global', title: 'Cache Meter' },
        ],
      },
    },
  },
  async ({ conversationId } = {}, extra) =>
    buildMeterToolResponse(conversationId || hintConversationId(extra), 'session'),
);

registerAppTool(
  server,
  'cache_meter',
  {
    title: 'Cache Meter Card',
    description:
      'Show an inline interactive Cache Meter card for the active or specified conversation (context fill, cache TTL countdown, hit %, quotas, turns).',
    inputSchema: {
      conversationId: z.string().optional().describe('Optional conversation UUID'),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
    },
  },
  async ({ conversationId } = {}, extra) =>
    buildMeterToolResponse(conversationId || hintConversationId(extra), 'session'),
);

registerAppTool(
  server,
  'cache_stats',
  {
    title: 'Cache Stats Card',
    description:
      'Show cross-session and cross-project token analytics (today, yesterday, 7d, 30d), model breakdown, and live quotas.',
    inputSchema: {
      conversationId: z.string().optional().describe('Optional conversation UUID'),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
    },
  },
  async ({ conversationId } = {}, extra) =>
    buildMeterToolResponse(conversationId || hintConversationId(extra), 'stats'),
);

server.registerTool(
  'configure_cache_meter',
  {
    title: 'Configure Cache Meter',
      description:
      'View or update cache-meter settings (ttlMinutes, yellowK, orangeK, redK, warnExpiredOverK, warnBigResultK, warnRepeatedRead, inlineSummaryHook, expiredPreHook, keepaliveEnabled, keepaliveMinutes, keepaliveMinContextK).',
    inputSchema: {
      ttlMinutes: z.number().int().min(1).max(180).optional(),
      yellowK: z.number().int().min(10).max(900).optional(),
      orangeK: z.number().int().min(10).max(950).optional(),
      redK: z.number().int().min(20).max(1000).optional(),
      warnExpiredOverK: z.number().int().min(0).max(1000).optional(),
      warnBigResultK: z.number().int().min(0).max(500).optional(),
      warnRepeatedRead: z.number().int().min(0).max(50).optional(),
      inlineSummaryHook: z.boolean().optional(),
      expiredPreHook: z.boolean().optional(),
      keepaliveEnabled: z.boolean().optional(),
      keepaliveMinutes: z.number().int().min(0).max(60).optional(),
      keepaliveMinContextK: z.number().int().min(0).max(500).optional(),
    },
  },
  async (args = {}) => {
    const hasPatch = Object.values(args).some((v) => v !== undefined);
    const patch = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
    const settings = hasPatch ? saveSettings(patch) : loadSettings();
    return {
      content: [{ type: 'text', text: JSON.stringify(settings, null, 2) }],
      structuredContent: { settings },
    };
  },
);

registerAppTool(
  server,
  'app_get_state',
  {
    title: 'Get Live Cache Meter State',
    description: 'App-only polling endpoint for live telemetry and global stats.',
    inputSchema: {
      conversationId: z.string().optional(),
      includeStats: z.boolean().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ conversationId, includeStats } = {}, extra) => {
    const settings = loadSettings();
    const live = await buildLiveMeterState({
      conversationId: conversationId || hintConversationId(extra),
      settings,
    });
    const stats = includeStats ? buildGlobalStats(settings) : null;
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { live, stats },
    };
  },
);

registerAppTool(
  server,
  'app_save_settings',
  {
    title: 'Save Cache Meter Settings',
    description: 'App-only tool to persist updated cache-meter settings.',
    inputSchema: {
      ttlMinutes: z.number().int().min(1).max(180).optional(),
      yellowK: z.number().int().min(10).max(900).optional(),
      orangeK: z.number().int().min(10).max(950).optional(),
      redK: z.number().int().min(20).max(1000).optional(),
      warnExpiredOverK: z.number().int().min(0).max(1000).optional(),
      warnBigResultK: z.number().int().min(0).max(500).optional(),
      warnRepeatedRead: z.number().int().min(0).max(50).optional(),
      inlineSummaryHook: z.boolean().optional(),
      expiredPreHook: z.boolean().optional(),
      keepaliveEnabled: z.boolean().optional(),
      keepaliveMinutes: z.number().int().min(0).max(60).optional(),
      keepaliveMinContextK: z.number().int().min(0).max(500).optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async (args = {}) => {
    const patch = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
    const settings = saveSettings(patch);
    return {
      content: [{ type: 'text', text: 'saved' }],
      structuredContent: { settings },
    };
  },
);

registerAppTool(
  server,
  'app_claim_keepalive',
  {
    title: 'Claim Single-Shot Keepalive',
    description:
      'App-only endpoint to atomically claim the single idle keepalive ping after N minutes since the last model request, resetting on any new user prompt.',
    inputSchema: {
      conversationId: z.string().optional(),
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  async ({ conversationId } = {}) => {
    const now = Date.now();
    const settings = loadSettings();
    const live = await buildLiveMeterState({
      conversationId: conversationId || '',
      settings,
      now,
    });
    const ka = live.keepalive || {};
    if (!ka.enabled) {
      return {
        content: [{ type: 'text', text: 'disabled' }],
        structuredContent: { granted: false, reason: 'disabled', keepalive: ka },
      };
    }
    if (live.isRunning) {
      return {
        content: [{ type: 'text', text: 'running' }],
        structuredContent: { granted: false, reason: 'conversation_running', keepalive: ka },
      };
    }
    if (ka.cacheExpired || live.meter?.isExpired) {
      return {
        content: [{ type: 'text', text: 'cache_expired' }],
        structuredContent: { granted: false, reason: 'cache_expired', keepalive: ka },
      };
    }
    if (!ka.readyNow) {
      return {
        content: [{ type: 'text', text: 'not_ready' }],
        structuredContent: { granted: false, reason: 'not_ready', keepalive: ka },
      };
    }
    const claim = tryClaimKeepalive({
      conversationId: live.conversationId,
      userStepIndex: ka.userStepIndex,
      keepaliveSentInTranscript: ka.usedForTurn,
      lastRequestAt: live.meter?.lastRequestAt || 0,
      now,
    });
    return {
      content: [{ type: 'text', text: claim.granted ? 'granted' : claim.reason }],
      structuredContent: {
        ...claim,
        conversationId: live.conversationId,
        keepalive: { ...ka, usedForTurn: claim.granted || ka.usedForTurn },
      },
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
