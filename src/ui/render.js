/**
 * Shared UI renderer for both the Antigravity MCP App and the Sidecar Aux Pane.
 */

export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${+(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}k`;
  return `${Math.round(v)}`;
}

export function fmtClock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function fmtTime(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function baseName(p) {
  if (!p) return '';
  const clean = String(p).replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function computeLiveClock(meter, now) {
  if (!meter || !meter.lastRequestAt) {
    return { text: '—', color: '#888', expired: false, rewriteTokens: 0 };
  }
  const ttlMs = meter.ttlMs || 15 * 60_000;
  const leftMs = ttlMs - Math.max(0, now - meter.lastRequestAt);
  const rewriteTokens = meter.contextTokens || 0;
  if (leftMs <= 0) {
    const mins = Math.floor(-leftMs / 60_000);
    return {
      text: `истёк ${mins} мин назад`,
      color: '#ef4444',
      expired: true,
      rewriteTokens,
    };
  }
  const share = leftMs / ttlMs;
  const color =
    share <= 0.1 ? '#ef4444' : share <= 0.25 ? '#f97316' : share <= 0.5 ? '#eab308' : '#22c55e';
  return {
    text: fmtClock(leftMs),
    color,
    expired: false,
    rewriteTokens,
  };
}

function renderHero(live, state) {
  const m = live.meter || {};
  const s = live.settings || {};
  const clk = computeLiveClock(m, state.now);
  const redK = s.redK || 400;
  const yellowPct = Math.min(100, Math.round(((s.yellowK || 200) / redK) * 100));
  const orangePct = Math.min(100, Math.round(((s.orangeK || 300) / redK) * 100));
  const fillPct = Math.min(100, Math.max(0, m.thresholdPercent || 0));

  const activeLabel = `${live.isRunning ? '● ' : ''}${live.conversationTitle || 'Нет диалога'}${live.projectName ? ` (${live.projectName})` : ''}`;
  const convSelect =
    state.allowConvSelect && Array.isArray(live.conversations) && live.conversations.length > 0
      ? `<select class="cm-select" data-action="select-conv" title="Выбрать диалог">
          <option value="" ${!state.selectedConvId ? 'selected' : ''}>Авто: ${esc(activeLabel)}</option>
          ${live.conversations
            .map(
              (c) =>
                `<option value="${esc(c.id)}" ${c.id === state.selectedConvId ? 'selected' : ''}>${c.isRunning ? '● ' : ''}${esc(c.title)} (${esc(c.projectName)})</option>`,
            )
            .join('')}
        </select>`
      : '';

  const ttlOptions = [5, 15, 30, 60]
    .map(
      (min) =>
        `<button type="button" class="cm-ttl-btn ${s.ttlMinutes === min ? 'active' : ''}" data-action="set-ttl" data-ttl="${min}">${min === 60 ? '1h' : `${min}m`}</button>`,
    )
    .join('');

  const quotasHtml =
    Array.isArray(live.quotas) && live.quotas.length > 0
      ? `<div class="cm-quotas">
          ${live.quotas
            .map(
              (q) => `
              <div class="cm-quota-box">
                <div class="cm-row">
                  <strong>${esc(q.group)}</strong>
                  <span class="cm-mono">${q.usedPercent}% исп. · ост. ${q.remainingPercent}%</span>
                </div>
                <div class="cm-quota-bar">
                  <div style="width:${Math.min(100, Math.max(2, q.usedPercent))}%;background:${esc(q.color)}"></div>
                </div>
                <div class="cm-row cm-muted" style="font-size:11px">
                  <span>${q.modelsCount} мод.</span>
                  <span>${q.resetLabel ? `сброс ${esc(q.resetLabel)}` : ''}</span>
                </div>
              </div>`,
            )
            .join('')}
        </div>`
      : '';

  const sub = live.subagents || { count: 0, runningCount: 0, totalTokens: 0 };
  const ka = live.keepalive || {};
  const kaLeftMs = ka.dueAt > 0 ? Math.max(0, ka.dueAt - state.now) : null;
  const kaExpired = Boolean(
    clk.expired || ka.cacheExpired || (ka.expiresAt > 0 && state.now >= ka.expiresAt),
  );
  let kaPillHtml = '';
  if (ka.enabled && live.isActiveTarget) {
    if (state.keepaliveSending) {
      kaPillHtml = `<span class="cm-stat-pill">авто-пинг…</span>`;
    } else if (ka.usedForTurn) {
      kaPillHtml = `<span class="cm-stat-pill cm-muted" title="Однократный keepalive после простоя уже выполнен; сбросится после любого вашего сообщения">авто-пинг ✓ · ждёт промпт</span>`;
    } else if (kaExpired) {
      kaPillHtml = `<span class="cm-stat-pill cm-muted" title="Кэш уже истёк — авто-пинг отменён, чтобы не перезаписывать холодный кэш">авто-пинг: кэш истёк</span>`;
    } else if (ka.exceedsTtl) {
      kaPillHtml = `<span class="cm-stat-pill cm-muted" title="Задержка авто-пинга (${ka.minutes} мин) больше или равна TTL кэша (${s.ttlMinutes || 15} мин)">авто-пинг: ${ka.minutes}м ≥ TTL</span>`;
    } else if (!ka.meetsContext) {
      kaPillHtml = `<span class="cm-stat-pill cm-muted">авто-пинг от ${ka.minContextK}k</span>`;
    } else if (ka.waitingForCompletion || live.isRunning) {
      kaPillHtml = `<span class="cm-stat-pill cm-muted" title="Таймер авто-пинга начнётся только после завершения работы нейронки">авто-пинг: после ответа</span>`;
    } else if (ka.ttlTooShort) {
      kaPillHtml = `<span class="cm-stat-pill cm-muted" title="До истечения кэша осталось меньше ${ka.minutes} мин — авто-пинг не успеет до сброса TTL">авто-пинг: мало TTL</span>`;
    } else if (!state.canKeepalive) {
      kaPillHtml = `<span class="cm-stat-pill cm-muted" title="Для авто-отправки нужна открытая панель Cache Meter с поддержкой sendMessage">авто-пинг (нужна панель)</span>`;
    } else if (kaLeftMs !== null) {
      kaPillHtml = `<span class="cm-stat-pill" title="Через указанное время простоя отправит один короткий запрос для продления кэша и сбросится после вашего следующего промпта">авто-пинг <strong class="cm-mono">${fmtClock(kaLeftMs)}</strong></span>`;
    }
  }
  const mult = m.cacheCostMultiplier || 10;
  const ctxPrefix = m.isContextEstimate ? '≈' : '';
  const idleCostHtml =
    clk.rewriteTokens > 0 && m.lastRequestAt > 0
      ? clk.expired
        ? `<span class="cm-ttl-cost expired cm-mono" title="Следующий запрос перезапишет ~${fmtTokens(clk.rewriteTokens)} в ${mult}× дороже тёплого кэша">· перезапись ~${fmtTokens(clk.rewriteTokens)} (${mult}×)</span>`
        : `<span class="cm-ttl-cost cm-mono" title="Если не успеть до обнуления таймера, следующий запрос перезапишет ~${fmtTokens(clk.rewriteTokens)} в ${mult}× дороже чтения из кэша">· простой: ~${fmtTokens(clk.rewriteTokens)} (${mult}×)</span>`
      : '';

  return `
    <div class="cm-header">
      <div class="cm-title-wrap">
        <span class="cm-live-dot ${live.isRunning ? 'running' : ''}" title="${live.isRunning ? 'Агент работает' : 'Ожидание'}"></span>
        <h1 class="cm-title" title="${esc(live.conversationTitle)}">${esc(live.conversationTitle || 'Cache Meter')}</h1>
        ${live.projectName ? `<span class="cm-badge">${esc(live.projectName)}</span>` : ''}
        ${m.model ? `<span class="cm-badge cm-mono">${esc(m.model)}</span>` : ''}
        ${m.isContextEstimate ? `<span class="cm-badge cm-badge-compact" title="Расчётный размер до первого ответа после /compact">≈ после /compact</span>` : ''}
      </div>
      ${convSelect}
    </div>

    <div class="cm-card cm-hero">
      <div class="cm-row">
        <div>
          <strong>ctx</strong>
          <span class="cm-mono" title="${m.isContextEstimate ? 'Расчётная оценка после /compact до следующего запроса' : 'Точный объём контекста из последнего ответа API'}">${ctxPrefix}${fmtTokens(m.contextTokens)}</span>
          <span class="cm-muted cm-mono">/ ${fmtTokens(m.windowTokens || 1_000_000)} (${m.windowPercent || 0}%)</span>
        </div>
        <span class="cm-muted cm-mono" style="font-size:11.5px">порог ${redK}k (${fillPct}%)</span>
      </div>

      <div>
        <div class="cm-ctx-track">
          <div class="cm-ctx-fill" style="width:${fillPct}%;background:${esc(m.contextColor || '#22c55e')}"></div>
        </div>
        <div class="cm-ctx-ticks cm-mono">
          <span class="cm-tick" style="left:${yellowPct}%">${s.yellowK || 200}k</span>
          <span class="cm-tick" style="left:${orangePct}%">${s.orangeK || 300}k</span>
          <span class="cm-tick" style="left:96%">${redK}k</span>
        </div>
      </div>

      ${
        m.overRedThreshold
          ? `<div class="cm-alert danger">🔴 Контекст достиг красного порога (${redK}k): качество ответов падает, лучше начать новый диалог.</div>`
          : ''
      }

      <div class="cm-row">
        <div class="cm-pills">
          <span class="cm-stat-pill">
            <span class="cm-dot" style="background:${clk.color}"></span>
            <span>кэш ${esc(m.ttlLabel || '15m')}:</span>
            <strong class="cm-mono">${esc(clk.text)}</strong>
            ${idleCostHtml}
          </span>
          <span class="cm-stat-pill">
            <span>hit</span>
            <strong class="cm-mono">${m.hitPercent ?? 0}%</strong>
          </span>
          ${kaPillHtml}
          ${
            sub.count > 0
              ? `<span class="cm-stat-pill">агенты <strong class="cm-mono">${sub.count} (${fmtTokens(sub.totalTokens)})</strong>${sub.runningCount ? ` · 🟢 ${sub.runningCount}` : ''}</span>`
              : ''
          }
          ${
            live.plan?.tierName
              ? `<span class="cm-stat-pill cm-muted">${esc(live.plan.tierName)}${live.plan.promptCredits != null ? ` · ⚡ ${live.plan.promptCredits}` : ''}</span>`
              : ''
          }
        </div>
        <div class="cm-ttl-group" title="TTL кэша промпта">
          ${ttlOptions}
        </div>
      </div>

      ${
        clk.expired && clk.rewriteTokens > 0
          ? `<div class="cm-alert warn">⏱️ Кэш истёк: следующий запрос перезапишет ~<strong class="cm-mono">${fmtTokens(clk.rewriteTokens)}</strong> контекста (в ${mult}× дороже тёплого кэша).</div>`
          : ''
      }

      ${quotasHtml}
    </div>
  `;
}

function renderSessionTab(live) {
  const sess = live.session;
  if (!sess || sess.requestCount === 0) {
    return `<div class="cm-card cm-empty">В этом диалоге пока нет запросов к модели.</div>`;
  }

  const t = sess.totals;
  const histSlice = (sess.contextHistory || []).slice(-40);
  const maxHist = Math.max(1, ...histSlice.map((h) => h.tokens));
  const hasCompaction = histSlice.some((h) => h.isCompaction);
  const sparkBars = histSlice
    .map((h) => {
      const pct = Math.max(8, Math.round((h.tokens / maxHist) * 100));
      if (h.isCompaction) {
        return `<div class="cm-spark-bar cm-spark-compact" style="height:${pct}%;background:#8b5cf6" title="✂️ /compact → ≈${fmtTokens(h.tokens)} (оценка до след. запроса)"></div>`;
      }
      const color = h.hitPercent >= 80 ? '#22c55e' : h.hitPercent >= 50 ? '#eab308' : '#ef4444';
      return `<div class="cm-spark-bar" style="height:${pct}%;background:${color}" title="${fmtTokens(h.tokens)} · hit ${h.hitPercent}% (${esc(h.model)})"></div>`;
    })
    .join('');

  const turnsRows = (sess.turns || [])
    .slice(0, 12)
    .map((turn) => {
      const tt = turn.tokens;
      const eq = Math.round(tt.input + tt.read * 0.1 + tt.output * 5);
      return `<tr>
        <td class="cm-mono">#${turn.index}</td>
        <td class="cm-mono">${fmtTime(turn.endedAt || turn.startedAt)}</td>
        <td class="cm-num">${turn.requests}</td>
        <td class="cm-num">${fmtTokens(tt.read)}</td>
        <td class="cm-num">${fmtTokens(tt.input)}</td>
        <td class="cm-num">${fmtTokens(tt.output)}</td>
        <td class="cm-num">${turn.hitPercent}%</td>
        <td class="cm-num">≈${fmtTokens(eq)}</td>
      </tr>`;
    })
    .join('');

  const subagentsCard =
    live.subagents?.items?.length > 0
      ? `<div class="cm-card">
          <div class="cm-section-title"><span>Субагенты и Swarm (${live.subagents.count})</span></div>
          <table class="cm-table">
            <thead><tr><th>Агент</th><th>Роль</th><th>Модель</th><th class="cm-num">Запр.</th><th class="cm-num">Токены</th><th class="cm-num">Hit</th></tr></thead>
            <tbody>
              ${live.subagents.items
                .map(
                  (a) => `<tr>
                  <td>${a.isRunning ? '🟢 ' : ''}${esc(a.name)}</td>
                  <td class="cm-muted">${esc(a.role)}</td>
                  <td class="cm-mono">${esc(a.model || '—')}</td>
                  <td class="cm-num">${a.requests}</td>
                  <td class="cm-num">${fmtTokens(a.tokens)}</td>
                  <td class="cm-num">${a.hitPercent}%</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>`
      : '';

  const toolsRows = (sess.toolUsage || [])
    .slice(0, 10)
    .map(
      (u) => `<tr>
        <td>${esc(u.name)}</td>
        <td class="cm-num">${u.calls}</td>
        <td class="cm-num">~${fmtTokens(u.tokens)}</td>
      </tr>`,
    )
    .join('');

  const bigRows = (sess.bigResults || [])
    .slice(0, 6)
    .map(
      (b) => `<tr>
        <td>${esc(b.label)}</td>
        <td class="cm-num">~${fmtTokens(b.tokens)}</td>
      </tr>`,
    )
    .join('');

  const repeatedRows = (sess.repeatedReads || [])
    .filter((r) => r.reads >= 2)
    .slice(0, 6)
    .map(
      (r) => `<tr>
        <td title="${esc(r.path)}">${esc(baseName(r.path))}</td>
        <td class="cm-num">${r.reads}×</td>
        <td class="cm-num">~${fmtTokens(r.tokens)}</td>
      </tr>`,
    )
    .join('');

  const lossesCard =
    sess.losses?.length > 0
      ? `<div class="cm-card">
          <div class="cm-section-title"><span>Журнал потерь кэша (${sess.losses.length})</span></div>
          <table class="cm-table">
            <thead><tr><th>Время</th><th class="cm-num">Hit</th><th class="cm-num">Записано</th><th>Причина</th></tr></thead>
            <tbody>
              ${sess.losses
                .slice(0, 8)
                .map(
                  (l) => `<tr>
                  <td class="cm-mono">${fmtTime(l.at)}</td>
                  <td class="cm-num">${l.hitPercent}%</td>
                  <td class="cm-num">${fmtTokens(l.written)}</td>
                  <td>${esc(l.reason)}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>`
      : '';

  return `
    <div class="cm-grid">
      <div class="cm-kpi">
        <div class="cm-kpi-label">Ответы / Запросы</div>
        <div class="cm-kpi-val cm-mono">${sess.turnCount} / ${sess.requestCount}</div>
        <div class="cm-kpi-sub">общий hit ${sess.overallHitPercent}%</div>
      </div>
      <div class="cm-kpi">
        <div class="cm-kpi-label">Чтение из кэша</div>
        <div class="cm-kpi-val cm-mono">${fmtTokens(t.read)}</div>
        <div class="cm-kpi-sub">сэкономлено ~${fmtTokens(Math.round(t.read * 0.9))} вх.</div>
      </div>
      <div class="cm-kpi">
        <div class="cm-kpi-label">Новый ввод / Вывод</div>
        <div class="cm-kpi-val cm-mono">${fmtTokens(t.input)} / ${fmtTokens(t.output)}</div>
        <div class="cm-kpi-sub">цена ≈${fmtTokens(sess.inputEquivalent)} вх.</div>
      </div>
    </div>

    ${
      sparkBars
        ? `<div class="cm-card">
            <div class="cm-section-title">
              <span>Рост контекста по запросам</span>
              <span class="cm-muted" style="font-weight:400">цвет = hit% кэша${hasCompaction ? ' · фиол. = ✂️ /compact' : ''}</span>
            </div>
            <div class="cm-spark">${sparkBars}</div>
          </div>`
        : ''
    }

    ${subagentsCard}

    <div class="cm-card">
      <div class="cm-section-title"><span>Последние ответы</span></div>
      <table class="cm-table">
        <thead><tr><th>#</th><th>Время</th><th class="cm-num">Запр.</th><th class="cm-num">Кэш</th><th class="cm-num">Ввод</th><th class="cm-num">Вывод</th><th class="cm-num">Hit</th><th class="cm-num">≈вх.</th></tr></thead>
        <tbody>${turnsRows}</tbody>
      </table>
    </div>

    <div class="cm-quotas">
      ${
        toolsRows
          ? `<div class="cm-card">
              <div class="cm-section-title"><span>Инструменты в контексте</span></div>
              <table class="cm-table">
                <thead><tr><th>Инструмент</th><th class="cm-num">Вызовы</th><th class="cm-num">Токены</th></tr></thead>
                <tbody>${toolsRows}</tbody>
              </table>
            </div>`
          : ''
      }
      ${
        bigRows || repeatedRows
          ? `<div class="cm-card">
              ${
                bigRows
                  ? `<div class="cm-section-title"><span>Крупные результаты</span></div>
                     <table class="cm-table"><tbody>${bigRows}</tbody></table>`
                  : ''
              }
              ${
                repeatedRows
                  ? `<div class="cm-section-title" style="margin-top:${bigRows ? '10px' : '0'}"><span>Повторные чтения файлов</span></div>
                     <table class="cm-table"><tbody>${repeatedRows}</tbody></table>`
                  : ''
              }
            </div>`
          : ''
      }
    </div>

    ${lossesCard}
  `;
}

function renderStatsTab(stats) {
  if (!stats || !stats.periods) {
    return `<div class="cm-card cm-empty">Собираем статистику по диалогам…</div>`;
  }
  const p = stats.periods;
  const periodCard = (title, s) => `
    <div class="cm-kpi">
      <div class="cm-kpi-label">${title}</div>
      <div class="cm-kpi-val cm-mono">≈${fmtTokens(s.inputEquivalent)} вх.</div>
      <div class="cm-kpi-sub">${s.answers} отв. · ${s.requests} запр. · hit ${s.hitPercent}%</div>
      <div class="cm-kpi-sub">сэкон. ${fmtTokens(s.savedTokens)}${s.losses ? ` · потерь ${s.losses}` : ''}</div>
    </div>`;

  const maxDay = Math.max(1, ...(stats.daily14 || []).map((d) => d.inputEquivalent));
  const dailyBars = (stats.daily14 || [])
    .map((d) => {
      const pct = Math.max(4, Math.round((d.inputEquivalent / maxDay) * 100));
      return `<div class="cm-spark-bar" style="height:${pct}%;background:#3b82f6" title="${d.day}: ≈${fmtTokens(d.inputEquivalent)} вх. (осн. ≈${fmtTokens(d.mainEq || 0)}, агенты ≈${fmtTokens(d.agentsEq || 0)}) · ${d.requests} запр. · hit ${d.hitPercent}%"></div>`;
    })
    .join('');

  const d30 = p.d30 || {};
  const roleChips = (stats.agentRoles || [])
    .slice(0, 8)
    .map(
      (r) =>
        `<span class="cm-chip"><strong class="cm-mono">${esc(r.role)}</strong> ≈${fmtTokens(r.inputEquivalent)} (${r.conversations} диал., hit ${r.hitPercent}%)</span>`,
    )
    .join('');

  const splitCard = `
    <div class="cm-card">
      <div class="cm-section-title">
        <span>Основные диалоги vs Субагенты / Swarm (30д)</span>
        <span class="cm-muted cm-mono" style="font-weight:400">${d30.mainSharePercent ?? 100}% / ${d30.agentSharePercent ?? 0}%</span>
      </div>
      <div class="cm-split-bar">
        <div class="cm-split-main" style="width:${d30.mainSharePercent ?? 100}%" title="Основные: ≈${fmtTokens(d30.mainEq || 0)} вх."></div>
        <div class="cm-split-agents" style="width:${d30.agentSharePercent ?? 0}%" title="Субагенты: ≈${fmtTokens(d30.agentsEq || 0)} вх."></div>
      </div>
      <div class="cm-split-row">
        <div>
          <span class="cm-dot" style="display:inline-block;background:#3b82f6;margin-right:4px"></span>
          <strong>Основные:</strong>
          <span class="cm-mono">≈${fmtTokens(d30.mainEq || 0)} вх.</span>
          <span class="cm-muted">(${d30.answers || 0} отв. · ${d30.mainRequests || 0} запр. · hit ${d30.mainHitPercent ?? 0}%)</span>
        </div>
        <div>
          <span class="cm-dot" style="display:inline-block;background:#8b5cf6;margin-right:4px"></span>
          <strong>Субагенты:</strong>
          <span class="cm-mono">≈${fmtTokens(d30.agentsEq || 0)} вх.</span>
          <span class="cm-muted">(${d30.agentConversations || 0} диал. · ${d30.agentRequests || 0} запр. · hit ${d30.agentsHitPercent ?? 0}%)</span>
        </div>
      </div>
      ${roleChips ? `<div class="cm-chips">${roleChips}</div>` : ''}
    </div>
  `;

  const bloatProjects = (stats.projects || [])
    .filter((pr) => (pr.topTools?.length || 0) > 0 || (pr.topFiles?.length || 0) > 0)
    .slice(0, 6);

  const projectBloatCard =
    bloatProjects.length > 0
      ? `<div class="cm-card">
          <div class="cm-section-title">
            <span>Что раздувает контекст по проектам (30д)</span>
            <span class="cm-muted" style="font-weight:400">инструменты и файлы по объёму влитых токенов</span>
          </div>
          ${bloatProjects
            .map((pr) => {
              const toolChips = (pr.topTools || [])
                .slice(0, 4)
                .map(
                  (t) =>
                    `<span class="cm-chip"><strong>${esc(t.name)}</strong> ~${fmtTokens(t.tokens)} (${t.calls}×)</span>`,
                )
                .join('');
              const fileChips = (pr.topFiles || [])
                .slice(0, 4)
                .map(
                  (f) =>
                    `<span class="cm-chip" title="${esc(f.path)}">📄 ${esc(f.name)} ~${fmtTokens(f.tokens)} (${f.reads}×)</span>`,
                )
                .join('');
              const heavyCmds = (pr.topHeavy || [])
                .filter((h) => !h.label.startsWith('read_file ') && !h.label.startsWith('view_file '))
                .slice(0, 2)
                .map((h) => `<span class="cm-chip">⚡ ${esc(h.label)} ~${fmtTokens(h.tokens)}</span>`)
                .join('');
              return `
                <div class="cm-bloat-proj">
                  <div class="cm-row">
                    <strong>${esc(pr.name)}</strong>
                    <span class="cm-muted cm-mono" style="font-size:11.5px">≈${fmtTokens(pr.d30Eq)} вх.${pr.agentShare30 > 0 ? ` · субагенты ${pr.agentShare30}%` : ''}</span>
                  </div>
                  ${toolChips ? `<div class="cm-chips">${toolChips}</div>` : ''}
                  ${fileChips || heavyCmds ? `<div class="cm-chips">${fileChips}${heavyCmds}</div>` : ''}
                </div>`;
            })
            .join('')}
        </div>`
      : '';

  const globalToolsCard =
    (stats.tools || []).length > 0
      ? `<div class="cm-card">
          <div class="cm-section-title"><span>Топ инструментов во всех проектах (30д)</span></div>
          <table class="cm-table">
            <thead><tr><th>Инструмент</th><th class="cm-num">7д вызовы</th><th class="cm-num">30д вызовы</th><th class="cm-num">Токены в контекст</th></tr></thead>
            <tbody>
              ${stats.tools
                .slice(0, 12)
                .map(
                  (t) => `<tr>
                  <td class="cm-mono">${esc(t.name)}</td>
                  <td class="cm-num">${t.calls7}</td>
                  <td class="cm-num">${t.calls30}</td>
                  <td class="cm-num">~${fmtTokens(t.tokens30)}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>`
      : '';

  return `
    <div class="cm-grid">
      ${periodCard('Сегодня', p.today)}
      ${periodCard('Вчера', p.yesterday)}
      ${periodCard('7 дней', p.d7)}
      ${periodCard('30 дней', p.d30)}
    </div>

    ${splitCard}

    <div class="cm-card">
      <div class="cm-section-title"><span>Расход по дням (14 дней)</span><span class="cm-muted" style="font-weight:400">в эквиваленте ввода</span></div>
      <div class="cm-spark">${dailyBars}</div>
    </div>

    <div class="cm-quotas">
      <div class="cm-card">
        <div class="cm-section-title"><span>По проектам (30д)</span></div>
        <table class="cm-table">
          <thead><tr><th>Проект</th><th class="cm-num">Сегодня</th><th class="cm-num">7д</th><th class="cm-num">30д</th><th class="cm-num">Агенты</th><th class="cm-num">Hit</th></tr></thead>
          <tbody>
            ${(stats.projects || [])
              .slice(0, 12)
              .map(
                (pr) => `<tr>
                <td>${esc(pr.name)}</td>
                <td class="cm-num">${fmtTokens(pr.todayEq)}</td>
                <td class="cm-num">${fmtTokens(pr.d7Eq)}</td>
                <td class="cm-num">${fmtTokens(pr.d30Eq)}</td>
                <td class="cm-num">${pr.agentShare30 ? `${pr.agentShare30}%` : '—'}</td>
                <td class="cm-num">${pr.hit30}%</td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </div>

      <div class="cm-card">
        <div class="cm-section-title"><span>По моделям (30д)</span></div>
        <table class="cm-table">
          <thead><tr><th>Модель</th><th class="cm-num">Запр.</th><th class="cm-num">7д</th><th class="cm-num">30д</th><th class="cm-num">Hit</th></tr></thead>
          <tbody>
            ${(stats.models || [])
              .slice(0, 12)
              .map(
                (m) => `<tr>
                <td class="cm-mono">${esc(m.name)}</td>
                <td class="cm-num">${m.requests}</td>
                <td class="cm-num">${fmtTokens(m.d7Eq)}</td>
                <td class="cm-num">${fmtTokens(m.d30Eq)}</td>
                <td class="cm-num">${m.hit30}%</td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>

    ${projectBloatCard}
    ${globalToolsCard}
  `;
}

function renderSettingsTab(settings, statusMsg) {
  const s = settings || {};
  return `
    <div class="cm-card">
      <div class="cm-section-title"><span>Настройки cache-meter</span></div>
      <form id="cm-settings-form" style="display:flex;flex-direction:column;gap:12px">
        <div class="cm-form-grid">
          <div class="cm-field">
            <label for="s-ttl">Prompt Cache TTL (минуты)</label>
            <select id="s-ttl" name="ttlMinutes">
              ${[5, 15, 30, 60]
                .map((v) => `<option value="${v}" ${s.ttlMinutes === v ? 'selected' : ''}>${v} мин${v === 60 ? ' (1h)' : ''}</option>`)
                .join('')}
            </select>
          </div>
          <div class="cm-field">
            <label for="s-yellow">Жёлтый порог контекста (k токенов)</label>
            <input id="s-yellow" name="yellowK" type="number" min="10" max="900" value="${s.yellowK ?? 200}">
          </div>
          <div class="cm-field">
            <label for="s-orange">Оранжевый порог (k токенов)</label>
            <input id="s-orange" name="orangeK" type="number" min="10" max="950" value="${s.orangeK ?? 300}">
          </div>
          <div class="cm-field">
            <label for="s-red">Красный порог (k токенов)</label>
            <input id="s-red" name="redK" type="number" min="20" max="1000" value="${s.redK ?? 400}">
          </div>
          <div class="cm-field">
            <label for="s-exp">Предупреждать об истёкшем кэше от (k, 0=выкл)</label>
            <input id="s-exp" name="warnExpiredOverK" type="number" min="0" max="1000" value="${s.warnExpiredOverK ?? 100}">
          </div>
          <div class="cm-field">
            <label for="s-big">Крупный результат инструмента от (k, 0=выкл)</label>
            <input id="s-big" name="warnBigResultK" type="number" min="0" max="500" value="${s.warnBigResultK ?? 15}">
          </div>
          <div class="cm-field">
            <label for="s-rep">Предупреждать при N-м чтении файла (0=выкл)</label>
            <input id="s-rep" name="warnRepeatedRead" type="number" min="0" max="50" value="${s.warnRepeatedRead ?? 3}">
          </div>
          <div class="cm-field">
            <label for="s-ka">Задержка авто-пинга (мин, 1–60)</label>
            <input id="s-ka" name="keepaliveMinutes" type="number" min="1" max="60" value="${(s.keepaliveMinutes ?? 9) || 9}">
          </div>
          <div class="cm-field">
            <label for="s-kactx">Авто-пинг от контекста (k, 0=любой)</label>
            <input id="s-kactx" name="keepaliveMinContextK" type="number" min="0" max="500" value="${s.keepaliveMinContextK ?? 0}">
          </div>
        </div>
        <label class="cm-check">
          <input type="checkbox" name="keepaliveEnabled" ${s.keepaliveEnabled !== false && (s.keepaliveMinutes ?? 9) > 0 ? 'checked' : ''}>
          <span>Авто-пинг кэша при простое (однократно, пока открыта панель Cache Meter; сброс после вашего промпта)</span>
        </label>
        <label class="cm-check">
          <input type="checkbox" name="inlineSummaryHook" ${s.inlineSummaryHook !== false ? 'checked' : ''}>
          <span>Показывать строку сводки под каждым ответом (PostInvocation hook, скрыта от модели)</span>
        </label>
        <label class="cm-check">
          <input type="checkbox" name="expiredPreHook" ${s.expiredPreHook !== false ? 'checked' : ''}>
          <span>Предупреждать перед запросом при истёкшем кэше (PreInvocation hook)</span>
        </label>
        <div class="cm-row">
          <button type="submit" class="cm-btn primary">Сохранить настройки</button>
          <span class="cm-muted">${esc(statusMsg || '')}</span>
        </div>
      </form>
    </div>
  `;
}

export function renderApp(container, state) {
  if (!state.live) {
    container.innerHTML = `<div class="cm-root"><div class="cm-card cm-empty">Загрузка телеметрии…</div></div>`;
    return;
  }

  const tabs = [
    { id: 'session', label: 'Сессия' },
    { id: 'stats', label: 'Статистика' },
    { id: 'settings', label: 'Настройки' },
  ];

  let bodyHtml = '';
  if (state.tab === 'session') bodyHtml = renderSessionTab(state.live);
  else if (state.tab === 'stats') bodyHtml = renderStatsTab(state.stats);
  else bodyHtml = renderSettingsTab(state.live.settings, state.settingsStatus);

  const attachBtn = state.canAttachContext
    ? `<button type="button" class="cm-btn" data-action="attach-context" title="Прикрепить сводку к следующему сообщению">Прикрепить к промпту</button>`
    : '';

  container.innerHTML = `
    <div class="cm-root">
      ${renderHero(state.live, state)}
      <div class="cm-tabs" role="tablist">
        ${tabs
          .map(
            (t) =>
              `<button type="button" role="tab" class="cm-tab ${state.tab === t.id ? 'active' : ''}" data-action="tab" data-tab="${t.id}">${t.label}</button>`,
          )
          .join('')}
        <span class="cm-spacer"></span>
        ${attachBtn}
      </div>
      ${bodyHtml}
    </div>
  `;
}
