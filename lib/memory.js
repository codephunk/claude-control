import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_DIR, TASKS_DIR, projectDirFor, listDir, readJSON } from './util.js';

/**
 * The memory + context an agent works with:
 *   - the project's persistent memory (projects/<enc>/memory/*.md + MEMORY.md)
 *   - CLAUDE.md instructions (user-level and project-level)
 *   - the session's live task list (~/.claude/tasks/<sid>/*.json)
 * All read-only; file reads are confined to known directories.
 */

const MAX_FILE = 200 * 1024;

function readCapped(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    const content = fs.readFileSync(file, 'utf8');
    return {
      content: content.length > MAX_FILE ? content.slice(0, MAX_FILE) + '\n… (truncated)' : content,
      size: stat.size,
      mtime: stat.mtimeMs,
    };
  } catch { return null; }
}

/** Parse the frontmatter of a memory file: name, description, type. */
function frontmatter(content) {
  const m = content.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^\s*(name|description|type):\s*(.+)$/);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

export function collectMemory({ cwd, sessionId }) {
  const projDir = projectDirFor(cwd);
  const memDir = projDir ? path.join(projDir, 'memory') : null;

  // memory files
  let index = null;
  const files = [];
  if (memDir) {
    const idx = readCapped(path.join(memDir, 'MEMORY.md'));
    if (idx) index = idx.content;
    for (const f of listDir(memDir)) {
      if (!f.endsWith('.md') || f === 'MEMORY.md') continue;
      const r = readCapped(path.join(memDir, f));
      if (!r) continue;
      const fm = frontmatter(r.content);
      files.push({
        file: f,
        name: fm.name || f.replace(/\.md$/, ''),
        description: fm.description || null,
        type: fm.type || null,
        size: r.size,
        mtime: r.mtime,
      });
    }
    files.sort((a, b) => b.mtime - a.mtime);
  }

  // CLAUDE.md instruction files
  const instructions = [];
  const userMd = readCapped(path.join(CLAUDE_DIR, 'CLAUDE.md'));
  if (userMd) instructions.push({ scope: 'user', file: '~/.claude/CLAUDE.md', ...userMd });
  if (cwd) {
    for (const rel of ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md']) {
      const r = readCapped(path.join(cwd, rel));
      if (r) instructions.push({ scope: 'project', file: rel, ...r });
    }
  }

  // live task list
  const todos = [];
  if (sessionId) {
    const dir = path.join(TASKS_DIR, sessionId);
    for (const f of listDir(dir)) {
      if (!/^\d+\.json$/.test(f)) continue;
      const t = readJSON(path.join(dir, f));
      if (t && t.subject) {
        todos.push({ id: t.id || f.replace('.json', ''), subject: t.subject,
          description: t.description || null, status: t.status, active: t.activeForm || null });
      }
    }
    todos.sort((a, b) => Number(a.id) - Number(b.id));
  }

  return {
    memoryDir: memDir,
    hasMemory: !!(index || files.length),
    index,
    files,
    instructions: instructions.map(({ content, ...rest }) => rest),
    instructionContents: Object.fromEntries(instructions.map((i) => [i.scope + ':' + i.file, i.content])),
    todos,
  };
}

/** Read a single memory file by basename — confined to the project memory dir. */
export function readMemoryFile({ cwd, file }) {
  const projDir = projectDirFor(cwd);
  if (!projDir || !file) return null;
  const base = path.basename(String(file));
  if (!base.endsWith('.md')) return null;
  const full = path.join(projDir, 'memory', base);
  const r = readCapped(full);
  return r ? { file: base, ...r } : null;
}
