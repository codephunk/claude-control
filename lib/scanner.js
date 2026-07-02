import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { PROJECTS_DIR, SESSIONS_DIR, listDir, readJSON } from './util.js';

/**
 * Unified incremental transcript scanner.
 *
 * One pass over each transcript produces BOTH:
 *   - per-file stats (token totals, models, current task, context size,
 *     latest reasoning/text/tool) — what the fleet view needs, and
 *   - a global, searchable event log (prompts, assistant text, thinking,
 *     tool calls, commands, errors) — what the log view needs.
 *
 * Transcripts are append-only JSONL and can reach tens of MB, so per-file
 * state tracks a byte offset and only newly appended bytes are parsed on each
 * poll. Live sessions are parsed in full (their token totals must be exact);
 * recently-dead sessions are ingested tail-first (last TAIL_BYTES) purely for
 * the event log and marked `partial`.
 */

const EVENT_CAP = Number(process.env.CLAUDE_CONTROL_EVENT_CAP) || 40_000;
const WINDOW_H = Number(process.env.CLAUDE_CONTROL_EVENT_WINDOW_H) || 48;
const TAIL_BYTES = (Number(process.env.CLAUDE_CONTROL_TAIL_MB) || 3) * 1024 * 1024;
const SNIP = 300;

// ---------------------------------------------------------------- event store
const events = [];          // { seq, ts, sid, project, agent, agentType, kind, text }
let seq = 0;

function pushEvent(ev) {
  ev.seq = ++seq;
  events.push(ev);
  if (events.length > EVENT_CAP + 4000) events.splice(0, events.length - EVENT_CAP);
}

/** toolUseId -> file that issued the spawning tool_use (for sub-agent trees). */
const spawnOwners = new Map();

// ---------------------------------------------------------------- file states
const cache = new Map(); // absPath -> state

function freshState(meta) {
  return {
    meta,                 // { sid, project, agent ('main'|agentId), title }
    size: 0,
    offset: 0,
    partial: '',
    partialStats: false,  // tail-parsed: token totals are incomplete
    decoder: new StringDecoder('utf8'),
    totals: { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, requests: 0 },
    turnStart: { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, requests: 0 },
    models: new Set(),
    lastModel: null,
    subagents: 0,
    sidechainMsgs: 0,
    currentTaskPrompt: null,
    firstPrompt: null,
    aiTitle: null,
    lastPrompt: null,
    gitBranch: null,
    lastActivity: 0,
    lastTs: 0,
    // context = size of the prompt on the most recent request
    lastUsage: null,      // { input, cacheRead, cacheCreate, output, ts }
    lastThinking: null,   // latest non-empty reasoning snippet
    lastThinkingTs: 0,
    lastText: null,       // latest assistant prose snippet
    lastTool: null,       // { name, detail, ts }
  };
}

function snip(s, n = SNIP) {
  if (!s) return null;
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function addUsage(acc, usage) {
  if (!usage) return;
  acc.input += usage.input_tokens || 0;
  acc.output += usage.output_tokens || 0;
  acc.cacheCreate += usage.cache_creation_input_tokens || 0;
  acc.cacheRead += usage.cache_read_input_tokens || 0;
  acc.requests += 1;
}

function isHumanPrompt(o) {
  if (o.type !== 'user' || o.isSidechain || o.isMeta) return false;
  const c = o.message && o.message.content;
  if (typeof c === 'string') return c.trim().length > 0 && !c.startsWith('<local-command-caveat>');
  if (Array.isArray(c)) {
    const hasToolResult = c.some((b) => b && b.type === 'tool_result');
    const hasText = c.some((b) => b && b.type === 'text' && (b.text || '').trim());
    return hasText && !hasToolResult;
  }
  return false;
}

function promptText(o) {
  const c = o.message && o.message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    const t = c.find((b) => b && b.type === 'text');
    return t ? t.text : null;
  }
  return null;
}

/** One human-readable line for a tool_use input. */
function toolDetail(name, input) {
  if (!input || typeof input !== 'object') return '';
  const cand = input.command || input.description || input.prompt || input.file_path ||
    input.pattern || input.query || input.url || input.skill || input.subject;
  if (cand) return snip(String(cand), 220);
  const firstStr = Object.values(input).find((v) => typeof v === 'string' && v.trim());
  return firstStr ? snip(firstStr, 220) : '';
}

const SPAWN_TOOLS = new Set(['Task', 'Agent', 'Workflow']);

function processLine(line, st, file) {
  let o;
  try { o = JSON.parse(line); } catch { return; }
  const type = o.type;
  const m = st.meta;
  const ts = o.timestamp ? (Date.parse(o.timestamp) || st.lastTs) : st.lastTs;
  if (ts) st.lastTs = ts;

  if (type === 'assistant') {
    const msg = o.message || {};
    if (msg.model && msg.model !== '<synthetic>') {
      st.models.add(msg.model);
      st.lastModel = msg.model;
    }
    if (msg.usage) {
      addUsage(st.totals, msg.usage);
      st.lastUsage = {
        input: msg.usage.input_tokens || 0,
        cacheRead: msg.usage.cache_read_input_tokens || 0,
        cacheCreate: msg.usage.cache_creation_input_tokens || 0,
        output: msg.usage.output_tokens || 0,
        ts,
      };
    }
    if (o.isSidechain) st.sidechainMsgs += 1;
    for (const block of msg.content || []) {
      if (!block) continue;
      if (block.type === 'tool_use') {
        if (block.name === 'Task') st.subagents += 1;
        if (SPAWN_TOOLS.has(block.name) && block.id) spawnOwners.set(block.id, file);
        const detail = toolDetail(block.name, block.input);
        st.lastTool = { name: block.name, detail, ts };
        if (!o.isSidechain || m.agent !== 'main') {
          pushEvent({ ts, sid: m.sid, project: m.project, agent: m.agent, kind: 'tool',
            text: block.name + (detail ? ' — ' + detail : '') });
        }
      } else if (block.type === 'text' && (block.text || '').trim()) {
        st.lastText = snip(block.text, 500);
        if (!o.isSidechain || m.agent !== 'main') {
          pushEvent({ ts, sid: m.sid, project: m.project, agent: m.agent, kind: 'text',
            text: snip(block.text) });
        }
      } else if (block.type === 'thinking' && (block.thinking || '').trim()) {
        st.lastThinking = snip(block.thinking, 600);
        st.lastThinkingTs = ts;
        if (!o.isSidechain || m.agent !== 'main') {
          pushEvent({ ts, sid: m.sid, project: m.project, agent: m.agent, kind: 'thinking',
            text: snip(block.thinking) });
        }
      }
    }
    if (ts) st.lastActivity = Math.max(st.lastActivity, ts);
    if (o.gitBranch) st.gitBranch = o.gitBranch;
  } else if (type === 'user') {
    if (!st.firstPrompt) {
      const txt = promptText(o);
      if (txt && txt.trim() && !txt.startsWith('<local-command-caveat>')) {
        st.firstPrompt = snip(txt);
      }
    }
    // surface tool errors into the log
    const c = o.message && o.message.content;
    if (Array.isArray(c)) {
      for (const b of c) {
        if (b && b.type === 'tool_result' && b.is_error) {
          const txt = typeof b.content === 'string' ? b.content
            : Array.isArray(b.content) ? (b.content.find((x) => x && x.type === 'text') || {}).text : '';
          if (txt && !o.isSidechain) {
            pushEvent({ ts, sid: m.sid, project: m.project, agent: m.agent, kind: 'error',
              text: snip(txt) });
          }
        }
      }
    }
    if (isHumanPrompt(o)) {
      st.turnStart = { ...st.totals };
      st.currentTaskPrompt = promptText(o);
      if (o.gitBranch) st.gitBranch = o.gitBranch;
      if (ts) st.lastActivity = Math.max(st.lastActivity, ts);
      pushEvent({ ts, sid: m.sid, project: m.project, agent: m.agent, kind: 'prompt',
        text: snip(promptText(o)) });
    }
  } else if (type === 'system') {
    if (o.subtype === 'local_command' && o.content) {
      const name = (String(o.content).match(/<command-name>([^<]+)<\/command-name>/) || [])[1];
      pushEvent({ ts, sid: m.sid, project: m.project, agent: m.agent, kind: 'command',
        text: snip(name || o.content, 160) });
    } else if (o.level === 'error' && o.content) {
      pushEvent({ ts, sid: m.sid, project: m.project, agent: m.agent, kind: 'error',
        text: snip(o.content) });
    }
  } else if (type === 'queue-operation') {
    if (o.content) {
      pushEvent({ ts, sid: m.sid, project: m.project, agent: m.agent, kind: 'queue',
        text: snip(o.operation + ': ' + o.content, 200) });
    }
  } else if (type === 'ai-title') {
    if (o.aiTitle) st.aiTitle = o.aiTitle;
  } else if (type === 'last-prompt') {
    if (o.lastPrompt) st.lastPrompt = o.lastPrompt;
  }
}

/** Incrementally parse newly appended bytes of a registered file. */
function scanFile(file, st, { tail = false } = {}) {
  let stat;
  try { stat = fs.statSync(file); } catch { return; }
  if (stat.size < st.offset) {
    // truncated/rotated — restart
    const meta = st.meta;
    st = freshState(meta);
    cache.set(file, st);
  }
  st.size = stat.size;

  if (st.offset === 0 && tail && stat.size > TAIL_BYTES) {
    st.offset = stat.size - TAIL_BYTES;
    st.partialStats = true;
    st.skipFirstLine = true;
  }

  if (stat.size > st.offset) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const len = stat.size - st.offset;
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, st.offset);
      st.offset += bytesRead;
      const chunk = st.partial + st.decoder.write(buf.subarray(0, bytesRead));
      const lines = chunk.split('\n');
      st.partial = lines.pop();
      for (let i = 0; i < lines.length; i++) {
        if (st.skipFirstLine) { st.skipFirstLine = false; continue; } // partial line at tail start
        const line = lines[i];
        if (line.trim()) processLine(line, st, file);
      }
    } catch {
      // keep what we have
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    }
  }
  return st;
}

/** Register (or fetch) state for a file, with metadata for event tagging. */
function stateFor(file, metaHint) {
  let st = cache.get(file);
  if (!st) {
    st = freshState(metaHint || inferMeta(file));
    cache.set(file, st);
  } else if (metaHint && metaHint.title && !st.meta.title) {
    st.meta.title = metaHint.title;
  }
  return st;
}

/** Infer {sid, project, agent} from a path under ~/.claude/projects. */
function inferMeta(file) {
  const rel = path.relative(PROJECTS_DIR, file);
  const parts = rel.split(path.sep);
  const project = shortProject(parts[0] || '');
  const base = path.basename(file, '.jsonl');
  if (parts.length === 2) {
    return { sid: base, project, agent: 'main' };
  }
  // <proj>/<sid>/subagents/(workflows/<run>/)?agent-x.jsonl
  const sid = parts[1];
  return { sid, project, agent: base.replace(/^agent-/, '') };
}

/** "-Users-jane-dev-myproject" -> "dev/myproject" (best-effort). */
function shortProject(dirName) {
  const segs = dirName.split('-').filter(Boolean);
  return segs.slice(-2).join('/') || dirName;
}

// ---------------------------------------------------------------- public API

/**
 * Parse a transcript (incrementally) and return its stats snapshot.
 * Same contract the old transcripts.js had, plus context/reasoning extras.
 */
export function readTranscript(file, metaHint) {
  if (!file) return null;
  let stat;
  try { stat = fs.statSync(file); } catch { return null; }
  const st = stateFor(file, metaHint);
  scanFile(file, st);

  const t = st.totals;
  const tsS = st.turnStart;
  const grand = t.input + t.output + t.cacheCreate + t.cacheRead;
  const billable = t.input + t.output + t.cacheCreate;
  const task = {
    input: t.input - tsS.input,
    output: t.output - tsS.output,
    cacheCreate: t.cacheCreate - tsS.cacheCreate,
    cacheRead: t.cacheRead - tsS.cacheRead,
    requests: t.requests - tsS.requests,
  };
  task.grand = task.input + task.output + task.cacheCreate + task.cacheRead;
  task.billable = task.input + task.output + task.cacheCreate;

  const u = st.lastUsage;
  return {
    tokens: { total: { ...t, grand, billable }, task },
    models: [...st.models],
    lastModel: st.lastModel,
    subagents: st.subagents,
    sidechainMsgs: st.sidechainMsgs,
    title: st.aiTitle,
    lastPrompt: st.currentTaskPrompt || st.lastPrompt,
    firstPrompt: st.firstPrompt,
    gitBranch: st.gitBranch,
    lastActivity: st.lastActivity,
    sizeBytes: stat.size,
    partialStats: st.partialStats,
    // context window occupancy = full prompt size of the latest request
    context: u ? { tokens: u.input + u.cacheRead + u.cacheCreate, at: u.ts } : null,
    lastThinking: st.lastThinking,
    lastThinkingTs: st.lastThinkingTs,
    lastText: st.lastText,
    lastTool: st.lastTool,
  };
}

/** Which transcript issued the tool_use that spawned this sub-agent? */
export function spawnOwner(toolUseId) {
  return toolUseId ? spawnOwners.get(toolUseId) || null : null;
}

// ------------------------------------------------------------ event ingestion

const ingest = {
  state: 'idle',       // idle | scanning | ready
  files: 0,
  bytes: 0,
  startedAt: 0,
  finishedAt: 0,
  windowHours: WINDOW_H,
  lastSweep: 0,
};

function discoverRecent() {
  const cutoff = Date.now() - WINDOW_H * 3600 * 1000;
  const liveSids = new Set();
  for (const f of listDir(SESSIONS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const meta = readJSON(path.join(SESSIONS_DIR, f));
    if (meta && meta.sessionId) liveSids.add(meta.sessionId);
  }
  const found = []; // { file, tail }
  for (const proj of listDir(PROJECTS_DIR)) {
    const projDir = path.join(PROJECTS_DIR, proj);
    let ents;
    try { ents = fs.readdirSync(projDir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        const file = path.join(projDir, e.name);
        const sid = e.name.slice(0, -6);
        let mt = 0;
        try { mt = fs.statSync(file).mtimeMs; } catch { continue; }
        if (mt < cutoff && !liveSids.has(sid)) continue;
        found.push({ file, tail: !liveSids.has(sid) });
        // sub-agent transcripts for this session
        const subDir = path.join(projDir, sid, 'subagents');
        const stack = [subDir];
        while (stack.length) {
          const d = stack.pop();
          let subs;
          try { subs = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
          for (const s of subs) {
            const full = path.join(d, s.name);
            if (s.isDirectory()) stack.push(full);
            else if (s.isFile() && /^agent-.*\.jsonl$/.test(s.name)) {
              let smt = 0;
              try { smt = fs.statSync(full).mtimeMs; } catch { continue; }
              if (smt < cutoff && !liveSids.has(sid)) continue;
              found.push({ file: full, tail: !liveSids.has(sid) });
            }
          }
        }
      }
    }
  }
  return found;
}

/** Full sweep of recent transcripts. Chunked so the event loop stays live. */
async function sweep() {
  if (ingest.state === 'scanning') return;
  ingest.state = 'scanning';
  ingest.startedAt = Date.now();
  const found = discoverRecent();
  ingest.files = found.length;
  let bytes = 0;
  let n = 0;
  for (const { file, tail } of found) {
    const st = stateFor(file);
    const before = st.offset;
    scanFile(file, st, { tail });
    bytes += st.offset - before;
    if (++n % 20 === 0) await new Promise((r) => setImmediate(r));
  }
  // Files are scanned in discovery order, so cross-file interleaving needs a
  // re-sort to keep the global log strictly time-ordered.
  events.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  events.forEach((ev, i) => { ev.seq = i + 1; });
  seq = events.length;
  ingest.bytes += bytes;
  ingest.finishedAt = Date.now();
  ingest.lastSweep = Date.now();
  ingest.state = 'ready';
}

let sweepTimer = null;
/** Ensure ingestion has started; re-sweep at most every `intervalMs`. */
export function ensureIngest(intervalMs = 5000) {
  if (ingest.state === 'idle') { sweep(); return; }
  if (ingest.state === 'ready' && Date.now() - ingest.lastSweep > intervalMs && !sweepTimer) {
    sweepTimer = setTimeout(() => { sweepTimer = null; sweep(); }, 10);
  }
}

export function ingestStatus() {
  return { ...ingest, events: events.length, cap: EVENT_CAP };
}

// --------------------------------------------------------------- event query

/**
 * Query the global event log, newest first.
 * opts: { q, kinds:[..], sid, agent, project, since, until, before(seq), limit }
 */
export function queryEvents(opts = {}) {
  const q = (opts.q || '').toLowerCase();
  const kinds = opts.kinds && opts.kinds.length ? new Set(opts.kinds) : null;
  const limit = Math.min(Number(opts.limit) || 200, 1000);
  const out = [];
  let matched = 0;
  const kindCounts = {};
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (opts.before && ev.seq >= opts.before) continue;
    if (opts.sid && ev.sid !== opts.sid) continue;
    if (opts.agent && ev.agent !== opts.agent) continue;
    if (opts.project && ev.project !== opts.project) continue;
    if (opts.since && ev.ts && ev.ts < opts.since) continue;
    if (opts.until && ev.ts && ev.ts > opts.until) continue;
    if (kinds && !kinds.has(ev.kind)) continue;
    if (q && !(ev.text || '').toLowerCase().includes(q) &&
        !(ev.project || '').toLowerCase().includes(q) &&
        !(ev.sid || '').toLowerCase().includes(q)) continue;
    matched++;
    kindCounts[ev.kind] = (kindCounts[ev.kind] || 0) + 1;
    if (out.length < limit) out.push(ev);
  }
  return { events: out, matched, kindCounts, oldestSeq: events.length ? events[0].seq : 0 };
}

/** Distinct sessions present in the event store (for the log filter UI). */
export function eventSessions() {
  const map = new Map();
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!map.has(ev.sid)) map.set(ev.sid, { sid: ev.sid, project: ev.project, lastTs: ev.ts, count: 0 });
    const s = map.get(ev.sid);
    s.count++;
    if (ev.ts > s.lastTs) s.lastTs = ev.ts;
  }
  return [...map.values()].sort((a, b) => b.lastTs - a.lastTs);
}

// -------------------------------------------------------- transcript viewing

const VIEW_TAIL = 8 * 1024 * 1024;

/**
 * Parse a transcript file into display entries for the deep-dive viewer.
 * Reads at most the last VIEW_TAIL bytes (huge files get a truncated head).
 * Returns { entries, truncated, sizeBytes } — entries oldest-first.
 */
export function viewTranscript(file, { maxEntries = 5000 } = {}) {
  let stat;
  try { stat = fs.statSync(file); } catch { return null; }
  let start = 0;
  let truncated = false;
  if (stat.size > VIEW_TAIL) { start = stat.size - VIEW_TAIL; truncated = true; }

  let content = '';
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    content = buf.subarray(0, n).toString('utf8');
  } catch { return null; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }

  const lines = content.split('\n');
  if (truncated) lines.shift();
  const entries = [];
  let idx = 0;
  let lastTs = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const ts = o.timestamp ? (Date.parse(o.timestamp) || lastTs) : lastTs;
    lastTs = ts || lastTs;

    if (o.type === 'user') {
      const c = o.message && o.message.content;
      if (typeof c === 'string') {
        if (o.isMeta || c.startsWith('<local-command-caveat>')) continue;
        entries.push({ idx: idx++, ts, role: 'user', kind: 'prompt', text: c.slice(0, 6000) });
      } else if (Array.isArray(c)) {
        for (const b of c) {
          if (!b) continue;
          if (b.type === 'text' && (b.text || '').trim()) {
            entries.push({ idx: idx++, ts, role: 'user', kind: 'prompt', text: b.text.slice(0, 6000) });
          } else if (b.type === 'tool_result') {
            const txt = typeof b.content === 'string' ? b.content
              : Array.isArray(b.content) ? b.content.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '';
            entries.push({ idx: idx++, ts, role: 'tool', kind: b.is_error ? 'error' : 'result',
              text: (txt || '(no output)').slice(0, 2500) });
          }
        }
      }
    } else if (o.type === 'assistant') {
      const msg = o.message || {};
      for (const b of msg.content || []) {
        if (!b) continue;
        if (b.type === 'thinking' && (b.thinking || '').trim()) {
          entries.push({ idx: idx++, ts, role: 'assistant', kind: 'thinking', text: b.thinking.slice(0, 6000) });
        } else if (b.type === 'text' && (b.text || '').trim()) {
          entries.push({ idx: idx++, ts, role: 'assistant', kind: 'text', text: b.text.slice(0, 6000) });
        } else if (b.type === 'tool_use') {
          entries.push({ idx: idx++, ts, role: 'assistant', kind: 'tool',
            tool: b.name, text: toolDetail(b.name, b.input),
            input: JSON.stringify(b.input || {}).slice(0, 2500),
            spawn: SPAWN_TOOLS.has(b.name) ? b.id : undefined });
        }
      }
      if (msg.usage) {
        const u = msg.usage;
        const last = entries[entries.length - 1];
        if (last) last.ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      }
    } else if (o.type === 'system' && o.subtype === 'local_command' && o.content) {
      const name = (String(o.content).match(/<command-name>([^<]+)<\/command-name>/) || [])[1];
      entries.push({ idx: idx++, ts, role: 'system', kind: 'command', text: name || snip(o.content, 200) });
    } else if (o.type === 'queue-operation' && o.content) {
      entries.push({ idx: idx++, ts, role: 'system', kind: 'queue', text: o.operation + ': ' + snip(o.content, 300) });
    }
    if (entries.length > maxEntries) entries.splice(0, entries.length - maxEntries);
  }
  return { entries, truncated, sizeBytes: stat.size };
}
