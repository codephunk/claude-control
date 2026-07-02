/**
 * Model pricing for cost observability.
 *
 * USD per million tokens, list price, standard (≤200K) tier. Cache write is
 * 1.25× input (5-minute TTL), cache read is 0.1× input. These are list-price
 * estimates so you can compare agents and watch spend trends — not an exact
 * invoice (long-context premiums and 1h-TTL cache writes aren't modeled).
 */
const RATES = {
  fable:  { input: 10, output: 50, cacheWrite: 12.5,  cacheRead: 1.0 },
  opus:   { input: 5,  output: 25, cacheWrite: 6.25,  cacheRead: 0.5 },
  sonnet: { input: 3,  output: 15, cacheWrite: 3.75,  cacheRead: 0.3 },
  haiku:  { input: 1,  output: 5,  cacheWrite: 1.25,  cacheRead: 0.1 },
};

export function rateFor(model) {
  const m = (model || '').toLowerCase();
  if (m.includes('fable') || m.includes('mythos')) return RATES.fable;
  if (m.includes('opus')) return RATES.opus;
  if (m.includes('sonnet')) return RATES.sonnet;
  if (m.includes('haiku')) return RATES.haiku;
  return RATES.opus; // sensible default
}

/** Estimated USD for a token bundle {input,output,cacheCreate,cacheRead}. */
export function costOf(tok, model) {
  if (!tok) return 0;
  const r = rateFor(model);
  return (
    (tok.input || 0) * r.input +
    (tok.output || 0) * r.output +
    (tok.cacheCreate || 0) * r.cacheWrite +
    (tok.cacheRead || 0) * r.cacheRead
  ) / 1e6;
}

/** Compact USD formatting that keeps small amounts legible. */
export function fmtUSD(n) {
  n = n || 0;
  if (n >= 100) return '$' + n.toFixed(0);
  if (n >= 1) return '$' + n.toFixed(2);
  if (n >= 0.01) return '$' + n.toFixed(3);
  return n > 0 ? '$' + n.toFixed(4) : '$0';
}
