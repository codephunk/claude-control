'use strict';

/* =========================================================================
   CLAUDE CONTROL — front panel logic
   Hash-routed views: #/console  #/agent/<pid>[/sub/<key>][/tab/<tab>]
                      #/log  #/history  #/cloud
   ========================================================================= */

const POLL_MS = 2500;
const view = document.getElementById('view');
const toastEl = document.getElementById('toast');

/* ------------------------------ helpers ------------------------------ */
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
function fmtTokens(n) {
  n = n || 0;
  if (n < 1000) return String(n);
  if (n < 1e6) return (n / 1e3).toFixed(n < 1e4 ? 1 : 0) + 'k';
  if (n < 1e9) return (n / 1e6).toFixed(2) + 'M';
  return (n / 1e9).toFixed(2) + 'B';
}
function fmtUSD(n) {
  n = n || 0;
  if (n >= 100) return '$' + n.toFixed(0);
  if (n >= 1) return '$' + n.toFixed(2);
  if (n >= 0.01) return '$' + n.toFixed(3);
  return n > 0 ? '$' + n.toFixed(4) : '$0';
}
function ago(ts) {
  if (!ts) return '—';
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return Math.floor(s) + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return Math.floor(s / 86400) + 'd';
}
function clock(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function dayClock(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function logTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.toDateString() === new Date().toDateString() ? clock(ts) : dayClock(ts);
}
function fmtDur(ms) {
  if (!ms && ms !== 0) return '—';
  const m = Math.floor(ms / 60000);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 48) return h + 'h ' + (m % 60) + 'm';
  return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
}
function resetIn(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso) - Date.now();
  if (isNaN(ms)) return '';
  if (ms <= 0) return 'resets now';
  return '↻ in ' + fmtDur(ms);
}
function toast(msg, kind) {
  toastEl.textContent = msg;
  toastEl.className = 'toast' + (kind ? ' is-' + kind : '');
  toastEl.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toastEl.hidden = true; }, 3200);
}
function zone(pct) { return pct >= 85 ? 'hot' : pct >= 60 ? 'warn' : 'ok'; }
function meterHTML(pct, { panel = false, zoneName = null } = {}) {
  const z = zoneName || zone(pct || 0);
  return `<div class="meter ${panel ? 'meter--panel' : ''} meter--${z}"><i style="--v:${Math.max(0, Math.min(100, pct || 0))}"></i></div>`;
}
async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { status: r.status });
  return r.json();
}
function shortSid(sid) { return sid ? sid.slice(0, 8) : '—'; }

/* ------------------------------ app state ------------------------------ */
const S = {
  overview: null,
  route: { mode: 'console' },
  timers: [],
  prevBillable: new Map(),   // pid -> billable (for the ▲ delta)
  logFilters: { q: '', kinds: new Set(['prompt', 'text', 'thinking', 'tool', 'command', 'queue', 'error']), sid: '', follow: true },
  histQuery: '',
  histOpen: new Set(),
  resultOpen: new Set(),
};
function addTimer(fn, ms) { S.timers.push(setInterval(fn, ms)); }
function clearTimers() { S.timers.forEach(clearInterval); S.timers = []; }

/* ---------------------------- master header ---------------------------- */
const pollLamp = document.getElementById('pollLamp');
const pollTxt = document.getElementById('pollTxt');
let failures = 0;

function renderLimits(usage) {
  const box = document.getElementById('limits');
  if (!usage || !usage.available) {
    box.innerHTML = `<div class="limits__empty">usage limits — ${esc(usage && usage.reason === 'no-credentials' ? 'sign in with claude first' : (usage && usage.reason) || 'unavailable')}</div>`;
    return;
  }
  const limits = usage.limits.length ? usage.limits : [];
  box.innerHTML = limits.map((l) => `
    <div class="limit" title="${esc(l.label)} — ${l.pct}% of plan limit used">
      <div class="limit__head">
        <span class="limit__label">${esc(l.label)}</span>
        <span class="limit__pct">${l.pct == null ? '—' : l.pct + '%'}</span>
      </div>
      ${meterHTML(l.pct)}
      <div class="limit__reset">${esc(resetIn(l.resetsAt))}</div>
    </div>`).join('');
}

function renderCounters(data) {
  const s = data.summary || {};
  const set = (k, v) => { const el = document.querySelector(`[data-c="${k}"]`); if (el) el.textContent = v; };
  const setL = (k, v) => { const el = document.querySelector(`[data-cl="${k}"]`); if (el) el.textContent = v; };
  set('agents', s.active ?? '–');
  set('subs', `${s.subagentsActive || 0}/${s.subagents || 0}`);
  setL('subs', 'subs live/total');
  set('procs', s.procs ?? '–');
  set('cost', fmtUSD(s.cost || 0));
  setL('cost', `est · ${fmtTokens(s.billableTokens || 0)} billed`);
}

async function pollOverview() {
  try {
    const data = await getJSON('/api/overview');
    S.overview = data;
    failures = 0;
    pollLamp.classList.remove('is-stale');
    pollTxt.textContent = 'live · ' + clock(data.ts);
    renderLimits(data.usage);
    renderCounters(data);
    if (S.route.mode === 'console') renderConsole();
    document.getElementById('baseplate').textContent =
      `reading ~/.claude · ${data.agents.length} live sessions · event index ${data.ingest ? data.ingest.events : 0} entries · nothing leaves this machine`;
  } catch (e) {
    failures++;
    pollLamp.classList.add('is-stale');
    pollTxt.textContent = 'offline (' + failures + ')';
    if (failures === 1) toast('Lost connection to server', 'err');
  }
}

/* ------------------------------- actions ------------------------------- */
let armed = null;
let armTimer = null;
function disarm() {
  if (armed != null) {
    const b = document.querySelector(`.key--stop[data-pid="${armed}"]`);
    if (b) { b.textContent = 'Stop'; b.classList.remove('key--armed'); }
  }
  armed = null;
  clearTimeout(armTimer);
}
async function doAction(pid, act) {
  try {
    const r = await fetch(`/api/action/${act}/${pid}`, { method: 'POST' });
    const j = await r.json();
    if (j.ok) {
      toast({ stop: 'Stopping', pause: 'Paused', resume: 'Resumed', terminal: 'Diving into session', kill: 'Killed' }[act] + (j.name ? ' · ' + j.name : ' · pid ' + pid), 'ok');
      pollOverview();
    } else toast(j.error || 'Action failed', 'err');
  } catch (e) { toast('Request failed: ' + e.message, 'err'); }
}
function bindKeys(root) {
  root.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pid = Number(btn.dataset.pid);
      const act = btn.dataset.act;
      if (act === 'stop') {
        if (armed === pid) { disarm(); doAction(pid, 'stop'); return; }
        disarm();
        armed = pid;
        btn.textContent = 'Confirm';
        btn.classList.add('key--armed');
        armTimer = setTimeout(disarm, 3500);
        return;
      }
      disarm();
      doAction(pid, act);
    });
  });
}

/* ------------------------------- router -------------------------------- */
function parseHash() {
  const h = (location.hash || '#/console').replace(/^#\/?/, '');
  const parts = h.split('/').filter(Boolean);
  if (parts[0] === 'agent' && parts[1]) {
    const route = { mode: 'agent', pid: Number(parts[1]), tab: 'activity', subKey: null };
    for (let i = 2; i < parts.length; i += 2) {
      if (parts[i] === 'sub') route.subKey = decodeURIComponent(parts[i + 1] || '');
      if (parts[i] === 'tab') route.tab = parts[i + 1] || 'activity';
    }
    return route;
  }
  if (parts[0] === 'routine' && parts[1]) return { mode: 'routine', rid: decodeURIComponent(parts[1]) };
  if (['log', 'history', 'cloud', 'console'].includes(parts[0])) return { mode: parts[0] };
  return { mode: 'console' };
}

function render() {
  clearTimers();
  disarm();
  S.route = parseHash();
  const navMode = S.route.mode === 'agent' ? 'console' : S.route.mode === 'routine' ? 'cloud' : S.route.mode;
  document.querySelectorAll('.mode').forEach((m) => {
    m.classList.toggle('is-on', m.dataset.mode === navMode);
  });
  if (S.route.mode === 'console') { renderConsole(); }
  else if (S.route.mode === 'agent') { renderAgent(); }
  else if (S.route.mode === 'log') { renderLog(); }
  else if (S.route.mode === 'history') { renderHistory(); }
  else if (S.route.mode === 'cloud') { renderCloud(); }
  else if (S.route.mode === 'routine') { renderRoutine(); }
}
window.addEventListener('hashchange', render);

/* ============================ CONSOLE view ============================== */
function burnHTML(t) {
  const out = t.output || 0, inp = t.input || 0, cw = t.cacheCreate || 0;
  const tot = Math.max(1, out + inp + cw);
  return `
    <div class="burn" title="billed composition — output · input · cache-write">
      <i class="b-out" style="flex:0 0 ${(out / tot * 100).toFixed(1)}%"></i>
      <i class="b-in" style="flex:0 0 ${(inp / tot * 100).toFixed(1)}%"></i>
      <i class="b-cw" style="flex:1 1 auto"></i>
    </div>
    <div class="burnlegend">
      <span><i class="sw" style="background:var(--comp-out)"></i>${fmtTokens(out)} out</span>
      <span><i class="sw" style="background:var(--comp-in)"></i>${fmtTokens(inp)} in</span>
      <span><i class="sw" style="background:var(--comp-cw)"></i>${fmtTokens(cw)} cache-wr</span>
      <span class="right">${fmtTokens(t.grand || 0)} incl cache-rd</span>
    </div>`;
}

function ledClass(a) {
  if (a.paused) return 'led--paused';
  if (a.status === 'busy') return 'led--busy';
  return 'led--idle';
}

function moduleHTML(a) {
  const tk = a.tokens ? a.tokens.total : null;
  const task = a.tokens ? a.tokens.task : null;
  const billable = tk ? tk.billable : 0;
  const prev = S.prevBillable.get(a.pid);
  const delta = prev != null && billable > prev ? billable - prev : 0;
  S.prevBillable.set(a.pid, billable);

  const ctx = a.context;
  const subTotal = a.subagents || 0;
  const lampCount = Math.min(subTotal, 16);
  const lamps = Array.from({ length: lampCount }, (_, i) =>
    `<i class="lampdot ${i < (a.subagentsActive || 0) ? 'on' : ''}"></i>`).join('');

  const procs = a.procs || [];
  return `
  <article class="module ${a.parentPid ? 'module--child' : ''}" data-pid="${a.pid}" title="open detail">
    <div class="module__strip">
      <span class="led ${ledClass(a)}"></span>
      <h3 class="module__name">${esc(a.name || 'session ' + shortSid(a.sessionId))}</h3>
      ${a.isSelf ? '<span class="tag tag--self">you</span>' : ''}
      ${a.kind === 'background' ? '<span class="tag tag--bg">bg</span>' : ''}
      ${a.parentPid ? '<span class="tag">↳ fork</span>' : ''}
      ${a.childPids && a.childPids.length ? `<span class="tag">⇲ ${a.childPids.length}</span>` : ''}
      <div class="module__id">
        <span><b>${esc(a.modelLabel || a.model || '—')}</b>${a.effort ? ' · ' + esc(a.effort) : ''}</span>
        <span>pid <b>${a.pid}</b></span>
        <span>${shortSid(a.sessionId)}</span>
      </div>
      <div class="keys">
        <button class="key" data-act="${a.paused ? 'resume' : 'pause'}" data-pid="${a.pid}">${a.paused ? 'Resume' : 'Pause'}</button>
        <button class="key key--stop" data-act="stop" data-pid="${a.pid}">Stop</button>
        <button class="key" data-act="terminal" data-pid="${a.pid}" title="open a Terminal window resumed into this session">Dive ⏏</button>
      </div>
    </div>
    <div class="module__body">
      <div class="module__left">
        <div class="module__loc">
          <span class="path">${esc(a.isCloud ? '☁ cloud' : (a.cwd || '—'))}</span>
          ${a.gitBranch ? `<span class="chip chip--branch">${esc(a.gitBranch)}</span>` : ''}
        </div>
        <div class="module__work">
          <span class="eyebrow">working on</span>
          <p>${esc(a.working || a.lastPrompt || 'idle — awaiting input')}</p>
          ${a.todos && a.todos.total ? `
            <div class="todoline">
              ${meterHTML(Math.round(a.todos.done / a.todos.total * 100), { panel: true, zoneName: 'ok' })}
              <span>${a.todos.done}/${a.todos.total} tasks</span>
            </div>` : ''}
        </div>
        <div class="gauge">
          <span class="eyebrow">context</span>
          ${ctx ? meterHTML(ctx.pct, { panel: true }) : meterHTML(0, { panel: true })}
          <span class="num">${ctx ? fmtTokens(ctx.tokens) + ' / ' + fmtTokens(ctx.limit) : '—'}</span>
        </div>
        <div class="gauge">
          <span class="eyebrow">burn</span>
          <div>${tk ? burnHTML(tk) : '<span class="num">—</span>'}</div>
          <span class="num">${fmtTokens(billable)} billed</span>
        </div>
      </div>
      <div class="module__right">
        <div class="readouts">
          <div class="readout"><b>${task ? fmtTokens(task.billable) : '—'}</b><i>task · billed</i></div>
          <div class="readout"><b>${fmtTokens(billable)}<span class="delta ${delta ? 'show' : ''}">▲${fmtTokens(delta)}</span></b><i>session · billed</i></div>
          <div class="readout readout--amber"><b>${fmtUSD(a.cost ? a.cost.session : 0)}</b><i>est spend</i></div>
          <div class="readout"><b>${tk ? tk.requests : '—'}</b><i>requests</i></div>
        </div>
        <div class="sublamps">
          <span class="eyebrow" style="margin-right:6px">sub-agents</span>
          ${lamps || '<i class="lampdot"></i>'}
          <span>${a.subagentsActive || 0} live · ${subTotal} total${subTotal > lampCount ? ' (+' + (subTotal - lampCount) + ')' : ''}</span>
        </div>
        ${procs.length ? `
        <div class="sublamps">
          <span class="eyebrow" style="margin-right:6px">pids</span>
          <span>${procs.length} child process${procs.length === 1 ? '' : 'es'}</span>
        </div>` : ''}
      </div>
      ${procs.length ? `
      <div class="procline">
        <span class="eyebrow">procs</span>
        ${procs.slice(0, 4).map((pr) => `<span class="proc"><b>${pr.pid}</b> ${esc(pr.cmd || '—')}</span>`).join('')}
        ${procs.length > 4 ? `<span class="proc">+${procs.length - 4} more ↗</span>` : ''}
      </div>` : ''}
    </div>
  </article>`;
}

function renderConsole() {
  if (S.route.mode !== 'console') return;
  const data = S.overview;
  if (!data) { view.innerHTML = '<div class="emptypanel">connecting…</div>'; return; }
  const list = data.agents || [];
  let html = `
    <div class="stripbar"><h2>Local fleet</h2>
      <span class="stripbar__meta">${data.summary.busy} busy · ${data.summary.paused} paused · ${list.length} sessions</span>
    </div>`;
  if (!list.length) {
    html += `<div class="emptypanel">No live Claude sessions.<br>Start one with <code>claude</code> in any project and it appears here.</div>`;
  } else {
    html += `<div class="rack">${list.map(moduleHTML).join('')}</div>`;
  }
  view.innerHTML = html;
  bindKeys(view);
  view.querySelectorAll('.module').forEach((mod) => {
    mod.addEventListener('click', () => { location.hash = '#/agent/' + mod.dataset.pid; });
  });
  if (!S.timers.length) addTimer(() => {}, 60000); // route owns at least one timer slot
}

/* ============================= AGENT view =============================== */
async function renderAgent() {
  const { pid, subKey } = S.route;
  view.innerHTML = '<div class="emptypanel">loading…</div>';
  let d;
  try { d = await getJSON('/api/agent/' + pid); }
  catch (e) {
    view.innerHTML = `<div class="emptypanel">This agent is no longer live. <a href="#/console">Back to console</a>
      <br><br><span style="font-size:11px">Its transcript may still be searchable in the <a href="#/log">global log</a>.</span></div>`;
    return;
  }
  drawAgent(d);
  addTimer(async () => {
    if (S.route.mode !== 'agent' || S.route.pid !== pid) return;
    try {
      const nd = await getJSON('/api/agent/' + pid);
      updateAgentLive(nd);
    } catch {}
  }, POLL_MS);
}

/** find a node by key in the subagent tree */
function findNode(roots, key) {
  const stack = [...(roots || [])];
  while (stack.length) {
    const n = stack.pop();
    if (n.key === key) return n;
    for (const c of n.children || []) stack.push(c);
  }
  return null;
}

function agentBase(pid) { return '#/agent/' + pid; }

function drawAgent(d) {
  const { subKey, tab } = S.route;
  const subNode = subKey ? findNode(d.subagentRoots, subKey) : null;
  const ctx = d.context;

  const crumbs = [`<a href="#/console">Console</a>`, `<span class="sep">▸</span>`];
  if (subNode) {
    crumbs.push(`<a href="${agentBase(d.pid)}">${esc(d.name || shortSid(d.sessionId))}</a>`);
    crumbs.push(`<span class="sep">▸</span>`);
    crumbs.push(`<span class="here">sub-agent ${esc(subNode.id)}${subNode.depth > 1 ? ' · depth ' + subNode.depth : ''}</span>`);
  } else {
    crumbs.push(`<span class="here">${esc(d.name || shortSid(d.sessionId))}</span>`);
  }

  const tabs = subNode ? [
    ['activity', 'Activity'],
    ['subagents', `Children (${(subNode.children || []).length})`],
  ] : [
    ['activity', 'Activity'],
    ['subagents', `Sub-agents (${d.subagents || 0})`],
    ['memory', 'Memory & context'],
    ['procs', `Processes (${(d.procs || []).length})`],
    ['stats', 'Cost & stats'],
  ];
  const activeTab = tabs.some(([k]) => k === tab) ? tab : 'activity';
  const subPart = subKey ? `/sub/${encodeURIComponent(subKey)}` : '';

  view.innerHTML = `
    <div class="crumbs">${crumbs.join('')}</div>
    <div class="idplate" id="idplate">${idplateHTML(d, subNode)}</div>
    <div class="tabs">
      ${tabs.map(([k, label]) => `<a class="mode ${k === activeTab ? 'is-on' : ''}" href="${agentBase(d.pid)}${subPart}/tab/${k}">${esc(label)}</a>`).join('')}
    </div>
    <div id="tabpane"></div>`;
  bindKeys(document.getElementById('idplate'));

  const pane = document.getElementById('tabpane');
  if (activeTab === 'activity') drawActivity(pane, d, subNode);
  else if (activeTab === 'subagents') drawSubagents(pane, d, subNode);
  else if (activeTab === 'memory') drawMemory(pane, d);
  else if (activeTab === 'procs') drawProcs(pane, d);
  else if (activeTab === 'stats') drawStats(pane, d);
}

function idplateHTML(d, subNode) {
  const ctx = d.context;
  if (subNode) {
    return `
      <span class="led ${subNode.status === 'live' ? 'led--busy' : 'led--idle'}"></span>
      <h2>sub-agent ${esc(subNode.id)}</h2>
      <span class="idcell">type <b class="hl">${esc(subNode.type)}</b></span>
      <span class="idcell">model <b>${esc(subNode.modelLabel || '—')}</b></span>
      <span class="idcell">billed <b>${fmtTokens(subNode.tokens.billable)}</b></span>
      <span class="idcell">est <b class="hl">${fmtUSD(subNode.cost)}</b></span>
      <span class="idcell">last <b>${ago(subNode.lastActivity)} ago</b></span>
      ${subNode.workflowRun ? `<span class="idcell">workflow <b>${esc(subNode.workflowRun)}</b></span>` : ''}`;
  }
  return `
    <span class="led ${ledClass(d)}"></span>
    <h2>${esc(d.name || 'session ' + shortSid(d.sessionId))}</h2>
    <span class="idcell">model <b class="hl">${esc(d.modelLabel || d.model || '—')}</b> · ${esc(d.effort || '—')}</span>
    <span class="idcell">pid <b>${d.pid}</b> pgid ${d.pgid}</span>
    <span class="idcell">session <b>${shortSid(d.sessionId)}</b></span>
    <span class="idcell">up <b>${fmtDur(d.uptimeMs)}</b></span>
    ${d.gitBranch ? `<span class="idcell">⎇ <b>${esc(d.gitBranch)}</b></span>` : ''}
    <div class="ctxwrap">
      <div class="limit__head">
        <span class="limit__label">context</span>
        <span class="limit__pct">${ctx ? ctx.pct + '%' : '—'}</span>
      </div>
      ${meterHTML(ctx ? ctx.pct : 0)}
      <div class="limit__reset">${ctx ? fmtTokens(ctx.tokens) + ' / ' + fmtTokens(ctx.limit) : ''}</div>
    </div>
    <div class="keys">
      <button class="key" data-act="${d.paused ? 'resume' : 'pause'}" data-pid="${d.pid}">${d.paused ? 'Resume' : 'Pause'}</button>
      <button class="key key--stop" data-act="stop" data-pid="${d.pid}">Stop</button>
      <button class="key" data-act="terminal" data-pid="${d.pid}" title="open a Terminal window resumed into this session">Dive ⏏</button>
    </div>`;
}

function updateAgentLive(d) {
  // light-touch refresh: identity plate only (the feed refreshes itself)
  const plate = document.getElementById('idplate');
  if (!plate) return;
  const subNode = S.route.subKey ? findNode(d.subagentRoots, S.route.subKey) : null;
  plate.innerHTML = idplateHTML(d, subNode);
  bindKeys(plate);
}

/* ---- activity tab (deep transcript + reasoning viewer) ---- */
function entryHTML(e, pid) {
  const who = { prompt: 'operator', text: 'claude', thinking: 'reasoning', tool: 'tool call',
    result: 'result', error: 'error', command: 'command', queue: 'queue' }[e.kind] || e.role;
  let body = '';
  if (e.kind === 'tool') {
    body = `<span class="toolname">${esc(e.tool)}</span> ${esc(e.text || '')}` +
      (e.spawn ? `<br><a class="spawnlink" href="#" data-spawn="${esc(e.spawn)}">▸ spawned sub-agent — open in tree</a>` : '');
  } else {
    body = esc(e.text || '');
  }
  const ctxNote = e.ctx ? `<div class="ctxnote">ctx ${fmtTokens(e.ctx)}</div>` : '';
  const openCls = e.kind === 'result' && S.resultOpen.has(pid + ':' + e.idx) ? 'open' : '';
  return `
    <div class="entry entry--${esc(e.kind)}" data-idx="${e.idx}">
      <div class="entry__rail"><span class="who">${esc(who)}</span><span class="at">${clock(e.ts)}</span></div>
      <div class="entry__body ${openCls}" data-kind="${esc(e.kind)}">${body}${ctxNote}</div>
    </div>`;
}

function drawActivity(pane, d, subNode) {
  const src = subNode
    ? '/api/transcript?file=' + encodeURIComponent(subNode.key)
    : '/api/transcript?session=' + encodeURIComponent(d.sessionId);
  pane.innerHTML = `
    <div class="feedbar">
      <span class="eyebrow">full log — every prompt, reasoning step, tool call and result</span>
      <span class="spacer"></span>
      <label class="eyebrow" style="cursor:pointer"><input type="checkbox" id="followChk" checked> follow</label>
    </div>
    <button class="loadmore" id="loadMore" hidden>Load older entries</button>
    <div class="feed" id="feed"><div class="entry"><div class="entry__body">loading transcript…</div></div></div>`;

  const feed = pane.querySelector('#feed');
  const loadBtn = pane.querySelector('#loadMore');
  const followChk = pane.querySelector('#followChk');
  let oldest = null;
  let newestIdx = -1;

  function bindFeed() {
    feed.querySelectorAll('.entry--result .entry__body').forEach((el) => {
      el.addEventListener('click', () => {
        el.classList.toggle('open');
        const key = d.pid + ':' + el.closest('.entry').dataset.idx;
        if (el.classList.contains('open')) S.resultOpen.add(key); else S.resultOpen.delete(key);
      });
    });
    feed.querySelectorAll('[data-spawn]').forEach((el) => {
      el.addEventListener('click', (ev) => {
        ev.preventDefault();
        location.hash = agentBase(d.pid) + '/tab/subagents';
      });
    });
  }

  async function load({ older = false } = {}) {
    try {
      const url = src + '&limit=300' + (older && oldest != null ? '&before=' + oldest : '');
      const data = await getJSON(url);
      if (older) {
        const html = data.entries.map((e) => entryHTML(e, d.pid)).join('');
        feed.insertAdjacentHTML('afterbegin', html);
        if (data.entries.length) oldest = data.entries[0].idx;
        loadBtn.hidden = !data.hasMore;
        bindFeed();
        return;
      }
      const maxIdx = data.entries.length ? data.entries[data.entries.length - 1].idx : -1;
      if (maxIdx === newestIdx && feed.dataset.loaded) return; // nothing new
      newestIdx = maxIdx;
      feed.dataset.loaded = '1';
      feed.innerHTML = data.entries.map((e) => entryHTML(e, d.pid)).join('') ||
        '<div class="entry"><div class="entry__body">no entries yet</div></div>';
      if (data.entries.length) oldest = data.entries[0].idx;
      loadBtn.hidden = !data.hasMore;
      bindFeed();
      if (followChk.checked) feed.scrollTop = feed.scrollHeight;
    } catch (e) {
      feed.innerHTML = `<div class="entry entry--error"><div class="entry__body">transcript unavailable: ${esc(e.message)}</div></div>`;
    }
  }
  loadBtn.addEventListener('click', () => load({ older: true }));
  load();
  addTimer(() => { if (S.route.tab === 'activity' || !S.route.tab) load(); }, 3000);
}

/* ---- sub-agents tab (recursive tree, drill-down) ---- */
function saNodeHTML(pid, n) {
  return `
  <div class="sanode ${n.status === 'live' ? 'is-live' : ''}" data-key="${esc(n.key)}">
    <div class="sanode__head">
      <span class="dotled ${n.status === 'live' ? 'on' : ''}"></span>
      <span class="type">${esc(n.type)}${n.workflowRun ? ' · ' + esc(n.workflowRun) : ''}</span>
      <span class="doing">${esc(n.doing || '(no description)')}</span>
    </div>
    <div class="sanode__meta">
      <span>${esc(n.modelLabel || '—')}</span>
      <span>${fmtTokens(n.tokens.billable)} billed</span>
      <span>${fmtUSD(n.cost)} est</span>
      <span>${n.tokens.requests || 0} req</span>
      <span>${ago(n.lastActivity)} ago</span>
      ${n.children && n.children.length ? `<span>⇲ ${n.children.length} nested</span>` : ''}
    </div>
    ${n.children && n.children.length ? `<div class="sanode__kids">${n.children.map((c) => saNodeHTML(pid, c)).join('')}</div>` : ''}
  </div>`;
}

function drawSubagents(pane, d, subNode) {
  const roots = subNode ? (subNode.children || []) : (d.subagentRoots || []);
  const live = roots.filter((r) => r.status === 'live').length;
  pane.innerHTML = `
    <div class="stripbar"><h2>${subNode ? 'Nested sub-agents' : 'Sub-agent tree'}</h2>
      <span class="stripbar__meta">click any agent to read its full transcript & reasoning</span></div>
    ${roots.length
      ? `<div class="satree">${roots.map((n) => saNodeHTML(d.pid, n)).join('')}</div>`
      : '<div class="emptypanel">No sub-agents spawned' + (subNode ? ' by this agent' : '') + '.</div>'}`;
  pane.querySelectorAll('.sanode').forEach((el) => {
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      location.hash = agentBase(d.pid) + '/sub/' + encodeURIComponent(el.dataset.key) + '/tab/activity';
    });
  });
}

/* ---- memory & context tab ---- */
async function drawMemory(pane, d) {
  pane.innerHTML = '<div class="emptypanel">reading memory…</div>';
  let mem;
  try { mem = await getJSON('/api/memory?pid=' + d.pid); }
  catch { pane.innerHTML = '<div class="emptypanel">Memory unavailable.</div>'; return; }

  const items = [];
  if (mem.index) items.push({ key: '__index', label: 'MEMORY.md', sub: 'memory index — loaded every session', type: 'index' });
  for (const f of mem.files) items.push({ key: f.file, label: f.name, sub: f.description || '', type: f.type || 'memory' });
  for (const key of Object.keys(mem.instructionContents || {})) {
    items.push({ key: 'ins:' + key, label: key.split(':').pop(), sub: key.startsWith('user') ? 'user instructions' : 'project instructions', type: 'claude.md' });
  }

  pane.innerHTML = `
    ${mem.todos && mem.todos.length ? `
      <div class="stripbar"><h2>Live task list</h2><span class="stripbar__meta">~/.claude/tasks/${shortSid(d.sessionId)}…</span></div>
      <div class="panelbox todochecks">
        ${mem.todos.map((t) => `
          <div class="t ${t.status === 'completed' ? 'done' : t.status === 'in_progress' ? 'doing' : ''}">
            <span class="box">[${t.status === 'completed' ? '×' : t.status === 'in_progress' ? '▸' : ' '}]</span>
            <span>${esc(t.subject)}${t.status === 'in_progress' && t.active ? ' — ' + esc(t.active) : ''}</span>
          </div>`).join('')}
      </div>` : ''}
    <div class="stripbar"><h2>Memory & instructions</h2>
      <span class="stripbar__meta">${mem.memoryDir ? esc(mem.memoryDir.replace(/^\/Users\/[^/]+/, '~')) : 'no project memory'}</span></div>
    ${items.length ? `
    <div class="memgrid">
      <div class="memlist" id="memlist">
        ${items.map((it) => `
          <div class="memitem" data-key="${esc(it.key)}">
            <i>${esc(it.type)}</i>
            <b>${esc(it.label)}</b>
            ${it.sub ? `<span>${esc(it.sub)}</span>` : ''}
          </div>`).join('')}
      </div>
      <div class="memdoc" id="memdoc">select a file to read it</div>
    </div>` : '<div class="emptypanel">No memory files or CLAUDE.md for this project.</div>'}`;

  const doc = pane.querySelector('#memdoc');
  pane.querySelectorAll('.memitem').forEach((el) => {
    el.addEventListener('click', async () => {
      pane.querySelectorAll('.memitem').forEach((x) => x.classList.remove('is-open'));
      el.classList.add('is-open');
      const key = el.dataset.key;
      if (key === '__index') { doc.textContent = mem.index; return; }
      if (key.startsWith('ins:')) { doc.textContent = mem.instructionContents[key.slice(4)] || '(empty)'; return; }
      doc.textContent = 'loading…';
      try {
        const r = await getJSON('/api/memory?pid=' + d.pid + '&file=' + encodeURIComponent(key));
        doc.textContent = r.content;
      } catch { doc.textContent = '(unreadable)'; }
    });
  });
}

/* ---- processes tab ---- */
function drawProcs(pane, d) {
  const procs = d.procs || [];
  pane.innerHTML = `
    <div class="stripbar"><h2>Child processes</h2><span class="stripbar__meta">everything pid ${d.pid} spawned, live from the process table</span></div>
    ${procs.length ? `
    <div class="panelbox" style="padding:0">
    <table class="htable">
      <thead><tr><th>pid</th><th>stat</th><th>command</th></tr></thead>
      <tbody>
        ${procs.map((p) => `
          <tr><td class="mono num">${p.pid}</td><td class="mono">${esc(p.stat || '')}${p.paused ? ' · paused' : ''}</td>
          <td class="mono" style="word-break:break-all">${esc(p.cmd || '—')}</td></tr>`).join('')}
      </tbody>
    </table></div>` : '<div class="emptypanel">No child processes right now.</div>'}`;
}

/* ---- stats tab ---- */
function drawStats(pane, d) {
  const t = d.tokens && d.tokens.total;
  const cb = d.costBreakdown || {};
  const ef = d.efficiency;
  const main = d.mainTokens, sub = d.subagentTokens;
  pane.innerHTML = `
    <div class="stripbar"><h2>Cost & tokens</h2><span class="stripbar__meta">list-price estimate · rates in lib/pricing.js</span></div>
    <div class="panelbox" style="padding:0">
      <table class="htable">
        <thead><tr><th>component</th><th>tokens</th><th>est $</th></tr></thead>
        <tbody>
          <tr><td>output</td><td class="num">${fmtTokens(t ? t.output : 0)}</td><td class="num">${fmtUSD(cb.output)}</td></tr>
          <tr><td>input (uncached)</td><td class="num">${fmtTokens(t ? t.input : 0)}</td><td class="num">${fmtUSD(cb.input)}</td></tr>
          <tr><td>cache write</td><td class="num">${fmtTokens(t ? t.cacheCreate : 0)}</td><td class="num">${fmtUSD(cb.cacheCreate)}</td></tr>
          <tr><td>cache read</td><td class="num">${fmtTokens(t ? t.cacheRead : 0)}</td><td class="num">${fmtUSD(cb.cacheRead)}</td></tr>
          <tr><td><b>billed (in+out+cache-wr)</b></td><td class="num"><b>${fmtTokens(t ? t.billable : 0)}</b></td><td class="num"><b>${fmtUSD((cb.input || 0) + (cb.output || 0) + (cb.cacheCreate || 0))}</b></td></tr>
          <tr><td><b>session total (est)</b></td><td class="num"><b>${fmtTokens(t ? t.grand : 0)}</b></td><td class="num"><b>${fmtUSD(d.cost ? d.cost.session : 0)}</b></td></tr>
          ${main && sub ? `
          <tr><td>· main thread</td><td class="num">${fmtTokens(main.billable)}</td><td class="num"></td></tr>
          <tr><td>· sub-agents</td><td class="num">${fmtTokens(sub.billable)}</td><td class="num"></td></tr>` : ''}
        </tbody>
      </table>
    </div>
    ${ef ? `
    <div class="stripbar"><h2>Efficiency</h2></div>
    <div class="panelbox" style="padding:0">
      <table class="htable"><tbody>
        <tr><td>requests</td><td class="num">${ef.requests}</td></tr>
        <tr><td>avg tokens / request</td><td class="num">${fmtTokens(ef.avgTokensPerRequest)}</td></tr>
        <tr><td>output / request</td><td class="num">${fmtTokens(ef.outputPerRequest)}</td></tr>
        <tr><td>output : input ratio</td><td class="num">${ef.outInRatio == null ? '—' : ef.outInRatio}</td></tr>
        <tr><td>cache hit ratio</td><td class="num">${ef.cacheHitRatio != null ? (ef.cacheHitRatio * 100).toFixed(1) + '%' : '—'}</td></tr>
        <tr><td>sub-agent share of cost</td><td class="num">${(ef.subagentShareOfCost * 100).toFixed(0)}%</td></tr>
      </tbody></table>
    </div>` : ''}`;
}

/* =============================== LOG view =============================== */
async function renderLog() {
  const F = S.logFilters;
  view.innerHTML = `
    <div class="stripbar"><h2>Global event log</h2>
      <span class="stripbar__meta" id="logMeta">indexing…</span></div>
    <div class="logbar">
      <input class="input input--search" id="logQ" placeholder="search text, project, session…" value="${esc(F.q)}" />
      <div class="kindkeys" id="kindKeys">
        ${['prompt', 'text', 'thinking', 'tool', 'command', 'queue', 'error'].map((k) =>
          `<button class="kindkey ${F.kinds.has(k) ? 'is-on' : ''}" data-kind="${k}">${k}</button>`).join('')}
      </div>
      <select class="input" id="logSid"><option value="">all sessions</option></select>
      <label class="eyebrow" style="cursor:pointer"><input type="checkbox" id="logFollow" ${F.follow ? 'checked' : ''}> follow</label>
    </div>
    <table class="logtable"><tbody id="logBody"><tr><td class="lognote">loading…</td></tr></tbody></table>
    <button class="loadmore" id="logMore" style="margin-top:8px" hidden>Load older</button>`;

  const body = document.getElementById('logBody');
  const meta = document.getElementById('logMeta');
  const moreBtn = document.getElementById('logMore');
  let oldestSeq = null;

  // populate session filter
  getJSON('/api/events/sessions').then((r) => {
    const sel = document.getElementById('logSid');
    for (const s of r.sessions) {
      const o = document.createElement('option');
      o.value = s.sid;
      o.textContent = `${s.project || '?'} · ${shortSid(s.sid)} (${s.count})`;
      if (s.sid === F.sid) o.selected = true;
      sel.appendChild(o);
    }
  }).catch(() => {});

  function rowHTML(ev) {
    const mono = ['tool', 'command', 'queue', 'error'].includes(ev.kind);
    return `
      <tr data-sid="${esc(ev.sid)}">
        <td class="t-at">${logTime(ev.ts)}</td>
        <td class="t-proj" title="${esc(ev.sid)}">${esc(ev.project || '—')}</td>
        <td class="t-agent">${ev.agent === 'main' ? '' : '↳' + esc(String(ev.agent).slice(0, 8))}</td>
        <td class="t-kind"><span class="kindchip kindchip--${esc(ev.kind)}">${esc(ev.kind)}</span></td>
        <td class="t-text ${mono ? 'mono' : ''}">${esc(ev.text || '')}</td>
      </tr>`;
  }

  async function load({ older = false } = {}) {
    const params = new URLSearchParams();
    if (F.q) params.set('q', F.q);
    params.set('kinds', [...F.kinds].join(','));
    if (F.sid) params.set('sid', F.sid);
    params.set('limit', '250');
    if (older && oldestSeq) params.set('before', String(oldestSeq));
    try {
      const data = await getJSON('/api/events?' + params);
      const rows = data.events.map(rowHTML).join('');
      if (older) {
        body.insertAdjacentHTML('beforeend', rows);
      } else {
        body.innerHTML = rows || '<tr><td class="lognote" colspan="5">no events match — the index covers the last ' +
          (data.ingest ? data.ingest.windowHours : 48) + 'h of transcripts</td></tr>';
      }
      if (data.events.length) oldestSeq = data.events[data.events.length - 1].seq;
      moreBtn.hidden = data.events.length < 250;
      const ing = data.ingest || {};
      meta.textContent = `${data.matched.toLocaleString()} matched · ${(ing.events || 0).toLocaleString()} indexed` +
        ` · last ${ing.windowHours}h · ${ing.state === 'scanning' ? 'indexing…' : 'live'}`;
    } catch (e) {
      body.innerHTML = `<tr><td class="lognote" colspan="5">log unavailable: ${esc(e.message)}</td></tr>`;
    }
  }

  let debounce = null;
  document.getElementById('logQ').addEventListener('input', (e) => {
    F.q = e.target.value;
    clearTimeout(debounce);
    debounce = setTimeout(() => load(), 250);
  });
  document.getElementById('kindKeys').addEventListener('click', (e) => {
    const btn = e.target.closest('.kindkey');
    if (!btn) return;
    const k = btn.dataset.kind;
    if (F.kinds.has(k)) F.kinds.delete(k); else F.kinds.add(k);
    btn.classList.toggle('is-on');
    load();
  });
  document.getElementById('logSid').addEventListener('change', (e) => { F.sid = e.target.value; load(); });
  document.getElementById('logFollow').addEventListener('change', (e) => { F.follow = e.target.checked; });
  moreBtn.addEventListener('click', () => load({ older: true }));

  load();
  addTimer(() => { if (F.follow) load(); }, 3000);
}

/* ============================ HISTORY view ============================== */
function outcomeClass(o) {
  if (!o) return '';
  if (/success|achieved|completed/.test(o)) return 'outcome--ok';
  if (/partial|mixed|unclear/.test(o)) return 'outcome--warn';
  if (/fail|abandon/.test(o)) return 'outcome--hot';
  return '';
}

async function renderHistory() {
  view.innerHTML = `
    <div class="stripbar"><h2>Session history</h2>
      <span class="stripbar__meta" id="histMeta">what every session did — from Claude Code's own retrospectives</span></div>
    <div class="logbar">
      <input class="input input--search" id="histQ" placeholder="search goal, project, summary…" value="${esc(S.histQuery)}" />
    </div>
    <div class="panelbox" style="padding:0">
    <table class="htable"><thead>
      <tr><th>started</th><th>project</th><th>goal</th><th>outcome</th><th>dur</th><th>msgs</th><th>out&nbsp;tok</th><th>git</th></tr>
    </thead><tbody id="histBody"><tr><td class="lognote" colspan="8">loading…</td></tr></tbody></table></div>`;

  let data;
  try { data = await getJSON('/api/history?limit=400'); }
  catch { document.getElementById('histBody').innerHTML = '<tr><td class="lognote" colspan="8">history unavailable</td></tr>'; return; }

  const body = document.getElementById('histBody');
  const meta = document.getElementById('histMeta');

  function draw() {
    const q = S.histQuery.toLowerCase();
    const rows = data.sessions.filter((s) => !q ||
      [s.goal, s.project, s.summary, s.firstPrompt, s.sid].some((x) => (x || '').toLowerCase().includes(q)));
    meta.textContent = `${rows.length} of ${data.total} sessions`;
    body.innerHTML = rows.map((s) => `
      <tr class="histrow" data-sid="${esc(s.sid)}">
        <td class="mono num">${dayClock(s.start)}${s.live ? ' <span class="outcome livechip">live</span>' : ''}</td>
        <td class="mono" style="max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc((s.project || '—').split('/').slice(-2).join('/'))}</td>
        <td><div class="goal">${esc(s.goal || '(no retrospective yet)')}</div><div class="first">${esc((s.firstPrompt || '').slice(0, 110))}</div></td>
        <td>${s.outcome ? `<span class="outcome ${outcomeClass(s.outcome)}">${esc(s.outcome.replace(/_/g, ' '))}</span>` : '—'}</td>
        <td class="num">${s.durationMin != null ? s.durationMin + 'm' : '—'}</td>
        <td class="num">${s.userMsgs ?? '—'}/${s.assistantMsgs ?? '—'}</td>
        <td class="num">${fmtTokens(s.outputTokens || 0)}</td>
        <td class="num">${s.gitCommits || 0}c ${s.gitPushes || 0}p</td>
      </tr>
      ${S.histOpen.has(s.sid) ? `
      <tr class="hist-expand"><td colspan="8"><div class="cols">
        <div>
          <span class="eyebrow">summary</span>
          <p style="margin:4px 0 10px">${esc(s.summary || '—')}</p>
          ${s.friction ? `<span class="eyebrow">friction</span><p style="margin:4px 0 10px">${esc(s.friction)}</p>` : ''}
          <span class="eyebrow">session</span>
          <p class="mono" style="margin:4px 0 0;font-size:10.5px">${esc(s.sid)} · helpfulness: ${esc(s.helpfulness || '—')} · type: ${esc(s.sessionType || '—')} · interruptions: ${s.interruptions}</p>
        </div>
        <div>
          <span class="eyebrow">top tools</span>
          <p class="mono" style="margin:4px 0 10px;font-size:11px">${s.tools.map((t) => esc(t.name) + '×' + t.count).join(' · ') || '—'}</p>
          <span class="eyebrow">languages</span>
          <p class="mono" style="margin:4px 0 0;font-size:11px">${s.languages.map((l) => esc(l.name) + '×' + l.count).join(' · ') || '—'}</p>
        </div>
      </div></td></tr>` : ''}`).join('') || '<tr><td class="lognote" colspan="8">no sessions match</td></tr>';

    body.querySelectorAll('.histrow').forEach((tr) => {
      tr.addEventListener('click', () => {
        const sid = tr.dataset.sid;
        if (S.histOpen.has(sid)) S.histOpen.delete(sid); else S.histOpen.add(sid);
        draw();
      });
    });
  }

  document.getElementById('histQ').addEventListener('input', (e) => {
    S.histQuery = e.target.value;
    draw();
  });
  draw();
}

/* ============================= CLOUD view =============================== */
/** Two-click arming for buttons whose action costs something (run/delete). */
function armKey(btn, label, fn) {
  if (btn.dataset.armed) {
    delete btn.dataset.armed;
    btn.textContent = label;
    btn.classList.remove('key--armed');
    fn();
    return;
  }
  btn.dataset.armed = '1';
  btn.textContent = 'Sure?';
  btn.classList.add('key--armed');
  setTimeout(() => {
    if (!btn.isConnected) return;
    delete btn.dataset.armed;
    btn.textContent = label;
    btn.classList.remove('key--armed');
  }, 3500);
}

async function postJSON(url, body, method = 'POST') {
  const r = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}

async function runRoutineNow(id, name) {
  try {
    const j = await postJSON(`/api/routine/${encodeURIComponent(id)}/run`);
    const sid = j.result && j.result.session_id;
    toast(`Fired “${name}”` + (sid ? ` · session ${sid.slice(0, 12)}…` : ''), 'ok');
  } catch (e) { toast('Run failed: ' + e.message, 'err'); }
}

async function diveCloud(id) {
  try {
    const j = await postJSON(`/api/cloud/dive/${encodeURIComponent(id)}`);
    toast(j.note || ('Teleporting in ' + (j.cwd || '')), j.note ? 'warn' : 'ok');
  } catch (e) { toast('Dive failed: ' + e.message, 'err'); }
}

function routineCardHTML(r) {
  return `
    <div class="ccard ccard--click ${r.enabled ? '' : 'ccard--dim'}" data-rid="${esc(r.id)}" title="open routine detail">
      <div class="ccard__head">
        <span class="dotled ${r.enabled ? 'on' : ''}"></span>
        <h3>${esc(r.name)}</h3>
        <span class="bucket">${esc(r.status || (r.enabled ? 'active' : 'off'))}</span>
        <label class="switch" title="${r.enabled ? 'disable' : 'enable'} routine">
          <input type="checkbox" data-rtoggle="${esc(r.id)}" ${r.enabled ? 'checked' : ''}>
          <i></i>
        </label>
      </div>
      ${r.prompt ? `<div class="ccard__doing">${esc(r.prompt.slice(0, 200))}${r.prompt.length > 200 ? '…' : ''}</div>` : ''}
      <div class="ccard__meta">
        <span>⏱ ${esc(r.schedule || '—')}${r.scheduleType === 'once' ? ' (once)' : ''}</span>
        ${r.nextRun && r.enabled ? `<span>next ${esc(dayClock(r.nextRun))}</span>` : ''}
        ${r.lastRun ? `<span>last ${esc(dayClock(r.lastRun))}</span>` : ''}
        ${r.repos && r.repos.length ? `<span>${esc(r.repos.join(' · '))}</span>` : ''}
      </div>
      <div class="ccard__keys">
        <button class="key" data-rrun="${esc(r.id)}" data-rname="${esc(r.name)}" title="fire this routine right now (spawns a cloud session)">Run now ▸</button>
        <button class="key" data-redit="${esc(r.id)}">Edit</button>
      </div>
    </div>`;
}

function sessionCardHTML(s) {
  return `
    <div class="ccard ${s.active ? '' : 'ccard--dim'}">
      <div class="ccard__head">
        <span class="dotled ${s.active ? 'on' : ''}"></span>
        <h3>${esc(s.name)}</h3>
        ${s.bucket ? `<span class="bucket bucket--${esc(s.bucket)}">${esc(s.bucket.replace(/_/g, ' '))}</span>` : `<span class="bucket">${esc(s.status)}</span>`}
      </div>
      ${s.doing ? `<div class="ccard__doing">${esc(s.doing)}</div>` : ''}
      <div class="ccard__meta">
        ${s.repo ? `<span>${esc(s.repo)}${s.branch ? ' @ ' + esc(s.branch) : ''}</span>` : ''}
        ${s.model ? `<span>${esc(s.model.replace('claude-', ''))}</span>` : ''}
        ${s.lastEventAt ? `<span>${esc(dayClock(s.lastEventAt))}</span>` : ''}
        ${s.tags && s.tags.length ? `<span>${esc(s.tags.join(' · '))}</span>` : ''}
      </div>
      <div class="ccard__keys">
        <button class="key" data-dive="${esc(s.id)}" title="open a Terminal window teleported into this cloud session">Dive ⏏</button>
      </div>
    </div>`;
}

function bindCloudCards(root) {
  root.querySelectorAll('[data-rid]').forEach((card) => {
    card.addEventListener('click', () => { location.hash = '#/routine/' + encodeURIComponent(card.dataset.rid); });
  });
  root.querySelectorAll('[data-redit]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      location.hash = '#/routine/' + encodeURIComponent(btn.dataset.redit);
    });
  });
  root.querySelectorAll('[data-rrun]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      armKey(btn, 'Run now ▸', () => runRoutineNow(btn.dataset.rrun, btn.dataset.rname || 'routine'));
    });
  });
  root.querySelectorAll('[data-rtoggle]').forEach((chk) => {
    chk.closest('.switch').addEventListener('click', (e) => e.stopPropagation());
    chk.addEventListener('change', async () => {
      const id = chk.dataset.rtoggle;
      const enable = chk.checked;
      chk.disabled = true;
      try {
        const j = await postJSON(`/api/routine/${encodeURIComponent(id)}/toggle`, { enabled: enable });
        toast(`Routine ${j.routine && j.routine.enabled ? 'enabled' : 'disabled'}`, 'ok');
        const card = chk.closest('.ccard');
        if (card) card.classList.toggle('ccard--dim', !enable);
        const led = card && card.querySelector('.dotled');
        if (led) led.classList.toggle('on', enable);
      } catch (e2) {
        chk.checked = !enable;
        toast('Toggle failed: ' + e2.message, 'err');
      }
      chk.disabled = false;
    });
  });
  root.querySelectorAll('[data-dive]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      diveCloud(btn.dataset.dive);
    });
  });
}

async function renderCloud() {
  view.innerHTML = `
    <div class="stripbar"><h2>Routines</h2>
      <span class="stripbar__meta" id="routMeta">scheduled remote agents</span>
      <a class="key" href="#/routine/new" style="text-decoration:none">＋ New routine</a>
      <a href="https://claude.ai/code/routines" target="_blank" rel="noopener">claude.ai ↗</a></div>
    <div class="cloudgrid" id="routGrid"><div class="lognote">loading…</div></div>
    <div class="stripbar"><h2>Cloud sessions</h2><span class="stripbar__meta" id="csMeta"></span></div>
    <div class="cloudgrid" id="csGrid"></div>`;

  async function load() {
    // don't re-render (and disarm) under an armed button or an in-flight toggle
    if (view.querySelector('[data-armed], input[data-rtoggle]:disabled')) return;
    let d;
    try { d = await getJSON('/api/cloud'); }
    catch { document.getElementById('routGrid').innerHTML = '<div class="lognote">cloud unavailable</div>'; return; }
    const routGrid = document.getElementById('routGrid');
    const csGrid = document.getElementById('csGrid');
    if (!routGrid) return;
    if (!d.available) {
      routGrid.innerHTML = `<div class="emptypanel" style="grid-column:1/-1">${esc(d.hint || 'Cloud not connected.')}</div>`;
      csGrid.innerHTML = '';
      return;
    }
    document.getElementById('routMeta').textContent = `${d.routines.length} routines`;
    document.getElementById('csMeta').textContent =
      `${d.counts.sessionsActive} active · ${d.counts.sessionsTotal} total`;

    routGrid.innerHTML = d.routines.map(routineCardHTML).join('') || '<div class="lognote">no routines</div>';
    csGrid.innerHTML = d.sessions.map(sessionCardHTML).join('') || '<div class="lognote">no cloud sessions</div>';
    bindCloudCards(routGrid);
    bindCloudCards(csGrid);
  }
  load();
  addTimer(load, 15000);
}

/* ========================== ROUTINE detail view ========================= */
const KNOWN_MODELS = ['claude-fable-5', 'claude-opus-4-8', 'claude-sonnet-5', 'claude-haiku-4-5-20251001'];
const NEW_ROUTINE = {
  id: null, name: '', enabled: true, scheduleType: 'cron', schedule: '0 9 * * *',
  runOnceAt: null, prompt: '', environmentId: '', model: 'claude-sonnet-5', repos: [],
  allowedTools: ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch'],
  autofixOnPrCreate: false, persistSession: false,
  notifications: { email: false, push: true, slack: false },
};

function isoToLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function renderRoutine() {
  const rid = S.route.rid;
  const isNew = rid === 'new';
  view.innerHTML = '<div class="emptypanel">loading routine…</div>';

  let r = { ...NEW_ROUTINE };
  let envIds = [];
  let raw = null;
  if (isNew) {
    try {
      const c = await getJSON('/api/cloud');
      const set = new Set();
      (c.routines || []).forEach((x) => x.environmentId && set.add(x.environmentId));
      (c.sessions || []).forEach((x) => x.environmentId && set.add(x.environmentId));
      envIds = [...set];
      if (envIds.length) r.environmentId = envIds[0];
    } catch {}
  } else {
    let det;
    try { det = await getJSON('/api/routine/' + encodeURIComponent(rid)); }
    catch (e) {
      view.innerHTML = `<div class="emptypanel">Routine unavailable: ${esc(e.message)}<br><br><a href="#/cloud">← Back to cloud</a></div>`;
      return;
    }
    r = det.routine;
    envIds = det.environmentIds || [];
    raw = det.raw;
  }

  const notif = r.notifications || {};
  view.innerHTML = `
    <div class="crumbs"><a href="#/cloud">Cloud</a><span class="sep">▸</span>
      <span class="here">${isNew ? 'new routine' : esc(r.name || r.id)}</span></div>
    <div class="idplate">
      <span class="led ${r.enabled ? 'led--busy' : 'led--idle'}"></span>
      <h2>${isNew ? 'New routine' : esc(r.name)}</h2>
      ${isNew ? '' : `
        <span class="idcell">id <b>${esc(r.id)}</b></span>
        ${r.nextRun && r.enabled ? `<span class="idcell">next run <b>${esc(dayClock(r.nextRun))}</b></span>` : ''}
        ${r.lastRun ? `<span class="idcell">last run <b>${esc(dayClock(r.lastRun))}</b></span>` : ''}`}
      <div class="keys">
        ${isNew ? '' : `
          <button class="key" id="rtRun" title="fire right now — spawns a cloud session and uses quota">Run now ▸</button>
          <button class="key" id="rtToggle">${r.enabled ? 'Disable' : 'Enable'}</button>
          <button class="key key--stop" id="rtDelete">Delete</button>
          <a class="key" style="text-decoration:none" href="${esc(r.manageUrl || 'https://claude.ai/code/routines')}" target="_blank" rel="noopener">claude.ai ↗</a>`}
        <button class="key key--primary" id="rtSave">${isNew ? 'Create routine' : 'Save changes'}</button>
      </div>
    </div>

    <div class="panelbox rform">
      <div class="frow">
        <label class="eyebrow" for="rfName">name</label>
        <input class="input" id="rfName" value="${esc(r.name)}" placeholder="e.g. Nightly README audit">
      </div>
      <div class="frow">
        <label class="eyebrow">trigger</label>
        <div class="fgroup">
          <div class="kindkeys">
            <button class="kindkey ${r.scheduleType !== 'once' ? 'is-on' : ''}" data-stype="cron">cron schedule</button>
            <button class="kindkey ${r.scheduleType === 'once' ? 'is-on' : ''}" data-stype="once">run once at</button>
          </div>
          <input class="input mono" id="rfCron" style="${r.scheduleType === 'once' ? 'display:none' : ''}"
            value="${esc(r.scheduleType === 'once' ? '' : (r.schedule || ''))}" placeholder="min hour day month weekday — e.g. 0 9 * * 1-5">
          <input class="input mono" type="datetime-local" id="rfOnce" style="${r.scheduleType === 'once' ? '' : 'display:none'}"
            value="${esc(isoToLocalInput(r.runOnceAt))}">
          <span class="fhint" id="rfCronHint">${r.scheduleType === 'once' ? 'fires a single time, then stays as a disabled entry' : 'UTC-based cron — the server reports the exact next run after saving'}</span>
        </div>
      </div>
      <div class="frow">
        <label class="eyebrow" for="rfPrompt">prompt — what the agent is asked to do</label>
        <textarea class="input mono" id="rfPrompt" rows="10" placeholder="The task this routine performs on every run…">${esc(r.prompt || '')}</textarea>
      </div>
      <div class="frow frow--half">
        <div>
          <label class="eyebrow" for="rfEnv">environment id</label>
          <input class="input mono" id="rfEnv" list="envList" value="${esc(r.environmentId || '')}" placeholder="env_…">
          <datalist id="envList">${envIds.map((e2) => `<option value="${esc(e2)}">`).join('')}</datalist>
          <span class="fhint">the cloud environment the agent runs in (from your existing routines/sessions)</span>
        </div>
        <div>
          <label class="eyebrow" for="rfModel">model</label>
          <input class="input mono" id="rfModel" list="modelList" value="${esc(r.model || '')}">
          <datalist id="modelList">${KNOWN_MODELS.map((m) => `<option value="${esc(m)}">`).join('')}</datalist>
          <span class="fhint">model id for the cloud agent</span>
        </div>
      </div>
      <div class="frow">
        <label class="eyebrow" for="rfRepos">repositories — one per line</label>
        <textarea class="input mono" id="rfRepos" rows="3" placeholder="owner/repo  or  https://github.com/owner/repo">${esc((r.repos || []).join('\n'))}</textarea>
      </div>
      <div class="frow">
        <label class="eyebrow" for="rfTools">allowed tools</label>
        <input class="input mono" id="rfTools" value="${esc((r.allowedTools || []).join(', '))}" placeholder="Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch">
      </div>
      <div class="frow frow--checks">
        <label><input type="checkbox" id="rfEnabled" ${r.enabled ? 'checked' : ''}> enabled</label>
        <label><input type="checkbox" id="rfPersist" ${r.persistSession ? 'checked' : ''}> persist session between runs</label>
        <label><input type="checkbox" id="rfAutofix" ${r.autofixOnPrCreate ? 'checked' : ''}> autofix on PR create</label>
        <span class="fhint" style="margin-left:14px">notify:</span>
        <label><input type="checkbox" id="rfNotifPush" ${notif.push ? 'checked' : ''}> push</label>
        <label><input type="checkbox" id="rfNotifEmail" ${notif.email ? 'checked' : ''}> email</label>
        <label><input type="checkbox" id="rfNotifSlack" ${notif.slack ? 'checked' : ''}> slack</label>
      </div>
    </div>
    ${raw ? `
    <details class="rawbox"><summary class="eyebrow">raw trigger object (API)</summary>
      <pre class="mono">${esc(JSON.stringify(raw, null, 2))}</pre></details>` : ''}`;

  let stype = r.scheduleType === 'once' ? 'once' : 'cron';
  view.querySelectorAll('[data-stype]').forEach((btn) => {
    btn.addEventListener('click', () => {
      stype = btn.dataset.stype;
      view.querySelectorAll('[data-stype]').forEach((b) => b.classList.toggle('is-on', b === btn));
      document.getElementById('rfCron').style.display = stype === 'cron' ? '' : 'none';
      document.getElementById('rfOnce').style.display = stype === 'once' ? '' : 'none';
      document.getElementById('rfCronHint').textContent = stype === 'once'
        ? 'fires a single time, then stays as a disabled entry'
        : 'UTC-based cron — the server reports the exact next run after saving';
    });
  });

  function gather() {
    const val = (id) => document.getElementById(id).value;
    const chk = (id) => document.getElementById(id).checked;
    const fields = {
      name: val('rfName').trim(),
      enabled: chk('rfEnabled'),
      scheduleType: stype,
      prompt: val('rfPrompt'),
      environmentId: val('rfEnv').trim(),
      model: val('rfModel').trim(),
      repos: val('rfRepos').split('\n').map((s) => s.trim()).filter(Boolean),
      allowedTools: val('rfTools').split(',').map((s) => s.trim()).filter(Boolean),
      persistSession: chk('rfPersist'),
      autofixOnPrCreate: chk('rfAutofix'),
      notifications: { push: chk('rfNotifPush'), email: chk('rfNotifEmail'), slack: chk('rfNotifSlack') },
    };
    if (stype === 'cron') fields.cron = val('rfCron').trim();
    else fields.runOnceAt = val('rfOnce') ? new Date(val('rfOnce')).toISOString() : null;
    return fields;
  }

  document.getElementById('rtSave').addEventListener('click', async () => {
    const btn = document.getElementById('rtSave');
    btn.disabled = true;
    try {
      const fields = gather();
      const j = isNew
        ? await postJSON('/api/routines', fields)
        : await postJSON('/api/routine/' + encodeURIComponent(rid), fields);
      toast(isNew ? 'Routine created' : 'Routine saved', 'ok');
      const newId = j.routine && j.routine.id;
      if (isNew && newId) location.hash = '#/routine/' + encodeURIComponent(newId);
      else renderRoutine();
    } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
  });

  if (!isNew) {
    document.getElementById('rtRun').addEventListener('click', (e) => {
      armKey(e.currentTarget, 'Run now ▸', () => runRoutineNow(rid, r.name));
    });
    document.getElementById('rtToggle').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await postJSON(`/api/routine/${encodeURIComponent(rid)}/toggle`, { enabled: !r.enabled });
        toast(r.enabled ? 'Routine disabled' : 'Routine enabled', 'ok');
        renderRoutine();
      } catch (e2) { toast('Toggle failed: ' + e2.message, 'err'); btn.disabled = false; }
    });
    document.getElementById('rtDelete').addEventListener('click', (e) => {
      armKey(e.currentTarget, 'Delete', async () => {
        try {
          await postJSON('/api/routine/' + encodeURIComponent(rid), undefined, 'DELETE');
          toast('Routine deleted', 'ok');
          location.hash = '#/cloud';
        } catch (e2) { toast('Delete failed: ' + e2.message, 'err'); }
      });
    });
  }
}

/* -------------------------------- boot ---------------------------------- */
pollOverview();
setInterval(pollOverview, POLL_MS);
render();
