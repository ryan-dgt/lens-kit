// Reads and checks the brand file. Used by build.mjs (lenient: warns) and brand-check.mjs (strict).
// Which file: $LENS_BRAND if set (a path), else brand/brand.jsonc.
import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const brandPath = () => path.resolve(ROOT, process.env.LENS_BRAND || 'brand/brand.jsonc');

// JSON with // and /* */ comments. Comments inside strings are left alone.
export function stripComments(s) {
  let out = '', i = 0, inStr = false;
  while (i < s.length) {
    const c = s[i], n = s[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') { out += n; i += 2; continue; }
      if (c === '"') inStr = false;
      i++;
    } else if (c === '"') { inStr = true; out += c; i++; }
    else if (c === '/' && n === '/') { while (i < s.length && s[i] !== '\n') i++; }
    else if (c === '/' && n === '*') { i = s.indexOf('*/', i + 2); i = i < 0 ? s.length : i + 2; }
    else { out += c; i++; }
  }
  return out.replace(/,(\s*[}\]])/g, '$1'); // forgive a trailing comma
}

export function loadBrand(file = brandPath()) {
  const raw = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(stripComments(raw));
  } catch (e) {
    throw new Error(`${path.relative(ROOT, file)} is not valid JSON (after comments are removed): ${e.message}`);
  }
}

const DEFAULT_PRIVATE = ['account', 'tools', 'apps', 'a', 'community', 'challenge', 'password', 'checkout', 'checkouts', 'orders',
  'customer_authentication', 'services', 'wallets', 'gift_cards', 'invoices'];
const SELECTOR_KEYS = ['gallery', 'buy_box', 'details', 'title', 'reviews', 'cart_count', 'subscribe', 'size'];
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/i;

// Returns { problems: [..], warnings: [..] }. Placeholders count as problems.
export function checkBrand(b) {
  const problems = [], warnings = [];
  const fill = (v) => typeof v === 'string' && /\[FILL IN/i.test(v);
  const walk = (v, at) => {
    if (fill(v)) problems.push(`${at} still says "${v}"`);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
    else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => walk(x, at ? `${at}.${k}` : k));
  };
  walk(b, '');
  const need = (k, ok, why) => { if (!fill(b[k]) && !ok(b[k])) problems.push(`${k}: ${why}`); };
  need('brand_name', (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 60, 'a name of 1 to 60 characters');
  need('about_site', (v) => typeof v === 'string' && v.length <= 600, 'one sentence, 600 characters at most');
  need('lens_domain', (v) => typeof v === 'string' && HOST.test(v), 'a hostname like lens.yourstore.com (no https://, no slash)');
  if (!Array.isArray(b.site_domains) || !b.site_domains.length) problems.push('site_domains: list at least one hostname');
  else b.site_domains.forEach((h, i) => { if (!fill(h) && !HOST.test(h)) problems.push(`site_domains[${i}]: "${h}" is not a hostname (no https://, no slash)`); });
  if (b.stores !== undefined && !Array.isArray(b.stores)) problems.push('stores: a list, or [] for one store');
  const siteHosts = Array.isArray(b.site_domains) ? b.site_domains.map(host) : [];
  (Array.isArray(b.stores) ? b.stores : []).forEach((s, i) => {
    if (!s || typeof s.name !== 'string' || !s.name.trim()) problems.push(`stores[${i}].name: a short name`);
    if (!s || !siteHosts.includes(host(s.domain))) problems.push(`stores[${i}].domain: must be one of site_domains`);
  });
  for (const k of ['time_zone', 'meta_account_time_zone']) {
    try { new Intl.DateTimeFormat('en', { timeZone: b[k] }); } catch { problems.push(`${k}: "${b[k]}" is not an IANA time zone (e.g. Australia/Sydney)`); }
  }
  try { new Intl.NumberFormat(b.locale); } catch { problems.push(`locale: "${b.locale}" is not a locale (e.g. en-AU)`); }
  if (!/^[A-Z]{3}$/.test(b.currency || '')) problems.push('currency: a 3-letter code like AUD');
  if (typeof b.currency_symbol !== 'string' || b.currency_symbol.length > 4) problems.push('currency_symbol: e.g. "$" or "£"');
  if (!Number.isFinite(Date.parse(b.live_since || ''))) problems.push('live_since: an ISO date-time like 2026-03-01T00:00:00Z');
  if (!Array.isArray(b.private_paths)) problems.push('private_paths: a list');
  else {
    b.private_paths.forEach((p, i) => { if (!/^[\w-]+$/.test(p)) problems.push(`private_paths[${i}]: "${p}" must be one path part, letters, digits, - or _ (no slashes)`); });
    const gone = DEFAULT_PRIVATE.filter((p) => !b.private_paths.includes(p));
    if (gone.length) problems.push(`private_paths: never remove the defaults; missing ${gone.join(', ')}`);
  }
  const s = b.selectors || {};
  for (const k of SELECTOR_KEYS) if (typeof s[k] !== 'string' || !s[k].trim()) problems.push(`selectors.${k}: a CSS selector`);
  try { new RegExp(b.size_text, 'i'); } catch { problems.push('size_text: not a valid regular expression'); }
  if (!Array.isArray(b.sizes) || b.sizes.length > 8) problems.push('sizes: a list (biggest first) of at most 8, or []');
  else b.sizes.forEach((z, i) => {
    if (!z || typeof z.name !== 'string' || !z.name.trim()) problems.push(`sizes[${i}].name: a short name`);
    if (!z || !Array.isArray(z.match) || !z.match.length || z.match.some((m) => typeof m !== 'string' || m.trim().length < 2)) problems.push(`sizes[${i}].match: a list of words that appear on that size's button`);
  });
  if (typeof b.reveal_selectors !== 'string') problems.push('reveal_selectors: a CSS selector (may be "")');
  const ig = b.integrations || {};
  for (const k of ['shopify', 'subscriptions', 'klaviyo', 'meta']) if (typeof ig[k] !== 'boolean') problems.push(`integrations.${k}: true or false`);
  if (ig.subscriptions && !ig.shopify) problems.push('integrations.subscriptions needs integrations.shopify on (subscriptions are read from Shopify orders)');
  if (ig.klaviyo && !ig.shopify) warnings.push('integrations.klaviyo without shopify: Klaviyo visitors are recognised, but never matched to customers or orders');
  const cf = b.cloudflare || {};
  if (!fill(cf.account_id) && !/^[a-f0-9]{32}$/.test(cf.account_id || '')) problems.push('cloudflare.account_id: 32 hex characters');
  for (const k of ['worker_name', 'd1_database_name', 'r2_bucket']) if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(cf[k] || '')) problems.push(`cloudflare.${k}: lower case letters, digits and -`);
  if (!fill(cf.d1_database_id) && !/^[0-9a-f-]{36}$/.test(cf.d1_database_id || '')) problems.push('cloudflare.d1_database_id: the uuid printed by `npx wrangler d1 create`');
  const l = b.limits || {};
  for (const k of ['retain_days', 'max_daily_mb', 'max_daily_views']) if (!(Number.isInteger(l[k]) && l[k] > 0)) problems.push(`limits.${k}: a whole number above 0`);
  if (l.retain_days > 90) warnings.push('limits.retain_days over 90: D1 grows by about 175,000 rows a day at 10,000 page views; check the README costs section');
  if (!fill(b.lens_domain) && Array.isArray(b.site_domains) && !b.site_domains.some((h) => b.lens_domain.endsWith('.' + h.replace(/^www\./, ''))))
    warnings.push('lens_domain is not a subdomain of any site_domains entry: the tag will be third-party, and Safari and ad blockers block more of it');
  return { problems, warnings };
}

const PLACEHOLDER = (v) => typeof v === 'string' && /\[FILL IN/i.test(v);
const host = (h) => String(h || '').toLowerCase().replace(/^www\./, '');

// What the Worker and the viewer need. Placeholders become harmless stand-ins so a half-filled
// file still builds and runs locally.
export function derive(b) {
  const sites = (b.site_domains || []).filter((h) => !PLACEHOLDER(h)).map((h) => h.toLowerCase());
  const ig = b.integrations || {};
  return {
    name: PLACEHOLDER(b.brand_name) ? 'Your store' : b.brand_name,
    about: PLACEHOLDER(b.about_site) ? '' : b.about_site || '',
    lens_domain: PLACEHOLDER(b.lens_domain) ? '' : b.lens_domain,
    sites,
    main_host: host(sites[0] || ''),
    stores: (Array.isArray(b.stores) ? b.stores : []).map((s) => ({ name: String(s.name || ''), host: host(s.domain) })), // hosts are saved without www.
    time_zone: b.time_zone || 'UTC',
    locale: b.locale || 'en-US',
    currency: b.currency || 'USD',
    symbol: b.currency_symbol ?? '$',
    live_since: b.live_since || '2026-01-01T00:00:00Z',
    private_paths: Array.isArray(b.private_paths) ? b.private_paths : DEFAULT_PRIVATE,
    selectors: b.selectors || {},
    size_text: b.size_text || '\\d\\s?(ml|g|oz)\\b',
    sizes: Array.isArray(b.sizes) ? b.sizes.slice(0, 8).map((z) => ({ name: String(z.name || ''), match: (z.match || []).map(String) })) : [],
    reveal: b.reveal_selectors || '',
    integrations: { shopify: !!ig.shopify, subscriptions: !!(ig.subscriptions && ig.shopify), klaviyo: !!ig.klaviyo, meta: !!ig.meta },
    meta_tz: b.meta_account_time_zone || 'America/Los_Angeles',
    limits: { retain_days: 30, max_daily_mb: 12000, max_daily_views: 120000, ...(b.limits || {}) },
    cloudflare: b.cloudflare || {},
  };
}
