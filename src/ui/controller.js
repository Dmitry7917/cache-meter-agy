import { fmtClock, fmtTokens, renderApp } from './render.js';

/**
 * Shared live-refresh and event-delegation controller for both MCP App and Sidecar.
 */
export function mountCacheMeter(container, transport) {
  const state = {
    live: null,
    stats: null,
    tab: transport.initialTab || 'session',
    now: Date.now(),
    selectedConvId: transport.initialConvId || '',
    allowConvSelect: Boolean(transport.allowConvSelect),
    canAttachContext: Boolean(transport.canAttachContext),
    canKeepalive: Boolean(transport.canKeepalive),
    keepaliveSending: false,
    settingsStatus: '',
  };

  let refreshTimer = null;
  let clockTimer = null;
  let keepaliveInFlight = false;
  let hasFreshPoll = false;
  let destroyed = false;

  async function maybeTriggerKeepalive() {
    if (
      destroyed ||
      !hasFreshPoll ||
      keepaliveInFlight ||
      !state.canKeepalive ||
      !transport.claimAndSendKeepalive
    ) {
      return;
    }
    const live = state.live;
    const ka = live?.keepalive;
    const expiresAt =
      ka?.expiresAt ||
      (live?.meter?.lastRequestAt && live?.meter?.ttlMs
        ? live.meter.lastRequestAt + live.meter.ttlMs
        : 0);
    if (
      !live ||
      live.isRunning ||
      !live.isActiveTarget ||
      live.meter?.isExpired ||
      !ka ||
      !ka.enabled ||
      ka.usedForTurn ||
      ka.cacheExpired ||
      ka.exceedsTtl ||
      ka.ttlTooShort ||
      ka.waitingForCompletion ||
      ka.userStepIndex === null ||
      !ka.meetsContext ||
      !ka.dueAt ||
      state.now < ka.dueAt ||
      (expiresAt > 0 && state.now >= expiresAt)
    ) {
      return;
    }
    keepaliveInFlight = true;
    state.keepaliveSending = true;
    render();
    try {
      await transport.claimAndSendKeepalive(live.conversationId);
    } catch {
      // Transient failure; next refresh re-syncs from store/transcript.
    } finally {
      keepaliveInFlight = false;
      state.keepaliveSending = false;
      await refresh(false);
    }
  }

  function isInteractingWithControl() {
    const active = document.activeElement;
    if (!active || !container.contains(active)) return false;
    if (state.tab === 'settings' && active.closest('#cm-settings-form')) return true;
    return Boolean(active.matches?.('[data-action="select-conv"]'));
  }

  function render() {
    if (destroyed) return;
    if (isInteractingWithControl()) return;
    renderApp(container, state);
  }

  async function refresh(forceStats = false) {
    if (destroyed) return;
    try {
      const needStats = forceStats || state.tab === 'stats' || !state.stats;
      const convId = transport.getConversationId ? transport.getConversationId(state) : state.selectedConvId;
      const payload = await transport.fetchState({
        conversationId: convId,
        includeStats: needStats,
      });
      if (payload?.live) state.live = payload.live;
      if (payload?.stats) state.stats = payload.stats;
      hasFreshPoll = true;
      state.now = Date.now();
      render();
      void maybeTriggerKeepalive();
    } catch {
      // Keep last valid state if a transient poll fails.
    }
  }

  container.addEventListener('click', async (ev) => {
    const btn = ev.target?.closest?.('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === 'tab') {
      state.tab = btn.dataset.tab || 'session';
      state.settingsStatus = '';
      render();
      if (state.tab === 'stats') void refresh(true);
      return;
    }

    if (action === 'set-ttl') {
      const ttlMinutes = Number(btn.dataset.ttl);
      if (!Number.isFinite(ttlMinutes)) return;
      const updated = await transport.saveSettings({ ttlMinutes });
      if (updated && state.live) {
        state.live.settings = updated;
        await refresh(false);
      }
      return;
    }

    if (action === 'attach-context' && transport.attachContext && state.live) {
      const m = state.live.meter || {};
      const clk = m.lastRequestAt
        ? m.isExpired
          ? `истёк ${m.expiredMinutes} мин назад`
          : fmtClock(Math.max(0, (m.ttlMs || 900_000) - (Date.now() - m.lastRequestAt)))
        : '—';
      const text =
        `[cache-meter] Диалог "${state.live.conversationTitle}": ` +
        `контекст ${fmtTokens(m.contextTokens)}/${fmtTokens(m.windowTokens || 1_000_000)} (${m.windowPercent}%), ` +
        `кэш ${m.ttlLabel} (${clk}), hit ${m.hitPercent}%` +
        (m.model ? `, модель ${m.model}` : '');
      await transport.attachContext(text);
    }
  });

  container.addEventListener('change', (ev) => {
    const sel = ev.target?.closest?.('[data-action="select-conv"]');
    if (!sel) return;
    state.selectedConvId = sel.value || '';
    if (document.activeElement === sel && typeof sel.blur === 'function') sel.blur();
    void refresh(false);
  });

  container.addEventListener('submit', async (ev) => {
    if (ev.target?.id !== 'cm-settings-form') return;
    ev.preventDefault();
    const fd = new FormData(ev.target);
    const patch = {
      ttlMinutes: Number(fd.get('ttlMinutes')),
      yellowK: Number(fd.get('yellowK')),
      orangeK: Number(fd.get('orangeK')),
      redK: Number(fd.get('redK')),
      warnExpiredOverK: Number(fd.get('warnExpiredOverK')),
      warnBigResultK: Number(fd.get('warnBigResultK')),
      warnRepeatedRead: Number(fd.get('warnRepeatedRead')),
      inlineSummaryHook: fd.get('inlineSummaryHook') === 'on',
      expiredPreHook: fd.get('expiredPreHook') === 'on',
      keepaliveEnabled: fd.get('keepaliveEnabled') === 'on',
      keepaliveMinutes: Number(fd.get('keepaliveMinutes')),
      keepaliveMinContextK: Number(fd.get('keepaliveMinContextK')),
    };
    const saved = await transport.saveSettings(patch);
    if (saved && state.live) {
      state.live.settings = saved;
      state.settingsStatus = 'Сохранено';
      // Blur active input so render updates cleanly with sanitized values.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      render();
      void refresh(false);
    }
  });

  clockTimer = setInterval(() => {
    state.now = Date.now();
    if (state.live && state.tab !== 'settings') {
      render();
    }
    void maybeTriggerKeepalive();
  }, 1000);

  const handleFocusRefresh = () => {
    if (!document.hidden) void refresh(false);
  };
  window.addEventListener('focus', handleFocusRefresh);
  document.addEventListener('visibilitychange', handleFocusRefresh);

  refreshTimer = setInterval(() => {
    if (!document.hidden) void refresh(false);
  }, 2500);

  return {
    applyInitial(payload) {
      if (payload?.initialTab) state.tab = payload.initialTab;
      if (payload?.live) state.live = payload.live;
      if (payload?.stats) state.stats = payload.stats;
      hasFreshPoll = true;
      state.now = Date.now();
      render();
    },
    setAttachCapability(canAttach) {
      state.canAttachContext = Boolean(canAttach);
      render();
    },
    setKeepaliveCapability(canKeepalive) {
      state.canKeepalive = Boolean(canKeepalive);
      render();
    },
    refresh,
    destroy() {
      destroyed = true;
      clearInterval(clockTimer);
      clearInterval(refreshTimer);
      window.removeEventListener('focus', handleFocusRefresh);
      document.removeEventListener('visibilitychange', handleFocusRefresh);
    },
  };
}
