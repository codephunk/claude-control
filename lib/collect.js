import fs from 'node:fs';
import path from 'node:path';
import {
  CLAUDE_DIR, SESSIONS_DIR, JOBS_DIR, TASKS_DIR, PROJECTS_DIR,
  readJSON, listDir, isAlive, run, readDefaults, findTranscript, modelLabel, contextLimitFor,
} from './util.js';
import { readTranscript, spawnOwner } from './scanner.js';
import { costOf, rateFor } from './pricing.js';

/** Snapshot every process once and index by pid. Gives us STAT (paused?),
 *  pgid (for group signals), ppid (for the process tree) and the full command
 *  line (model/effort flags). */
async function psSnapshot() {
  const map = new Map();
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,command=']);
  for (const line of stdout.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const [, pid, ppid, pgid, stat, command] = m;
    map.set(Number(pid), {
      pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), stat, command,
    });
  }
  return map;
}

/** ppid -> [childPid, ...] from the ps snapshot. */
function buildChildIndex(ps) {
  const kids = new Map();
  for (const p of ps.values()) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p.pid);
  }
  return kids;
}

/** All live descendant pids of root (DFS), excluding root itself. */
function descendantsOf(root, kids) {
  const out = [];
  const seen = new Set();
  const stack = [...(kids.get(root) || [])];
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    for (const c of kids.get(pid) || []) stack.push(c);
  }
  return out;
}

/** Turn a raw process command into something readable for the UI. Tool-spawned
 *  shells look like: `/bin/zsh -c source <snapshot> ... && eval '<REAL CMD>' < /dev/null && pwd ...`
 *  — we surface the real command the agent actually ran. */
function cleanCmd(cmd) {
  if (!cmd) return '';
  let s = cmd;
  const ev = s.match(/eval '([\s\S]*?)' </);
  if (ev) s = ev[1];
  s = s.replace(/\\012/g, '\n').replace(/\r/g, '');
  s = s.replace(/^cd\s+\S+\s*\n+/, '');
  s = s.replace(/\n+/g, ' ; ').replace(/\s+/g, ' ').trim();
  if (!ev) s = s.replace(/^\/\S+\/([^/\s]+)(\s|$)/, '$1$2');
  return s.slice(0, 2000);
}

/** Parent links for forked background agents, from the daemon roster. */
function loadParentLinks() {
  const roster = readJSON(path.join(CLAUDE_DIR, 'daemon', 'roster.json'), {}) || {};
  const links = new Map();
  for (const w of Object.values(roster.workers || {})) {
    const launch = w && w.dispatch && w.dispatch.launch;
    const own = w && w.sessionId;
    if (!launch || !own || launch.mode !== 'resume' || !launch.sessionId) continue;
    const base = String(launch.sessionId).split('/').pop() || '';
    const m = base.match(/([0-9a-f-]{36})/i);
    if (m && m[1] !== own) links.set(own, m[1]);
  }
  return links;
}

/** The in-progress / next todo for a session, from ~/.claude/tasks/<id>/*.json */
function readTodos(sessionId) {
  const dir = path.join(TASKS_DIR, sessionId);
  let files;
  try { files = fs.readdirSync(dir); } catch { return null; }
  const items = [];
  for (const f of files) {
    if (!/^\d+\.json$/.test(f)) continue;
    const t = readJSON(path.join(dir, f));
    if (t && t.subject) items.push(t);
  }
  if (!items.length) return null;
  const done = items.filter((i) => i.status === 'completed').length;
  const inProgress = items.find((i) => i.status === 'in_progress');
  const pending = items.find((i) => i.status === 'pending');
  return {
    total: items.length,
    done,
    active: (inProgress && (inProgress.activeForm || inProgress.subject)) ||
            (pending && pending.subject) || null,
  };
}

/** Detected "paused" via the ps STAT column: a 'T' means stopped (SIGSTOP). */
function isPaused(stat) {
  return !!stat && stat.includes('T');
}

const SUBAGENT_ACTIVE_MS = 25_000; // a subagent file touched this recently ≈ live

/** Recursively collect `agent-*.jsonl` transcripts under a directory. */
export function walkSubagentFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && /^agent-.*\.jsonl$/.test(e.name)) out.push(full);
    }
  }
  return out;
}

/**
 * Build the sub-agent TREE for a session: every agent-*.jsonl under the
 * session's subagents/ dir, linked parent→child via the toolUseId recorded in
 * each agent's .meta.json (the parent's transcript contains that tool_use, so
 * the scanner knows which file issued it). Depth-2 agents (a sub-agent's
 * sub-agent) hang off their spawning agent, not the session root.
 */
function subagentTree(transcriptPath, sessionId, now) {
  if (!transcriptPath) return { roots: [], count: 0, active: 0, tokens: emptyTok() };
  const dir = path.join(path.dirname(transcriptPath), sessionId, 'subagents');
  const files = walkSubagentFiles(dir);
  const nodes = new Map(); // absFile -> node
  const tok = emptyTok();
  let active = 0;

  for (const f of files) {
    const tx = readTranscript(f);
    if (!tx) continue;
    let mt = 0;
    try { mt = fs.statSync(f).mtimeMs; } catch {}
    const meta = readJSON(f.replace(/\.jsonl$/, '.meta.json')) || {};
    const isWorkflow = f.includes(`${path.sep}workflows${path.sep}`);
    const wfRun = isWorkflow ? (f.match(/workflows[/\\](wf_[^/\\]+)/) || [])[1] || null : null;
    const t = tx.tokens.total;
    tok.input += t.input; tok.output += t.output;
    tok.cacheCreate += t.cacheCreate; tok.cacheRead += t.cacheRead;
    tok.requests += t.requests || 0;
    const live = now - mt < SUBAGENT_ACTIVE_MS;
    if (live) active += 1;
    nodes.set(f, {
      id: path.basename(f).replace(/^agent-/, '').replace(/\.jsonl$/, '').slice(0, 12),
      key: path.relative(PROJECTS_DIR, f),
      type: meta.agentType || (isWorkflow ? 'workflow' : 'task'),
      depth: meta.spawnDepth || 1,
      workflowRun: wfRun,
      doing: meta.description || tx.firstPrompt || tx.title || tx.lastPrompt || null,
      status: live ? 'live' : 'done',
      lastActivity: mt || tx.lastActivity || 0,
      model: tx.lastModel,
      modelLabel: modelLabel(tx.lastModel),
      tokens: { billable: t.billable, grand: t.grand, output: t.output, input: t.input,
        cacheCreate: t.cacheCreate, cacheRead: t.cacheRead, requests: t.requests },
      cost: costOf(t, tx.lastModel),
      lastThinking: tx.lastThinking,
      lastText: tx.lastText,
      lastTool: tx.lastTool,
      _toolUseId: meta.toolUseId || null,
      children: [],
    });
  }

  // link children to spawning agents (after all files are scanned, so the
  // spawn index has seen every tool_use)
  const roots = [];
  for (const [f, node] of nodes) {
    const owner = spawnOwner(node._toolUseId);
    if (owner && owner !== transcriptPath && nodes.has(owner)) {
      nodes.get(owner).children.push(node);
    } else {
      roots.push(node);
    }
  }
  const byActivity = (a, b) =>
    (a.status === 'live' ? 0 : 1) - (b.status === 'live' ? 0 : 1) ||
    (b.lastActivity || 0) - (a.lastActivity || 0);
  const sortRec = (list) => { list.sort(byActivity); list.forEach((n) => sortRec(n.children)); };
  sortRec(roots);
  for (const n of nodes.values()) delete n._toolUseId;

  tok.grand = tok.input + tok.output + tok.cacheCreate + tok.cacheRead;
  tok.billable = tok.input + tok.output + tok.cacheCreate;
  return { roots, count: nodes.size, active, tokens: tok };
}

function emptyTok() {
  return { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, requests: 0, grand: 0, billable: 0 };
}

/** Add a sub-agent token bundle into a session's total token bundle. */
function withSubagentTokens(tokens, sub) {
  if (!sub || !sub.count) return tokens;
  const base = tokens || { total: emptyTok(), task: emptyTok() };
  const t = base.total, s = sub.tokens;
  return {
    task: base.task,
    total: {
      input: t.input + s.input,
      output: t.output + s.output,
      cacheCreate: t.cacheCreate + s.cacheCreate,
      cacheRead: t.cacheRead + s.cacheRead,
      requests: t.requests + s.requests,
      grand: t.grand + s.grand,
      billable: t.billable + s.billable,
    },
    main: t,
    sub: s,
  };
}

function flagValue(command, flag) {
  if (!command) return null;
  const re = new RegExp(`${flag}\\s+(\\S+)`);
  const m = command.match(re);
  return m ? m[1] : null;
}

/**
 * Collect every live Claude Code session with full enrichment.
 */
export async function collectAgents(selfSessionId = null) {
  const now = Date.now();
  const defaults = readDefaults();
  const ps = await psSnapshot();
  const kids = buildChildIndex(ps);
  const parentLinks = loadParentLinks();

  const sessionFiles = listDir(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
  const agents = [];
  const sidToPid = new Map();

  for (const f of sessionFiles) {
    const meta = readJSON(path.join(SESSIONS_DIR, f));
    if (!meta || !meta.pid) continue;
    if (!isAlive(meta.pid)) continue;

    const proc = ps.get(meta.pid) || null;
    const job = meta.jobId ? readJSON(path.join(JOBS_DIR, meta.jobId, 'state.json')) : null;

    const respawn = (job && Array.isArray(job.respawnFlags)) ? job.respawnFlags.join(' ') : '';
    const cmd = proc ? proc.command : '';
    const model = flagValue(cmd, '--model') || flagValue(respawn, '--model') || defaults.model || null;
    const effort = flagValue(cmd, '--effort') || flagValue(respawn, '--effort') || defaults.effort || null;

    const transcriptPath = findTranscript(meta.sessionId);
    const tx = transcriptPath ? readTranscript(transcriptPath) : null;

    const sub = subagentTree(transcriptPath, meta.sessionId, now);
    const tokens = withSubagentTokens(tx ? tx.tokens : null, sub);
    const subagentCount = sub.count || (tx ? tx.subagents : 0);

    const todos = readTodos(meta.sessionId);
    const working =
      (job && job.state === 'working' && job.detail && job.detail !== 'No response requested.' ? job.detail : null) ||
      (todos && todos.active) ||
      (tx && tx.title) ||
      meta.name ||
      (job && job.intent) ||
      (tx && tx.lastPrompt) ||
      null;

    const paused = proc ? isPaused(proc.stat) : false;
    const isBg = meta.kind === 'bg' || meta.kind === 'background';
    const isCloud = meta.kind === 'remote' || meta.backend === 'cloud' || meta.location === 'cloud';
    const location = isCloud ? 'cloud' : (meta.cwd || null);

    // context window occupancy (latest request's full prompt size)
    const ctxLimit = contextLimitFor(model);
    const context = tx && tx.context ? {
      tokens: tx.context.tokens,
      limit: ctxLimit,
      pct: Math.min(100, Math.round((tx.context.tokens / ctxLimit) * 100)),
      at: tx.context.at,
    } : null;

    sidToPid.set(meta.sessionId, meta.pid);

    agents.push({
      pid: meta.pid,
      pgid: proc ? proc.pgid : meta.pid,
      ppid: proc ? proc.ppid : null,
      sessionId: meta.sessionId,
      jobId: meta.jobId || (job ? job.daemonShort : null) || null,
      name: meta.name || (job && job.name) || (tx && tx.title) || null,
      kind: isBg ? 'background' : 'interactive',
      entrypoint: meta.entrypoint || null,
      version: meta.version || null,
      cwd: meta.cwd || null,
      location,
      isCloud,
      isSelf: !!selfSessionId && meta.sessionId === selfSessionId,

      status: paused ? 'paused' : (meta.status || (job && job.state) || 'unknown'),
      jobState: job ? job.state : null,
      tempo: job ? job.tempo : null,
      paused,
      procStat: proc ? proc.stat : null,

      model,
      modelLabel: modelLabel(model),
      effort,

      working,
      lastPrompt: tx ? tx.lastPrompt : (job ? job.intent : null),
      todos: todos || null,
      gitBranch: tx ? tx.gitBranch : null,
      context,
      lastThinking: tx ? tx.lastThinking : null,
      lastText: tx ? tx.lastText : null,
      lastTool: tx ? tx.lastTool : null,

      subagents: subagentCount,
      subagentsActive: sub.active,
      subagentRoots: sub.roots,     // full tree (also used by the detail view)
      tokens,
      cost: tokens ? { session: costOf(tokens.total, model), task: costOf(tokens.task, model) } : null,

      parentSessionId: parentLinks.get(meta.sessionId) || null,
      parentPid: null,
      childPids: [],

      _descPids: proc ? descendantsOf(meta.pid, kids) : [],
      procs: [],

      startedAt: meta.startedAt || null,
      updatedAt: meta.statusUpdatedAt || meta.updatedAt || null,
      lastActivity: tx ? tx.lastActivity : null,
      hasTranscript: !!transcriptPath,
      transcriptKey: transcriptPath ? path.relative(PROJECTS_DIR, transcriptPath) : null,
    });
  }

  // ---- resolve parent/child relationships between agents ----
  const agentPids = new Set(agents.map((a) => a.pid));
  const byPid = new Map(agents.map((a) => [a.pid, a]));
  for (const a of agents) {
    if (a.parentSessionId && sidToPid.has(a.parentSessionId)) {
      a.parentPid = sidToPid.get(a.parentSessionId);
      const parent = byPid.get(a.parentPid);
      if (parent) parent.childPids.push(a.pid);
    }
  }

  // ---- materialize each agent's live process tree (exclude other agents) ----
  for (const a of agents) {
    a.procs = a._descPids
      .filter((pid) => !agentPids.has(pid))
      .map((pid) => ps.get(pid))
      .filter(Boolean)
      .map((p) => ({ pid: p.pid, cmd: cleanCmd(p.command), stat: p.stat, paused: isPaused(p.stat) }));
    delete a._descPids;
  }

  // ---- ordering: parents first, each followed immediately by its children ----
  const roots = agents.filter((a) => !a.parentPid);
  roots.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'interactive' ? -1 : 1;
    return (b.updatedAt || b.startedAt || 0) - (a.updatedAt || a.startedAt || 0);
  });
  const ordered = [];
  for (const r of roots) {
    ordered.push(r);
    for (const cp of r.childPids) {
      const child = byPid.get(cp);
      if (child) ordered.push(child);
    }
  }
  for (const a of agents) if (!ordered.includes(a)) ordered.push(a);

  const summary = {
    active: agents.length,
    interactive: agents.filter((a) => a.kind === 'interactive').length,
    background: agents.filter((a) => a.kind === 'background').length,
    busy: agents.filter((a) => a.status === 'busy').length,
    paused: agents.filter((a) => a.paused).length,
    subagents: agents.reduce((s, a) => s + (a.subagents || 0), 0),
    subagentsActive: agents.reduce((s, a) => s + (a.subagentsActive || 0), 0),
    procs: agents.reduce((s, a) => s + a.procs.length, 0),
    tokensProcessed: agents.reduce((s, a) => s + (a.tokens ? a.tokens.total.grand : 0), 0),
    billableTokens: agents.reduce((s, a) => s + (a.tokens ? a.tokens.total.billable : 0), 0),
    outputTokens: agents.reduce((s, a) => s + (a.tokens ? a.tokens.total.output : 0), 0),
    cost: agents.reduce((s, a) => s + (a.cost ? a.cost.session : 0), 0),
  };

  return { agents: ordered, summary, defaults, ts: Date.now() };
}

/** Rich detail for one agent: identity, full token + cost breakdown,
 *  efficiency metrics, the sub-agent tree, and the process tree. */
export async function agentDetail(pid, selfSessionId = null) {
  const { agents } = await collectAgents(selfSessionId);
  const a = agents.find((x) => x.pid === Number(pid));
  if (!a) return null;
  const now = Date.now();

  const t = a.tokens && a.tokens.total;
  const r = rateFor(a.model);
  const costBreakdown = t ? {
    input: t.input * r.input / 1e6,
    output: t.output * r.output / 1e6,
    cacheCreate: t.cacheCreate * r.cacheWrite / 1e6,
    cacheRead: t.cacheRead * r.cacheRead / 1e6,
  } : null;
  const efficiency = t ? {
    requests: t.requests,
    avgTokensPerRequest: t.requests ? Math.round(t.grand / t.requests) : 0,
    outputPerRequest: t.requests ? Math.round(t.output / t.requests) : 0,
    outInRatio: t.input ? +(t.output / t.input).toFixed(2) : null,
    cacheHitRatio: (t.cacheRead + t.input) ? +(t.cacheRead / (t.cacheRead + t.input)).toFixed(3) : null,
    subagentShareOfCost: a.cost && a.cost.session && a.tokens && a.tokens.sub
      ? +(costOf(a.tokens.sub, a.model) / a.cost.session).toFixed(2) : 0,
  } : null;

  return {
    ...a,
    rates: { model: a.model },
    subagentTokens: a.tokens && a.tokens.sub ? a.tokens.sub : null,
    mainTokens: a.tokens && a.tokens.main ? a.tokens.main : (a.tokens && a.tokens.total),
    costBreakdown,
    efficiency,
    uptimeMs: a.startedAt ? now - a.startedAt : null,
    ts: now,
  };
}
