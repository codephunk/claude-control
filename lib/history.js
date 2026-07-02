import fs from 'node:fs';
import path from 'node:path';
import { USAGE_DATA_DIR, SESSIONS_DIR, listDir, readJSON } from './util.js';

/**
 * Session history: what every past session did, joined from the analytics
 * Claude Code itself writes after each session:
 *   ~/.claude/usage-data/session-meta/<sid>.json  — hard numbers (duration,
 *       messages, tool counts, tokens, git commits/pushes, first prompt)
 *   ~/.claude/usage-data/facets/<sid>.json        — the retrospective (goal,
 *       outcome, satisfaction, friction, one-line summary)
 */

let cacheEntry = { data: null, at: 0 };
const TTL = 30 * 1000;

function topEntries(obj, n = 6) {
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([k, v]) => ({ name: k, count: v }));
}

export function collectHistory({ limit = 200 } = {}) {
  if (cacheEntry.data && Date.now() - cacheEntry.at < TTL) return cacheEntry.data;

  const metaDir = path.join(USAGE_DATA_DIR, 'session-meta');
  const facetsDir = path.join(USAGE_DATA_DIR, 'facets');

  const liveSids = new Set();
  for (const f of listDir(SESSIONS_DIR)) {
    const m = f.endsWith('.json') ? readJSON(path.join(SESSIONS_DIR, f)) : null;
    if (m && m.sessionId) liveSids.add(m.sessionId);
  }

  const sessions = [];
  for (const f of listDir(metaDir)) {
    if (!f.endsWith('.json')) continue;
    const meta = readJSON(path.join(metaDir, f));
    if (!meta || !meta.session_id) continue;
    const facets = readJSON(path.join(facetsDir, f)) || {};
    sessions.push({
      sid: meta.session_id,
      project: meta.project_path || null,
      start: meta.start_time || null,
      durationMin: meta.duration_minutes ?? null,
      userMsgs: meta.user_message_count ?? null,
      assistantMsgs: meta.assistant_message_count ?? null,
      gitCommits: meta.git_commits ?? 0,
      gitPushes: meta.git_pushes ?? 0,
      inputTokens: meta.input_tokens ?? null,
      outputTokens: meta.output_tokens ?? null,
      interruptions: meta.user_interruptions ?? 0,
      firstPrompt: meta.first_prompt || null,
      tools: topEntries(meta.tool_counts),
      languages: topEntries(meta.languages, 4),
      goal: facets.underlying_goal || null,
      outcome: facets.outcome || null,
      helpfulness: facets.claude_helpfulness || null,
      sessionType: facets.session_type || null,
      summary: facets.brief_summary || null,
      friction: facets.friction_detail || null,
      live: liveSids.has(meta.session_id),
    });
  }
  sessions.sort((a, b) => String(b.start || '').localeCompare(String(a.start || '')));

  const data = { sessions: sessions.slice(0, limit), total: sessions.length, ts: Date.now() };
  cacheEntry = { data, at: Date.now() };
  return data;
}
