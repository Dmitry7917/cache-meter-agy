/**
 * Antigravity lifecycle hook handler for cache-meter.
 * - PreInvocation: warns (once per expired step) before rewriting large expired context.
 * - PostInvocation:
 *   - mid-turn (after tool calls finish): emits instant heavy-tool alert if output >= warnBigResultK;
 *   - end-of-turn (final response): emits deduplicated user_markdown turn summary + alerts.
 */
import { readFileSync } from 'node:fs';
import { baseName, formatTokens, turnSummaryLine } from '../lib/format.mjs';
import { loadHookState, loadSettings, saveHookState } from '../lib/store.mjs';
import { readTranscriptAnalysis } from '../lib/transcript.mjs';

function readStdinJson() {
  try {
    const raw = readFileSync(0, 'utf-8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function userMarkdownStep(markdown) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
  };
}

export function evaluateHook(payload, now = Date.now()) {
  const event = payload?.hookEventName || '';
  const convId = payload?.conversationId || 'default';
  const transcriptPath = payload?.transcriptPath || '';
  if (!transcriptPath) return {};

  const settings = loadSettings();
  const analysis = readTranscriptAnalysis(transcriptPath, settings, { includeFullSizes: 'recent' });
  if (!analysis || !analysis.lastPlannerStep) return {};

  const state = loadHookState();
  const convState = state[convId] || { updatedAt: now };
  const lastStep = analysis.lastPlannerStep;

  if (event === 'PreInvocation') {
    if (!settings.expiredPreHook || settings.warnExpiredOverK <= 0) return {};
    const minTokens = settings.warnExpiredOverK * 1000;
    const ttlMs = settings.ttlMinutes * 60_000;
    const elapsed = analysis.lastRequestAt > 0 ? now - analysis.lastRequestAt : 0;

    if (
      analysis.contextTokens >= minTokens &&
      analysis.lastRequestAt > 0 &&
      elapsed > ttlMs &&
      convState.lastExpiredWarnStep !== lastStep.stepIndex
    ) {
      const expiredMin = Math.max(1, Math.floor((elapsed - ttlMs) / 60_000));
      convState.lastExpiredWarnStep = lastStep.stepIndex;
      convState.updatedAt = now;
      state[convId] = convState;
      saveHookState(state);
      return userMarkdownStep(
        `⏱️ **cache-meter:** кэш истёк ~${expiredMin} мин назад при контексте ~${formatTokens(analysis.contextTokens)} — следующий шаг запишет префикс заново.`,
      );
    }
    return {};
  }

  if (event === 'PostInvocation') {
    const lastBigStep = convState.lastBigToolStep ?? -1;
    const unseenBig = (analysis.lastTurn?.bigResults || [])
      .filter((b) => b.stepIndex > lastBigStep)
      .sort((a, b) => a.stepIndex - b.stepIndex);

    // Mid-turn alert immediately after tool calls finish (before the next model invocation).
    if (lastStep.hasToolCalls) {
      if (!settings.warnBigResultK || unseenBig.length === 0) return {};
      convState.lastBigToolStep = unseenBig[unseenBig.length - 1].stepIndex;
      convState.updatedAt = now;
      state[convId] = convState;
      saveHookState(state);

      const bigLines = unseenBig
        .slice(0, 3)
        .map(
          (b) =>
            `📦 **Крупный результат инструмента:** \`${b.label}\` влил в контекст ~${formatTokens(b.tokens)}`,
        );
      if (unseenBig.length > 3) {
        bigLines.push(`… и ещё ${unseenBig.length - 3} крупных вывода.`);
      }
      return userMarkdownStep(bigLines.join('\n'));
    }

    if (!analysis.lastTurn) return {};
    if (!settings.inlineSummaryHook) {
      if (!settings.warnBigResultK || unseenBig.length === 0) return {};
      convState.lastBigToolStep = unseenBig[unseenBig.length - 1].stepIndex;
      convState.updatedAt = now;
      state[convId] = convState;
      saveHookState(state);
      return userMarkdownStep(
        `📦 **Крупный результат инструмента:** \`${unseenBig[0].label}\` влил в контекст ~${formatTokens(unseenBig[0].tokens)}`,
      );
    }
    if (convState.lastSummaryStep === lastStep.stepIndex) return {};

    convState.lastSummaryStep = lastStep.stepIndex;
    if (unseenBig.length > 0) {
      convState.lastBigToolStep = unseenBig[unseenBig.length - 1].stepIndex;
    }
    convState.updatedAt = now;
    state[convId] = convState;
    saveHookState(state);

    const lines = [
      `📊 \`${turnSummaryLine(analysis.lastTurn, analysis.contextTokens, settings)}\``,
    ];

    const turnStart = analysis.lastTurn.startedAt || 0;
    const turnLoss = [...analysis.losses].reverse().find((l) => l.at >= turnStart);
    if (turnLoss) {
      lines.push(
        `⚠️ **Потеря кэша:** hit ${turnLoss.hitPercent}%, записано ${formatTokens(turnLoss.written)} (${turnLoss.reason})`,
      );
    }

    const biggestTool = unseenBig[0];
    if (biggestTool) {
      lines.push(
        `📦 \`${biggestTool.label}\` добавил в контекст ~${formatTokens(biggestTool.tokens)}`,
      );
    }

    const repeated = analysis.lastTurn.repeatedFiles?.[0];
    if (repeated) {
      lines.push(
        `🔁 Файл \`${baseName(repeated.path)}\` прочитан ${repeated.reads}-й раз за сессию`,
      );
    }

    if (analysis.contextTokens >= settings.redK * 1000) {
      lines.push(
        `🔴 Контекст достиг красного порога (${settings.redK}k): качество ответов может снижаться, стоит начать новый диалог.`,
      );
    }

    return userMarkdownStep(lines.join('\n\n'));
  }

  return {};
}

// Execute only when run directly as a hook script.
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  try {
    const payload = readStdinJson();
    const out = evaluateHook(payload);
    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write('{}');
  }
}
