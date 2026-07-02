import fs from 'node:fs';
import path from 'node:path';
import { run, isAlive } from './util.js';
import { collectAgents } from './collect.js';
import { collectCloud } from './cloud.js';

/** Look up a live agent by pid, enforcing that it is a known Claude session. */
async function findAgent(pid) {
  const { agents } = await collectAgents();
  return agents.find((a) => a.pid === Number(pid)) || null;
}

/**
 * Signal just the Claude process itself. Used for graceful stop: Claude reaps
 * its own child processes on exit, and an interactive session shows its own
 * quit confirmation — so a stray Stop can't silently kill a session out from
 * under someone.
 */
function signalPid(agent, sig) {
  try { process.kill(agent.pid, sig); return true; } catch { return false; }
}

/**
 * Signal the whole process *group* (pgid) so the model worker, pty host and any
 * child tools are caught too. Used for pause/resume (freeze/unfreeze the entire
 * working tree) and force-kill. Falls back to the bare pid.
 */
function signalGroup(agent, sig) {
  const pgid = agent.pgid || agent.pid;
  try { process.kill(-pgid, sig); return true; } catch {}
  try { process.kill(agent.pid, sig); return true; } catch {}
  return false;
}

export async function stopAgent(pid) {
  const agent = await findAgent(pid);
  if (!agent) return { ok: false, error: 'No such live agent' };
  // Graceful: SIGTERM the Claude process; it handles its own shutdown. An
  // interactive agent may prompt the user to confirm quitting in its terminal.
  const ok = signalPid(agent, 'SIGTERM');
  return { ok, action: 'stop', pid: agent.pid, name: agent.name };
}

/** Force-kill the whole group (escalation) if a graceful stop didn't take. */
export async function killAgent(pid) {
  const agent = await findAgent(pid);
  if (!agent) return { ok: false, error: 'No such live agent' };
  const ok = signalGroup(agent, 'SIGKILL');
  return { ok, action: 'kill', pid: agent.pid, name: agent.name };
}

export async function pauseAgent(pid) {
  const agent = await findAgent(pid);
  if (!agent) return { ok: false, error: 'No such live agent' };
  if (agent.paused) return { ok: true, action: 'pause', pid: agent.pid, note: 'already paused' };
  const ok = signalGroup(agent, 'SIGSTOP');
  return { ok, action: 'pause', pid: agent.pid, name: agent.name };
}

export async function resumeAgent(pid) {
  const agent = await findAgent(pid);
  if (!agent) return { ok: false, error: 'No such live agent' };
  const ok = signalGroup(agent, 'SIGCONT');
  return { ok, action: 'resume', pid: agent.pid, name: agent.name };
}

/**
 * Open a new Terminal.app window attached to this agent's session:
 *   cd <cwd> && claude --resume <sessionId>
 * Uses AppleScript on macOS. Returns an error elsewhere.
 */
export async function openTerminal(pid) {
  const agent = await findAgent(pid);
  if (!agent) return { ok: false, error: 'No such live agent' };
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'Opening a terminal is only supported on macOS' };
  }
  const cwd = agent.cwd || process.env.HOME;
  const sid = agent.sessionId;
  // Resume by session id from the right directory. Single-quote-escape for shell.
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const shellCmd = `cd ${q(cwd)} && claude --resume ${q(sid)}`;
  // Escape for embedding inside an AppleScript double-quoted string.
  const asStr = shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const script = `
    tell application "Terminal"
      activate
      do script "${asStr}"
    end tell`;
  const { err, stderr } = await run('osascript', ['-e', script], { timeout: 10000 });
  if (err) return { ok: false, error: stderr || err.message };
  return { ok: true, action: 'terminal', pid: agent.pid, sessionId: sid, cwd };
}

/* ---------------------------------------------------------------------- */
/* Dive into a cloud session: `claude --teleport <id>` pulls the remote    */
/* session down into a local terminal. Teleport must run from a checkout   */
/* of the session's repo, so we look for one under the usual dev roots.    */
/* ---------------------------------------------------------------------- */

const DEV_ROOTS = ['development', 'dev', 'code', 'projects', 'src', 'work', 'repos']
  .map((d) => path.join(process.env.HOME || '', d));
const checkoutCache = new Map(); // 'owner/repo' -> local path | null

/** Find a local git checkout whose origin points at github.com/<slug>. */
function findCheckout(slug) {
  if (!slug) return null;
  if (checkoutCache.has(slug)) return checkoutCache.get(slug);
  const needle = new RegExp('github\\.com[:/]' + slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\.git)?\\s*$', 'im');
  const found = (function walk(dirs, depth) {
    for (const dir of dirs) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      const cfg = path.join(dir, '.git', 'config');
      try {
        if (needle.test(fs.readFileSync(cfg, 'utf8'))) return dir;
      } catch {}
      if (depth > 0) {
        const sub = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
          .map((e) => path.join(dir, e.name));
        const hit = walk(sub, depth - 1);
        if (hit) return hit;
      }
    }
    return null;
  })(DEV_ROOTS, 3);
  checkoutCache.set(slug, found);
  return found;
}

function openTerminalWith(shellCmd) {
  const asStr = shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const script = `
    tell application "Terminal"
      activate
      do script "${asStr}"
    end tell`;
  return run('osascript', ['-e', script], { timeout: 10000 });
}

/**
 * Open a Terminal.app window teleported into a cloud session:
 *   cd <local checkout of the session repo> && claude --teleport <sessionId>
 * The id is validated against the live cloud session list — the dashboard
 * never shells out with an id it didn't itself observe.
 */
export async function diveCloudSession(sessionId) {
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'Opening a terminal is only supported on macOS' };
  }
  const cloud = await collectCloud();
  if (!cloud.available) return { ok: false, error: cloud.hint || 'Cloud API unavailable' };
  const sess = (cloud.sessions || []).find((s) => s.id === String(sessionId));
  if (!sess) return { ok: false, error: 'No such cloud session' };

  const checkout = findCheckout(sess.repo);
  const cwd = checkout || process.env.HOME;
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const { err, stderr } = await openTerminalWith(`cd ${q(cwd)} && claude --teleport ${q(sess.id)}`);
  if (err) return { ok: false, error: stderr || err.message };
  return {
    ok: true, action: 'dive', sessionId: sess.id, cwd,
    note: checkout ? null : (sess.repo
      ? `No local checkout of ${sess.repo} found — teleport may ask you to run it from one.`
      : null),
  };
}

export const actions = {
  stop: stopAgent,
  kill: killAgent,
  pause: pauseAgent,
  resume: resumeAgent,
  terminal: openTerminal,
};
