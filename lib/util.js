import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';

export const HOME = os.homedir();
export const CLAUDE_DIR = path.join(HOME, '.claude');
export const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
export const JOBS_DIR = path.join(CLAUDE_DIR, 'jobs');
export const TASKS_DIR = path.join(CLAUDE_DIR, 'tasks');
export const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
export const SETTINGS_FILE = path.join(CLAUDE_DIR, 'settings.json');
export const USAGE_DATA_DIR = path.join(CLAUDE_DIR, 'usage-data');
export const HISTORY_FILE = path.join(CLAUDE_DIR, 'history.jsonl');

/** Encode a working directory the way ~/.claude/projects does: / and . -> - */
export function projectDirFor(cwd) {
  if (!cwd) return null;
  return path.join(PROJECTS_DIR, String(cwd).replace(/[/.]/g, '-'));
}

/** Context window size for a model id ("[1m]" suffix or 1M-native models). */
export function contextLimitFor(model) {
  const m = (model || '').toLowerCase();
  if (/\[1m\]/.test(m)) return 1_000_000;
  if (m.includes('fable') || m.includes('mythos')) return 1_000_000;
  return 200_000;
}

/** Read + parse a JSON file, returning `fallback` on any error. */
export function readJSON(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** List directory entries, returning [] on error. */
export function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** Is a process alive? (signal 0 probes without affecting it). */
export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means it exists but we can't signal it — still alive.
    return e.code === 'EPERM';
  }
}

/** Promisified execFile with a hard timeout and captured stdout. */
export function run(cmd, args, { timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

/** Human-readable token counts: 12_345 -> "12.3k", 2_400_000 -> "2.40M". */
export function fmtTokens(n) {
  n = n || 0;
  if (n < 1000) return String(n);
  if (n < 1_000_000) return (n / 1000).toFixed(n < 10_000 ? 1 : 0) + 'k';
  return (n / 1_000_000).toFixed(2) + 'M';
}

/** Resolve the model + effort defaults from settings.json. */
export function readDefaults() {
  const s = readJSON(SETTINGS_FILE, {}) || {};
  return {
    model: s.model || null,
    effort: s.effortLevel || s.effort || null,
  };
}

/** Find the transcript .jsonl for a sessionId across all project dirs. */
const transcriptCache = new Map(); // sessionId -> resolved path
export function findTranscript(sessionId) {
  if (!sessionId) return null;
  const cached = transcriptCache.get(sessionId);
  if (cached && fs.existsSync(cached)) return cached;
  for (const proj of listDir(PROJECTS_DIR)) {
    const candidate = path.join(PROJECTS_DIR, proj, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) {
      transcriptCache.set(sessionId, candidate);
      return candidate;
    }
  }
  return null;
}

/** Pretty model label, e.g. "claude-opus-4-8[1m]" -> "Opus 4.8 (1M)". */
export function modelLabel(model) {
  if (!model) return null;
  let m = model;
  const oneM = /\[1m\]/i.test(m);
  m = m.replace(/\[1m\]/i, '').replace(/^claude-/, '');
  const map = [
    [/opus-4-8/, 'Opus 4.8'],
    [/opus-4-7/, 'Opus 4.7'],
    [/opus-4-6/, 'Opus 4.6'],
    [/opus-4/, 'Opus 4'],
    [/sonnet-4-6/, 'Sonnet 4.6'],
    [/sonnet-4/, 'Sonnet 4'],
    [/haiku-4-5/, 'Haiku 4.5'],
    [/haiku/, 'Haiku'],
    [/fable-5/, 'Fable 5'],
  ];
  let label = m;
  for (const [re, name] of map) {
    if (re.test(m)) { label = name; break; }
  }
  return label + (oneM ? ' (1M)' : '');
}
