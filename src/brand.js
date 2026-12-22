// The brand settings and the date helpers built on them. Every "day" in Lens is a calendar day in
// the brand's time zone (brand/brand.jsonc → time_zone). brand.gen.js is written by `npm run build`.
import B from './brand.gen.js';

export const BRAND = B;
export const TZ = B.time_zone || 'UTC';
export const LOCALE = B.locale || 'en-US';

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });
// YYYY-MM-DD in the brand's time zone.
export const localDay = (ms) => dayFmt.format(new Date(ms));
// "3:05 pm" in the brand's time zone.
export const localTime = (ms) => new Intl.DateTimeFormat(LOCALE, { timeZone: TZ, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(ms));
// "Fri 20 Nov, 3:05 pm" in the brand's time zone.
export const localWhen = (ms) =>
  new Date(ms).toLocaleString(LOCALE, { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
// Short name of the zone at that moment, e.g. "AEDT" (falls back to the IANA name).
export const zoneName = (ms = Date.now()) => {
  try {
    return new Intl.DateTimeFormat(LOCALE, { timeZone: TZ, timeZoneName: 'short' }).formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName').value;
  } catch {
    return TZ;
  }
};
export const num = (n) => Math.round(n || 0).toLocaleString(LOCALE);

// Start of a local calendar day as a UTC instant (handles daylight saving).
export function dayStartUtc(day, tz = TZ) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz });
  const noon = Date.parse(day + 'T12:00:00Z');
  for (let t = noon - 36 * 3600e3; t <= noon + 36 * 3600e3; t += 900e3) {
    if (f.format(new Date(t)) === day && f.format(new Date(t - 1)) !== day) return t;
  }
  return Date.parse(day + 'T00:00:00Z');
}

// Paths that are never recorded (brand private_paths): counted, but no video, text or layout.
export const PRIVATE = new RegExp('^/(' + (B.private_paths || []).map((p) => String(p).replace(/[^\w-]/g, '')).join('|') + ')(/|$)', 'i');

// An integration is on when the brand file switches it on AND its keys are set as secrets.
export const integration = (name) => !!(B.integrations && B.integrations[name]);

// When the tag went live (ad spend before it is never counted). The wrangler var wins if set.
export const liveSince = (env) => Date.parse((env && env.LIVE_SINCE) || B.live_since || '2026-01-01T00:00:00Z');
export const liveSinceText = (env) => localWhen(liveSince(env)) + ' ' + zoneName(liveSince(env));

// The sites that may send visits: the brand's domains, plus anything in ALLOWED_ORIGINS (local dev).
export function allowedHosts(env) {
  const extra = String((env && env.ALLOWED_ORIGINS) || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const own = (B.sites || []).flatMap((h) => [h, h.startsWith('www.') ? h.slice(4) : 'www.' + h]);
  return new Set([...own, ...extra]);
}

// A page's host as shown in lists: the main store's host is left out.
export const shownHost = (h) => (String(h || '').replace(/^www\./, '') === B.main_host ? '' : h);
