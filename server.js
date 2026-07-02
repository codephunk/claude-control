#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectAgents, agentDetail } from './lib/collect.js';
import {
  collectCloud, routineDetail, saveRoutine, toggleRoutine, runRoutine, deleteRoutine,
} from './lib/cloud.js';
import { diveCloudSession } from './lib/control.js';
import { collectUsage } from './lib/usage.js';
import { collectHistory } from './lib/history.js';
import { collectMemory, readMemoryFile } from './lib/memory.js';
import { actions } from './lib/control.js';
import {
  ensureIngest, ingestStatus, queryEvents, eventSessions, viewTranscript,
} from './lib/scanner.js';
import { PROJECTS_DIR, findTranscript } from './lib/util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 4317;
const HOST = process.env.HOST || '127.0.0.1';
// The dashboard's own launching session (so the UI can flag "this is you").
const SELF_SESSION = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || null;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function sendJSON(res, code, obj) {
  send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) { reject(new Error('Body too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  rel = rel.split('?')[0];
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found');
    send(res, 200, data, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  });
}

/** Resolve a ?file= transcript key to a real path, confined to ~/.claude/projects. */
function resolveTranscriptKey(key) {
  if (!key) return null;
  const full = path.resolve(PROJECTS_DIR, String(key));
  if (!full.startsWith(PROJECTS_DIR + path.sep)) return null;
  if (!full.endsWith('.jsonl')) return null;
  return full;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname } = url;
  const p = (name) => url.searchParams.get(name);

  try {
    // ---- fleet + usage in one poll ----
    if (req.method === 'GET' && pathname === '/api/overview') {
      ensureIngest();
      const [fleet, usage] = await Promise.all([
        collectAgents(SELF_SESSION),
        collectUsage(),
      ]);
      return sendJSON(res, 200, { ...fleet, usage, ingest: ingestStatus() });
    }

    if (req.method === 'GET' && pathname === '/api/agents') {
      const data = await collectAgents(SELF_SESSION);
      return sendJSON(res, 200, data);
    }

    if (req.method === 'GET' && pathname === '/api/usage') {
      return sendJSON(res, 200, await collectUsage());
    }

    if (req.method === 'GET' && pathname === '/api/cloud') {
      return sendJSON(res, 200, await collectCloud());
    }

    // ---- cloud session dive (Terminal + `claude --teleport`) ----
    const dive = pathname.match(/^\/api\/cloud\/dive\/([\w-]+)$/);
    if (req.method === 'POST' && dive) {
      const result = await diveCloudSession(dive[1]);
      return sendJSON(res, result.ok ? 200 : 400, result);
    }

    // ---- routine management ----
    if (req.method === 'POST' && pathname === '/api/routines') {
      try { return sendJSON(res, 200, await saveRoutine(null, await readBody(req))); }
      catch (e) { return sendJSON(res, e.status || 400, { ok: false, error: e.message }); }
    }
    const rt = pathname.match(/^\/api\/routine\/([\w-]+)(?:\/(run|toggle))?$/);
    if (rt) {
      const [, id, sub] = rt;
      try {
        if (req.method === 'GET' && !sub) return sendJSON(res, 200, await routineDetail(id));
        if (req.method === 'POST' && !sub) return sendJSON(res, 200, await saveRoutine(id, await readBody(req)));
        if (req.method === 'POST' && sub === 'toggle') {
          const b = await readBody(req);
          return sendJSON(res, 200, await toggleRoutine(id, !!b.enabled));
        }
        if (req.method === 'POST' && sub === 'run') return sendJSON(res, 200, await runRoutine(id));
        if (req.method === 'DELETE' && !sub) return sendJSON(res, 200, await deleteRoutine(id));
      } catch (e) {
        return sendJSON(res, e.status || 400, { ok: false, error: e.message });
      }
    }

    if (req.method === 'GET' && pathname === '/api/history') {
      const limit = Math.min(Number(p('limit')) || 200, 1000);
      return sendJSON(res, 200, collectHistory({ limit }));
    }

    // ---- global searchable event log ----
    if (req.method === 'GET' && pathname === '/api/events') {
      ensureIngest();
      const data = queryEvents({
        q: p('q') || '',
        kinds: p('kinds') ? p('kinds').split(',').filter(Boolean) : null,
        sid: p('sid') || null,
        agent: p('agent') || null,
        project: p('project') || null,
        since: p('since') ? Number(p('since')) : null,
        until: p('until') ? Number(p('until')) : null,
        before: p('before') ? Number(p('before')) : null,
        limit: p('limit') ? Number(p('limit')) : 200,
      });
      return sendJSON(res, 200, { ...data, ingest: ingestStatus(), ts: Date.now() });
    }

    if (req.method === 'GET' && pathname === '/api/events/sessions') {
      ensureIngest();
      return sendJSON(res, 200, { sessions: eventSessions().slice(0, 100) });
    }

    // ---- deep transcript viewer (main sessions and any sub-agent) ----
    if (req.method === 'GET' && pathname === '/api/transcript') {
      let file = null;
      if (p('session')) file = findTranscript(p('session'));
      else if (p('file')) file = resolveTranscriptKey(p('file'));
      if (!file) return sendJSON(res, 404, { error: 'No such transcript' });
      const view = viewTranscript(file);
      if (!view) return sendJSON(res, 404, { error: 'Transcript unreadable' });
      const limit = Math.min(Number(p('limit')) || 400, 2000);
      const before = p('before') ? Number(p('before')) : null;
      let entries = view.entries;
      if (before != null) entries = entries.filter((e) => e.idx < before);
      const slice = entries.slice(-limit);
      return sendJSON(res, 200, {
        entries: slice,
        totalParsed: view.entries.length,
        hasMore: slice.length < entries.length || view.truncated,
        truncated: view.truncated,
        sizeBytes: view.sizeBytes,
        ts: Date.now(),
      });
    }

    // ---- memory & context for an agent ----
    if (req.method === 'GET' && pathname === '/api/memory') {
      let cwd = p('cwd');
      let sessionId = p('sid');
      if (p('pid')) {
        const { agents } = await collectAgents(SELF_SESSION);
        const a = agents.find((x) => x.pid === Number(p('pid')));
        if (!a) return sendJSON(res, 404, { error: 'No such live agent' });
        cwd = a.cwd;
        sessionId = a.sessionId;
      }
      if (p('file')) {
        const r = readMemoryFile({ cwd, file: p('file') });
        return r ? sendJSON(res, 200, r) : sendJSON(res, 404, { error: 'No such memory file' });
      }
      return sendJSON(res, 200, collectMemory({ cwd, sessionId }));
    }

    const dm = pathname.match(/^\/api\/agent\/(\d+)$/);
    if (req.method === 'GET' && dm) {
      const data = await agentDetail(dm[1], SELF_SESSION);
      return data ? sendJSON(res, 200, data) : sendJSON(res, 404, { error: 'No such live agent' });
    }

    // POST /api/action/:name/:pid   (name in stop|kill|pause|resume|terminal)
    const m = pathname.match(/^\/api\/action\/(\w+)\/(\d+)$/);
    if (req.method === 'POST' && m) {
      const [, name, pid] = m;
      const fn = actions[name];
      if (!fn) return sendJSON(res, 400, { ok: false, error: `Unknown action: ${name}` });
      const result = await fn(pid);
      return sendJSON(res, result.ok ? 200 : 400, result);
    }

    if (pathname.startsWith('/api/')) return sendJSON(res, 404, { ok: false, error: 'Not found' });

    return serveStatic(res, pathname);
  } catch (e) {
    return sendJSON(res, 500, { ok: false, error: String((e && e.message) || e) });
  }
});

server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}`;
  console.log(`\n  ▮▯▮ CLAUDE CONTROL  →  ${url}`);
  console.log(`      watching ~/.claude · self-session ${SELF_SESSION || '(unknown)'}\n`);
  // start indexing recent transcripts for the global log right away
  ensureIngest();
});
