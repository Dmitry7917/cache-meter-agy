/**
 * Cross-session and cross-project statistics aggregator (today, yesterday, 7d, 30d),
 * including main-vs-subagent budget breakdown and per-project context bloat diagnostics.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findAppDataDir, listConversationsFromDb } from './antigravity.mjs';
import {
  addTokens,
  baseName,
  cacheHitPercent,
  cacheSavings,
  dayKeyLocal,
  DEFAULT_SETTINGS,
  inputEquivalent,
  NO_TOKENS,
} from './format.mjs';
import { readTranscriptAnalysis, statOf, transcriptPathFor } from './transcript.mjs';

let statsCache = { builtAt: 0, ttlMinutes: 0, data: null };
const STATS_CACHE_TTL_MS = 15_000;

function emptyDay(key) {
  return {
    day: key,
    answers: 0,
    requests: 0,
    mainRequests: 0,
    agentRequests: 0,
    agentConvs: new Set(),
    main: { ...NO_TOKENS },
    agents: { ...NO_TOKENS },
    losses: 0,
    lostWritten: 0,
  };
}

function summarizeDays(dayMap, allowedKeys) {
  let answers = 0;
  let requests = 0;
  let mainRequests = 0;
  let agentRequests = 0;
  const agentConvs = new Set();
  let main = { ...NO_TOKENS };
  let agents = { ...NO_TOKENS };
  let losses = 0;
  let lostWritten = 0;

  for (const key of allowedKeys) {
    const d = dayMap.get(key);
    if (!d) continue;
    answers += d.answers;
    requests += d.requests;
    mainRequests += d.mainRequests;
    agentRequests += d.agentRequests;
    for (const cid of d.agentConvs) agentConvs.add(cid);
    main = addTokens(main, d.main);
    agents = addTokens(agents, d.agents);
    losses += d.losses;
    lostWritten += d.lostWritten;
  }

  const combined = addTokens(main, agents);
  const mainEq = inputEquivalent(main);
  const agentsEq = inputEquivalent(agents);
  const totalEq = mainEq + agentsEq;
  const agentSharePercent = totalEq > 0 ? Math.round((agentsEq / totalEq) * 100) : 0;

  return {
    answers,
    requests,
    mainRequests,
    agentRequests,
    agentConversations: agentConvs.size,
    main,
    agents,
    combined,
    mainEq,
    agentsEq,
    inputEquivalent: inputEquivalent(combined),
    savedTokens: cacheSavings(combined),
    hitPercent: cacheHitPercent(combined.input, combined.read),
    mainHitPercent: cacheHitPercent(main.input, main.read),
    agentsHitPercent: cacheHitPercent(agents.input, agents.read),
    mainSharePercent: totalEq > 0 ? 100 - agentSharePercent : 0,
    agentSharePercent,
    losses,
    lostWritten,
  };
}

function collectSwarmMetadata(appDataDir, convIds) {
  const swarmMap = new Map(); // workerConvId -> { parentId, role }
  for (const parentId of convIds) {
    const membersPath = join(appDataDir, 'brain', parentId, 'swarm', 'members.json');
    if (!existsSync(membersPath)) continue;
    try {
      const roster = JSON.parse(readFileSync(membersPath, 'utf-8'));
      for (const [name, m] of Object.entries(roster?.members || {})) {
        const cid = m?.conversation_id;
        if (!cid || cid === parentId) continue;
        swarmMap.set(cid, {
          parentId,
          role: m?.role || name || 'swarm',
        });
      }
    } catch {
      // ignore malformed roster
    }
  }
  return swarmMap;
}

export function buildGlobalStats(settings = DEFAULT_SETTINGS, now = Date.now()) {
  if (
    statsCache.data &&
    statsCache.ttlMinutes === settings.ttlMinutes &&
    now - statsCache.builtAt < STATS_CACHE_TTL_MS
  ) {
    return statsCache.data;
  }

  const appDataDir = findAppDataDir();
  const cutoffMs = now - 30 * 86_400_000;
  const dbConvs = listConversationsFromDb(appDataDir, 500);
  const convMap = new Map(dbConvs.map((c) => [c.id, c]));

  // Include any brain dir modified in the last 30 days even if absent from DB cache.
  const brainDir = join(appDataDir, 'brain');
  const convIds = new Set(dbConvs.filter((c) => c.lastModifiedMs >= cutoffMs).map((c) => c.id));
  try {
    for (const id of readdirSync(brainDir)) {
      if (convIds.has(id)) continue;
      const st = statOf(transcriptPathFor(appDataDir, id));
      if (st.size > 0 && st.mtime >= cutoffMs) convIds.add(id);
    }
  } catch {
    // ignore
  }

  const swarmMap = collectSwarmMetadata(appDataDir, convIds);
  for (const cid of swarmMap.keys()) {
    convIds.add(cid);
  }

  const days = new Map(); // YYYY-MM-DD -> day obj
  const projects = new Map(); // projectName -> project accumulators
  const models = new Map(); // model -> { d7, d30, requests }
  const tools = new Map(); // tool -> { calls7, calls30, tokens30 }
  const agentRoles = new Map(); // role -> { role, convs: Set, requests, tokens }

  const todayKey = dayKeyLocal(now);
  const yesterdayKey = dayKeyLocal(now - 86_400_000);
  const keys7 = [];
  const keys14 = [];
  const keys30 = [];
  for (let i = 0; i < 30; i++) {
    const k = dayKeyLocal(now - i * 86_400_000);
    keys30.push(k);
    if (i < 14) keys14.push(k);
    if (i < 7) keys7.push(k);
  }
  const set7 = new Set(keys7);

  for (const id of convIds) {
    const tPath = transcriptPathFor(appDataDir, id);
    if (!existsSync(tPath)) continue;
    const analysis = readTranscriptAnalysis(tPath, settings, { includeFullSizes: true });
    if (!analysis || analysis.requestCount === 0) continue;

    const meta = convMap.get(id);
    const swarmMeta = swarmMap.get(id);
    const parentMeta = swarmMeta?.parentId ? convMap.get(swarmMeta.parentId) : null;
    const isSubagent = Boolean(meta?.parentId || swarmMeta);
    const projectName = meta?.projectName || parentMeta?.projectName || 'Без проекта';
    const roleName = meta?.agentName || swarmMeta?.role || 'subagent';

    if (!projects.has(projectName)) {
      projects.set(projectName, {
        name: projectName,
        today: { ...NO_TOKENS },
        d7: { ...NO_TOKENS },
        d30: { ...NO_TOKENS },
        main30: { ...NO_TOKENS },
        agents30: { ...NO_TOKENS },
        agentConvs: new Set(),
        requests30: 0,
        tools: new Map(),
        files: new Map(),
        bigResults: [],
      });
    }
    const projEntry = projects.get(projectName);

    let convTokens30 = { ...NO_TOKENS };
    let convReqs30 = 0;

    for (const turn of analysis.turns) {
      if (!turn.startedAt && !turn.endedAt) continue;
      const tMs = turn.endedAt || turn.startedAt;
      if (tMs < cutoffMs) continue;
      const dk = dayKeyLocal(tMs);
      if (!days.has(dk)) days.set(dk, emptyDay(dk));
      const d = days.get(dk);

      if (!isSubagent && turn.requests > 0) {
        d.answers += 1;
      }
      d.requests += turn.requests;
      if (isSubagent) {
        d.agents = addTokens(d.agents, turn.tokens);
        d.agentRequests += turn.requests;
        d.agentConvs.add(id);
      } else {
        d.main = addTokens(d.main, turn.tokens);
        d.mainRequests += turn.requests;
      }

      if (dk === todayKey) projEntry.today = addTokens(projEntry.today, turn.tokens);
      if (set7.has(dk)) projEntry.d7 = addTokens(projEntry.d7, turn.tokens);
      projEntry.d30 = addTokens(projEntry.d30, turn.tokens);
      projEntry.requests30 += turn.requests;
      if (isSubagent) {
        projEntry.agents30 = addTokens(projEntry.agents30, turn.tokens);
        projEntry.agentConvs.add(id);
      } else {
        projEntry.main30 = addTokens(projEntry.main30, turn.tokens);
      }

      convTokens30 = addTokens(convTokens30, turn.tokens);
      convReqs30 += turn.requests;

      const m = turn.model || analysis.lastModel || 'unknown';
      const me = models.get(m) || { name: m, d7: { ...NO_TOKENS }, d30: { ...NO_TOKENS }, requests: 0 };
      if (set7.has(dk)) me.d7 = addTokens(me.d7, turn.tokens);
      me.d30 = addTokens(me.d30, turn.tokens);
      me.requests += turn.requests;
      models.set(m, me);
    }

    if (isSubagent && convReqs30 > 0) {
      const re = agentRoles.get(roleName) || {
        role: roleName,
        convs: new Set(),
        requests: 0,
        tokens: { ...NO_TOKENS },
      };
      re.convs.add(id);
      re.requests += convReqs30;
      re.tokens = addTokens(re.tokens, convTokens30);
      agentRoles.set(roleName, re);
    }

    for (const loss of analysis.losses) {
      if (loss.at < cutoffMs) continue;
      const dk = dayKeyLocal(loss.at);
      if (!days.has(dk)) days.set(dk, emptyDay(dk));
      days.get(dk).losses += 1;
      days.get(dk).lostWritten += loss.written || 0;
    }

    if (convReqs30 > 0) {
      const lastDk = analysis.lastRequestAt ? dayKeyLocal(analysis.lastRequestAt) : '';
      const in7 = lastDk && set7.has(lastDk);

      for (const tu of analysis.toolUsage) {
        const te = tools.get(tu.name) || { name: tu.name, calls7: 0, calls30: 0, tokens30: 0 };
        te.calls30 += tu.calls;
        if (in7) te.calls7 += tu.calls;
        te.tokens30 += tu.tokens;
        tools.set(tu.name, te);

        const pTool = projEntry.tools.get(tu.name) || { name: tu.name, calls: 0, tokens: 0 };
        pTool.calls += tu.calls;
        pTool.tokens += tu.tokens;
        projEntry.tools.set(tu.name, pTool);
      }

      for (const fu of analysis.fileUsage || []) {
        const prevF = projEntry.files.get(fu.path) || {
          path: fu.path,
          name: baseName(fu.path) || fu.path,
          reads: 0,
          tokens: 0,
        };
        prevF.reads += fu.reads;
        prevF.tokens += fu.tokens;
        projEntry.files.set(fu.path, prevF);
      }

      for (const br of analysis.bigResults || []) {
        if (br.at && br.at < cutoffMs) continue;
        projEntry.bigResults.push({ label: br.label, tokens: br.tokens });
      }
    }
  }

  const daily14 = [...keys14].reverse().map((k) => {
    const d = days.get(k) || emptyDay(k);
    const combined = addTokens(d.main, d.agents);
    return {
      day: k,
      answers: d.answers,
      requests: d.requests,
      hitPercent: cacheHitPercent(combined.input, combined.read),
      mainEq: inputEquivalent(d.main),
      agentsEq: inputEquivalent(d.agents),
      inputEquivalent: inputEquivalent(combined),
      savedTokens: cacheSavings(combined),
      losses: d.losses,
    };
  });

  const projectRows = [...projects.values()]
    .map((p) => {
      const main30Eq = inputEquivalent(p.main30);
      const agents30Eq = inputEquivalent(p.agents30);
      const d30Eq = inputEquivalent(p.d30);
      return {
        name: p.name,
        todayEq: inputEquivalent(p.today),
        d7Eq: inputEquivalent(p.d7),
        d30Eq,
        main30Eq,
        agents30Eq,
        agentShare30: d30Eq > 0 ? Math.round((agents30Eq / d30Eq) * 100) : 0,
        agentConvs30: p.agentConvs.size,
        hit30: cacheHitPercent(p.d30.input, p.d30.read),
        requests30: p.requests30,
        topTools: [...p.tools.values()]
          .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls)
          .slice(0, 5),
        topFiles: [...p.files.values()]
          .sort((a, b) => b.tokens - a.tokens || b.reads - a.reads)
          .slice(0, 5),
        topHeavy: [...p.bigResults]
          .sort((a, b) => b.tokens - a.tokens)
          .slice(0, 3),
      };
    })
    .sort((a, b) => b.d30Eq - a.d30Eq);

  const modelRows = [...models.values()]
    .map((m) => ({
      name: m.name,
      requests: m.requests,
      d7Eq: inputEquivalent(m.d7),
      d30Eq: inputEquivalent(m.d30),
      hit30: cacheHitPercent(m.d30.input, m.d30.read),
      read30: m.d30.read,
      input30: m.d30.input,
      output30: m.d30.output,
    }))
    .sort((a, b) => b.d30Eq - a.d30Eq);

  const toolRows = [...tools.values()]
    .sort((a, b) => b.tokens30 - a.tokens30 || b.calls30 - a.calls30)
    .slice(0, 25);

  const agentRoleRows = [...agentRoles.values()]
    .map((r) => ({
      role: r.role,
      conversations: r.convs.size,
      requests: r.requests,
      inputEquivalent: inputEquivalent(r.tokens),
      hitPercent: cacheHitPercent(r.tokens.input, r.tokens.read),
    }))
    .sort((a, b) => b.inputEquivalent - a.inputEquivalent);

  const result = {
    now,
    periods: {
      today: summarizeDays(days, [todayKey]),
      yesterday: summarizeDays(days, [yesterdayKey]),
      d7: summarizeDays(days, keys7),
      d30: summarizeDays(days, keys30),
    },
    daily14,
    projects: projectRows,
    models: modelRows,
    tools: toolRows,
    agentRoles: agentRoleRows,
  };

  statsCache = { builtAt: now, ttlMinutes: settings.ttlMinutes, data: result };
  return result;
}
