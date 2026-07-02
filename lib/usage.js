import { readToken, invalidateToken } from './auth.js';

/**
 * Subscription usage limits, from the same endpoint the CLI's /usage screen
 * uses: GET api.anthropic.com/api/oauth/usage. Returns the 5-hour session
 * window, the weekly window, and any model-scoped weekly windows, each as a
 * percentage of the plan limit.
 */

const BASE = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
let cacheEntry = { data: null, at: 0 };
const TTL = 60 * 1000;

function labelFor(l) {
  if (l.kind === 'session') return 'session · 5h';
  if (l.kind === 'weekly_all') return 'week · all models';
  if (l.kind === 'weekly_scoped') {
    const name = l.scope && l.scope.model && l.scope.model.display_name;
    return name ? `week · ${name.toLowerCase()}` : 'week · scoped';
  }
  return l.kind || 'limit';
}

export async function collectUsage() {
  if (cacheEntry.data && Date.now() - cacheEntry.at < TTL) return cacheEntry.data;

  let token;
  try { token = await readToken(); } catch { token = null; }
  if (!token) {
    return { available: false, reason: 'no-credentials', limits: [] };
  }

  let res, body;
  try {
    res = await fetch(BASE + '/api/oauth/usage', {
      headers: {
        authorization: `Bearer ${token}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
        accept: 'application/json',
      },
    });
    body = await res.json();
  } catch (e) {
    return { available: false, reason: 'request-failed', hint: String(e && e.message || e), limits: [] };
  }
  if (res.status === 401 || res.status === 403) {
    invalidateToken();
    return { available: false, reason: 'auth', hint: `usage API returned ${res.status}`, limits: [] };
  }
  if (!res.ok || !body) {
    return { available: false, reason: 'http-' + res.status, limits: [] };
  }

  const limits = (Array.isArray(body.limits) ? body.limits : []).map((l) => ({
    kind: l.kind,
    group: l.group,
    label: labelFor(l),
    pct: typeof l.percent === 'number' ? l.percent : null,
    severity: l.severity || 'normal',
    resetsAt: l.resets_at || null,
    active: !!l.is_active,
  }));

  const extra = body.extra_usage || {};
  const data = {
    available: true,
    limits,
    fiveHour: body.five_hour ? { pct: body.five_hour.utilization, resetsAt: body.five_hour.resets_at } : null,
    sevenDay: body.seven_day ? { pct: body.seven_day.utilization, resetsAt: body.seven_day.resets_at } : null,
    extraUsage: extra.is_enabled ? {
      enabled: true, utilization: extra.utilization, usedCredits: extra.used_credits,
      monthlyLimit: extra.monthly_limit, currency: extra.currency,
    } : { enabled: false },
    fetchedAt: Date.now(),
  };
  cacheEntry = { data, at: Date.now() };
  return data;
}
