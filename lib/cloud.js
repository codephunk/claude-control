import crypto from 'node:crypto';
import { readToken as readSharedToken, invalidateToken } from './auth.js';

/**
 * Cloud routines + cloud agent sessions, read from the Claude Code cloud API.
 *
 * Endpoints (discovered from the CLI — its RemoteTrigger tool uses exactly these):
 *   GET  {BASE}/v1/code/triggers               — list routines
 *   GET  {BASE}/v1/code/triggers/{id}          — one routine, raw
 *   POST {BASE}/v1/code/triggers               — create
 *   POST {BASE}/v1/code/triggers/{id}          — partial update
 *   POST {BASE}/v1/code/triggers/{id}/run      — fire now
 *   GET  {BASE}/v1/code/sessions               — cloud agent sessions
 *
 * Auth is the user's own OAuth token, read at runtime from the macOS keychain
 * item "Claude Code-credentials" (or ~/.claude/.credentials.json elsewhere).
 * The token is used only to call api.anthropic.com on the user's behalf and is
 * never logged or returned to the client. Reading the keychain runs as the
 * user's own process, so macOS will prompt to allow access the first time.
 */

const BASE = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
const ANTHROPIC_VERSION = process.env.CLAUDE_CONTROL_ANTHROPIC_VERSION || '2023-06-01';

// Cache cloud responses briefly so the UI can poll fast without hammering the API.
let respCache = { data: null, at: 0 };
const RESP_TTL = 15 * 1000;

const readToken = readSharedToken;

async function apiGet(p, token, beta = 'oauth-2025-04-20') {
  const res = await fetch(BASE + p, {
    headers: {
      authorization: `Bearer ${token}`,
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-beta': beta,
      accept: 'application/json',
      'user-agent': 'claude-control-dashboard',
    },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { ok: res.ok, status: res.status, body };
}

// Beta flag that unlocks the routines (triggers) endpoint.
const TRIGGERS_BETA = 'ccr-triggers-2026-01-30';

async function apiSend(method, p, token, body, beta = TRIGGERS_BETA) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-beta': beta,
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'claude-control-dashboard',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  return { ok: res.ok, status: res.status, body: parsed, text };
}

/** Pull an array out of whatever envelope the API returns. */
function asArray(body, ...keys) {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== 'object') return [];
  for (const k of keys) if (Array.isArray(body[k])) return body[k];
  if (Array.isArray(body.data)) return body.data;
  return [];
}

function pick(o, ...keys) {
  for (const k of keys) if (o && o[k] != null && o[k] !== '') return o[k];
  return null;
}

/** Pull the routine's task prompt out of job_config.ccr.events[].data.message.content */
function routinePrompt(t) {
  try {
    const ev = t.job_config && t.job_config.ccr && t.job_config.ccr.events;
    if (Array.isArray(ev)) {
      for (const e of ev) {
        const c = e && e.data && e.data.message && e.data.message.content;
        if (typeof c === 'string' && c.trim()) return c.trim();
      }
    }
  } catch {}
  return null;
}

/** 'https://github.com/owner/repo(.git)' | 'owner/repo' → 'owner/repo' */
function repoSlug(url) {
  if (!url) return null;
  return String(url).replace(/^https?:\/\/(www\.)?github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
}

function sessionContext(t) {
  return (t.job_config && t.job_config.ccr && t.job_config.ccr.session_context) || {};
}

function normRoutine(t) {
  const enabled = pick(t, 'enabled') ?? (pick(t, 'status') !== 'disabled');
  const ended = pick(t, 'ended_reason');
  const sc = sessionContext(t);
  return {
    id: pick(t, 'id', 'trigger_id'),
    name: pick(t, 'name', 'title', 'description') || 'Routine',
    schedule: pick(t, 'cron_expression', 'cron', 'schedule', 'run_once_at'),
    scheduleType: pick(t, 'run_once_at') && !pick(t, 'cron_expression') ? 'once' : 'cron',
    enabled: !!enabled,
    status: ended || (enabled ? 'active' : 'disabled'),
    nextRun: pick(t, 'next_run_at', 'next_run', 'next_fire_at'),
    lastRun: pick(t, 'last_fired_at', 'last_run_at', 'updated_at'),
    prompt: routinePrompt(t),
    createdVia: pick(t, 'created_via'),
    persistSession: pick(t, 'persist_session'),
    environmentId: (t.job_config && t.job_config.ccr && t.job_config.ccr.environment_id) || null,
    model: sc.model || null,
    repos: Array.isArray(sc.sources)
      ? sc.sources.map((s) => repoSlug(s.git_repository && s.git_repository.url)).filter(Boolean) : [],
  };
}

function normSession(s) {
  const summary = (s.external_metadata && s.external_metadata.post_turn_summary) || {};
  const status = pick(s, 'status', 'state') || 'unknown';
  const repo = s.config && Array.isArray(s.config.sources) && s.config.sources[0]
    ? (s.config.sources[0].url || '').replace(/^https?:\/\/(www\.)?github\.com\//, '') : null;
  return {
    id: pick(s, 'id', 'session_id'),
    name: pick(s, 'title', 'name', 'task', 'prompt') || 'Cloud session',
    status,                                   // active | archived
    active: status === 'active',
    bucket: pick(s, 'status_bucket'),         // e.g. working | review_ready
    tags: Array.isArray(s.tags) ? s.tags : [],
    model: (s.config && s.config.model) || null,
    connection: pick(s, 'connection_status'),
    worker: pick(s, 'worker_status'),
    messages: pick(s, 'user_message_count'),
    env: pick(s, 'environment_kind'),
    repo,
    branch: s.config && s.config.sources && s.config.sources[0] ? s.config.sources[0].revision : null,
    doing: pick(summary, 'status_detail') || null,
    statusCategory: pick(summary, 'status_category') || null,
    needsAction: pick(summary, 'needs_action') || null,
    createdAt: pick(s, 'created_at', 'started_at', 'createdAt'),
    lastEventAt: pick(s, 'last_event_at', 'updated_at'),
    environmentId: pick(s, 'environment_id'),
  };
}

/** Collect cloud routines + sessions. Always resolves (never throws) so the
 *  dashboard degrades gracefully when offline or unauthenticated. */
export async function collectCloud() {
  if (respCache.data && Date.now() - respCache.at < RESP_TTL) return respCache.data;

  let token;
  try { token = await readToken(); } catch { token = null; }
  if (!token) {
    return { available: false, reason: 'no-credentials',
      hint: 'No Claude OAuth token found (keychain "Claude Code-credentials"). Sign in with `claude` first.',
      routines: [], sessions: [] };
  }

  let triggers, sessions;
  try {
    [triggers, sessions] = await Promise.all([
      apiGet('/v1/code/triggers', token, TRIGGERS_BETA),
      apiGet('/v1/code/sessions', token),
    ]);
  } catch (e) {
    return { available: false, reason: 'request-failed', hint: String(e && e.message || e), routines: [], sessions: [] };
  }

  // 401/403 → token expired or lacking scope. The running CLI/daemon refreshes
  // the keychain token; surface a clear state rather than failing silently.
  const authProblem = [triggers, sessions].find((r) => r && (r.status === 401 || r.status === 403));
  if (authProblem) {
    invalidateToken();
    return { available: false, reason: 'auth', hint: `Cloud API returned ${authProblem.status}. Token may be expired — open Claude to refresh it.`, routines: [], sessions: [] };
  }

  const routines = asArray(triggers.body, 'triggers', 'routines').map(normRoutine)
    // enabled/active first, then by next run
    .sort((a, b) => (a.enabled ? 0 : 1) - (b.enabled ? 0 : 1));
  const cloudSessions = asArray(sessions.body, 'sessions').map(normSession)
    // active sessions first, then archived/inactive; newest activity first within each
    .sort((a, b) => (a.active ? 0 : 1) - (b.active ? 0 : 1) ||
      String(b.lastEventAt || '').localeCompare(String(a.lastEventAt || '')));

  const result = {
    available: true,
    base: BASE,
    routines,
    sessions: cloudSessions,
    counts: {
      routines: routines.length,
      sessionsActive: cloudSessions.filter((s) => s.active).length,
      sessionsTotal: cloudSessions.length,
    },
    status: { triggers: triggers.status, sessions: sessions.status },
    // surface envelope keys (not values) when nothing normalized — eases debugging shapes
    debug: {
      triggerKeys: triggers.body && typeof triggers.body === 'object' && !Array.isArray(triggers.body) ? Object.keys(triggers.body) : undefined,
      sessionKeys: sessions.body && typeof sessions.body === 'object' && !Array.isArray(sessions.body) ? Object.keys(sessions.body) : undefined,
    },
  };
  respCache = { data: result, at: Date.now() };
  return result;
}

/* ======================================================================== */
/* Routine management — create / edit / enable / run now                    */
/* ======================================================================== */

function invalidateCloudCache() { respCache = { data: null, at: 0 }; }

async function requireToken() {
  let token = null;
  try { token = await readToken(); } catch {}
  if (!token) throw Object.assign(new Error('Not signed in — no Claude OAuth token in the keychain.'), { status: 401 });
  return token;
}

function apiError(r, what) {
  const detail = r.body && r.body.error && (r.body.error.message || r.body.error.type);
  return Object.assign(new Error(`${what} failed (HTTP ${r.status})${detail ? ': ' + detail : ''}`), { status: r.status });
}

/** Single-trigger responses come wrapped (e.g. {data:{...}}) — unwrap them. */
function unwrapTrigger(body) {
  if (!body || typeof body !== 'object') return body || {};
  if (body.id || body.job_config) return body;
  for (const k of ['data', 'trigger', 'routine']) {
    const v = body[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && (v.id || v.job_config)) return v;
  }
  return body;
}

/** 'owner/repo' or a github URL → canonical https URL for sources[]. */
function repoUrl(input) {
  const s = String(input || '').trim().replace(/\.git$/, '').replace(/\/+$/, '');
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return 'https://github.com/' + s;
  return null;
}

const DEFAULT_ALLOWED_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch'];

/**
 * Fold the dashboard's flat editor fields into an API trigger body.
 * For updates the existing raw trigger is used as the base so a partial edit
 * (say, just the prompt) never clobbers the rest of job_config — the API
 * treats top-level fields as replace-whole.
 */
function buildTriggerBody(fields, raw = null) {
  const f = fields || {};
  const body = {};
  if (f.name != null) body.name = String(f.name);
  if (f.enabled != null) body.enabled = !!f.enabled;

  // run_once_at is a protobuf Timestamp — the API rejects '' — so only send
  // whichever schedule field is in use, and clear the other only when the
  // existing routine actually has it set.
  if (f.scheduleType === 'once' && f.runOnceAt) {
    body.run_once_at = new Date(f.runOnceAt).toISOString();
    if (raw && raw.cron_expression) body.cron_expression = '';
  } else if (f.cron != null && String(f.cron).trim()) {
    body.cron_expression = String(f.cron).trim();
    if (raw && raw.run_once_at) body.run_once_at = null;
  }

  const touchesJob = ['prompt', 'environmentId', 'model', 'repos', 'allowedTools', 'autofixOnPrCreate']
    .some((k) => f[k] != null);
  if (touchesJob || !raw) {
    const jc = JSON.parse(JSON.stringify((raw && raw.job_config) || { ccr: {} }));
    const ccr = jc.ccr = jc.ccr || {};
    if (f.environmentId != null) ccr.environment_id = String(f.environmentId).trim();
    if (f.prompt != null || !Array.isArray(ccr.events) || !ccr.events.length) {
      const prev = Array.isArray(ccr.events) && ccr.events[0] && ccr.events[0].data ? ccr.events[0].data : {};
      ccr.events = [{
        data: {
          type: 'user',
          uuid: prev.uuid || crypto.randomUUID(),
          session_id: prev.session_id || '',
          parent_tool_use_id: null,
          message: { role: 'user', content: String(f.prompt != null ? f.prompt : ((prev.message && prev.message.content) || '')) },
        },
      }];
    }
    const sc = ccr.session_context = ccr.session_context || {};
    if (f.model != null) sc.model = String(f.model).trim();
    if (!sc.model) sc.model = 'claude-sonnet-5';
    if (f.allowedTools != null) sc.allowed_tools = f.allowedTools;
    if (!Array.isArray(sc.allowed_tools) || !sc.allowed_tools.length) sc.allowed_tools = DEFAULT_ALLOWED_TOOLS;
    if (f.autofixOnPrCreate != null) sc.autofix_on_pr_create = !!f.autofixOnPrCreate;
    if (sc.autofix_on_pr_create == null) sc.autofix_on_pr_create = false;
    if (f.repos != null) {
      const urls = (Array.isArray(f.repos) ? f.repos : String(f.repos).split(/[\n,]/))
        .map(repoUrl).filter(Boolean);
      sc.sources = urls.map((url) => ({ git_repository: { url } }));
      // keep an existing outcome (its working branch) for any repo that stays
      const prevOutcomes = new Map((sc.outcomes || [])
        .map((o) => [o.git_repository && o.git_repository.git_info && o.git_repository.git_info.repo, o]));
      sc.outcomes = urls.map((url) => prevOutcomes.get(repoSlug(url))
        || { git_repository: { git_info: { repo: repoSlug(url), branches: [] } } });
    }
    if (!Array.isArray(sc.sources)) { sc.sources = []; sc.outcomes = sc.outcomes || []; }
    body.job_config = jc;
  }

  if (f.persistSession != null) body.persist_session = !!f.persistSession;
  if (f.notifications != null) {
    body.notifications = { channel: {
      email: !!f.notifications.email, push: !!f.notifications.push, slack: !!f.notifications.slack,
    } };
  }
  return body;
}

/** Editable detail view of one routine (normalized + the raw object). */
export async function routineDetail(id) {
  const token = await requireToken();
  const r = await apiGet(`/v1/code/triggers/${encodeURIComponent(id)}`, token, TRIGGERS_BETA);
  if (!r.ok) throw apiError(r, 'Fetching routine');
  const raw = unwrapTrigger(r.body);
  const sc = sessionContext(raw);
  const cloud = await collectCloud().catch(() => null);
  const envIds = new Set();
  if (cloud && cloud.available) {
    for (const rt of cloud.routines) if (rt.environmentId) envIds.add(rt.environmentId);
    for (const s of cloud.sessions) if (s.environmentId) envIds.add(s.environmentId);
  }
  return {
    routine: {
      ...normRoutine(raw),
      runOnceAt: raw.run_once_at || null,
      allowedTools: Array.isArray(sc.allowed_tools) ? sc.allowed_tools : [],
      autofixOnPrCreate: !!sc.autofix_on_pr_create,
      notifications: (raw.notifications && raw.notifications.channel) || {},
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
      manageUrl: `https://claude.ai/code/routines/${raw.id}`,
    },
    environmentIds: [...envIds],
    raw,
  };
}

/** Create (id == null) or partially update a routine. Returns the raw result. */
export async function saveRoutine(id, fields) {
  const token = await requireToken();
  let raw = null;
  if (id) {
    const r = await apiGet(`/v1/code/triggers/${encodeURIComponent(id)}`, token, TRIGGERS_BETA);
    if (!r.ok) throw apiError(r, 'Fetching routine');
    raw = unwrapTrigger(r.body);
  }
  const body = buildTriggerBody(fields, raw);
  if (!id) {
    if (!body.name) throw new Error('A routine needs a name.');
    if (!body.cron_expression && !body.run_once_at) throw new Error('Set a cron schedule or a run-once time.');
    const prompt = body.job_config?.ccr?.events?.[0]?.data?.message?.content;
    if (!prompt || !prompt.trim()) throw new Error('A routine needs a prompt.');
    if (!body.job_config?.ccr?.environment_id) throw new Error('A routine needs an environment id.');
    if (body.enabled == null) body.enabled = true;
    if (body.persist_session == null) body.persist_session = false;
    if (body.notifications == null) body.notifications = { channel: { email: false, push: true, slack: false } };
  }
  const path = id ? `/v1/code/triggers/${encodeURIComponent(id)}` : '/v1/code/triggers';
  const r = await apiSend('POST', path, token, body);
  if (!r.ok) throw apiError(r, id ? 'Updating routine' : 'Creating routine');
  invalidateCloudCache();
  const rawOut = unwrapTrigger(r.body);
  return { ok: true, routine: normRoutine(rawOut), raw: rawOut };
}

/** Flip just the enabled flag. */
export async function toggleRoutine(id, enabled) {
  const token = await requireToken();
  const r = await apiSend('POST', `/v1/code/triggers/${encodeURIComponent(id)}`, token, { enabled: !!enabled });
  if (!r.ok) throw apiError(r, enabled ? 'Enabling routine' : 'Disabling routine');
  invalidateCloudCache();
  return { ok: true, routine: normRoutine(unwrapTrigger(r.body)) };
}

/** Fire the routine right now (spawns a cloud session; counts against usage). */
export async function runRoutine(id) {
  const token = await requireToken();
  const r = await apiSend('POST', `/v1/code/triggers/${encodeURIComponent(id)}/run`, token, {});
  if (!r.ok) throw apiError(r, 'Running routine');
  invalidateCloudCache();
  return { ok: true, result: r.body };
}

/** Delete a routine (DELETE is accepted by the API even though the CLI never sends it). */
export async function deleteRoutine(id) {
  const token = await requireToken();
  const r = await apiSend('DELETE', `/v1/code/triggers/${encodeURIComponent(id)}`, token, undefined);
  if (!r.ok) throw apiError(r, 'Deleting routine');
  invalidateCloudCache();
  return { ok: true };
}
