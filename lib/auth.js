import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_DIR, run } from './util.js';

/**
 * The user's own Claude OAuth token, read at runtime from the macOS keychain
 * item "Claude Code-credentials" (or ~/.claude/.credentials.json elsewhere).
 * Used only to call api.anthropic.com on the user's behalf; never logged or
 * returned to the client.
 */

let tokenCache = { token: null, at: 0 };
const TOKEN_TTL = 5 * 60 * 1000;

function parseToken(raw) {
  try {
    const j = JSON.parse(raw);
    return (j && j.claudeAiOauth && j.claudeAiOauth.accessToken) || j.accessToken || null;
  } catch {
    return null;
  }
}

export async function readToken() {
  if (tokenCache.token && Date.now() - tokenCache.at < TOKEN_TTL) return tokenCache.token;
  let token = null;

  if (process.platform === 'darwin') {
    const { stdout } = await run('security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 10000 });
    token = parseToken(stdout.trim());
  }
  if (!token) {
    try {
      token = parseToken(fs.readFileSync(path.join(CLAUDE_DIR, '.credentials.json'), 'utf8'));
    } catch {}
  }
  if (token) tokenCache = { token, at: Date.now() };
  return token;
}

/** Drop the cached token (e.g. after a 401 so the next poll re-reads it). */
export function invalidateToken() {
  tokenCache = { token: null, at: 0 };
}
