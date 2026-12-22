// Conversion context: what happens inside checkout, which ad a visit came from (with
// Meta spend), how fast the page felt, what buyers did differently, and hesitation at the buy box.
//
//   checkoutStep(req, env)   POST /k   from the Shopify customer-events pixel (shopify-pixel.js)
//   syncAds(env)             cron: Meta ad names + spend per hour
//   insights(env, o)         the numbers, used by GET /api/insights and by the AI report

import { writeRows } from './safety.js';
import { ORDER_SIDS, BUYER_SIDS, BUYER_DAYS } from './label.js';
import { hesitationQueries, hesitationDetail, hesitationMd } from './hesitate.js';
import { BRAND, dayStartUtc, liveSince, liveSinceText, allowedHosts, integration } from './brand.js';

const ID = /^[a-f0-9]{24}$/;
const STEPS = ['started', 'contact', 'address', 'shipping', 'payment', 'completed'];
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const r1 = (x) => Math.round((x || 0) * 10) / 10;

// ---------- checkout steps ----------

export async function checkoutStep(req, env, ctx, shopifyOrder) {
  // The pixel runs in Shopify's sandboxed frame, so browsers send Origin "null". Our store origins are fine too.
  const origin = req.headers.get('origin') || '';
  let host = '';
  try { host = new URL(origin).hostname; } catch {}
  if (origin !== 'null' && !allowedHosts(env).has(host.toLowerCase())) return new Response('forbidden', { status: 403 });
  const ok = new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*' } });
  let b;
  try {
    const text = await req.text();
    if (text.length > 2000) return ok;
    b = JSON.parse(text);
  } catch {
    return ok;
  }
  if (!b || !ID.test(b.sid || '') || !STEPS.includes(b.step)) return ok;
  // Only for a visit Lens has actually seen in the last 12 hours.
  // If the database cannot answer the check, keep the step anyway: it is retried and parked like any other write.
  let seen = true;
  try {
    seen = await env.DB.prepare(`SELECT 1 FROM pv WHERE sid = ?1 AND ts > ?2 LIMIT 1`).bind(b.sid, Date.now() - 12 * 3600e3).first();
  } catch (e) {
    console.error('checkout step check failed', String(e));
  }
  if (!seen) return ok;
  ctx.waitUntil(
    writeRows(
      env,
      [[`INSERT OR IGNORE INTO co (sid, step, ts, token) VALUES (?1, ?2, ?3, ?4)`, [b.sid, b.step, Date.now(), String(b.token || '').replace(/[^\w-]/g, '').slice(0, 64)]]],
      'co-' + b.sid + '-' + b.step
    )
  );
  // A finished checkout names its order: link it straight away (this also catches buy-now and
  // Shop Pay orders that never carried the cart attribute). Shopify is asked to confirm the order is real.
  const orderId = String(b.order || '').split('/').pop().replace(/\D/g, '');
  if (b.step === 'completed' && orderId && shopifyOrder) ctx.waitUntil(shopifyOrder(env, b.sid, orderId).catch((e) => console.error('order link failed', String(e))));
  return ok;
}

// ---------- Meta: ad names and spend by local day ----------

// Meta reports an ad account in the account's own time zone (brand meta_account_time_zone).
// An hour of one of its days -> the UTC instant it starts at (handles daylight saving).
function accountHourToUtc(date, hour) {
  const [y, m, d] = date.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, hour);
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: BRAND.meta_tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false });
  const asWall = (t) => {
    const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24);
  };
  let t = wall;
  for (let i = 0; i < 3; i++) t = wall - (asWall(t) - t);
  return t;
}
const accountDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: BRAND.meta_tz }).format(new Date(ms));

// Spend is stored per ad per HOUR (the hour's start, UTC), so it can be matched to exactly the
// hours Lens was recording. Each hourly run rewrites the last few hours (Meta revises recent ones).
export async function syncAds(env, force) {
  if (!integration('meta')) return { skipped: 'Meta is switched off in the brand file' };
  if (!env.META_ACCESS_TOKEN || !env.META_AD_ACCOUNT_ID) return { skipped: 'no Meta credentials' };
  const last = await env.DB.prepare(`SELECT ts FROM state WHERE k = 'ads_sync_h'`).first();
  if (!force && last && Date.now() - last.ts < 55 * 60000) return { skipped: 'synced under an hour ago' };
  const now = Date.now();
  // First run: back to when the tag went live (at most 3 days). Later runs: the last 6 hours.
  const from = Math.floor(Math.max(last ? now - 6 * 3600e3 : liveSince(env) - 3600e3, now - 3 * 864e5) / 3600e3) * 3600e3;
  let url = `https://graph.facebook.com/v21.0/act_${env.META_AD_ACCOUNT_ID}/insights?` + new URLSearchParams({
    access_token: env.META_ACCESS_TOKEN, level: 'ad', fields: 'ad_id,ad_name,adset_name,campaign_name,spend',
    breakdowns: 'hourly_stats_aggregated_by_advertiser_time_zone', time_increment: '1', limit: '1000',
    time_range: JSON.stringify({ since: accountDay(from - 3600e3), until: accountDay(now) }),
  });
  const rows = [], names = {};
  let newest = 0;
  for (let page = 0; page < 30 && url; page++) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('Meta API ' + r.status);
    const d = await r.json();
    for (const row of d.data || []) {
      names[row.ad_id] = [row.ad_name, row.adset_name, row.campaign_name];
      const hour = accountHourToUtc(row.date_start, parseInt(String(row.hourly_stats_aggregated_by_advertiser_time_zone).slice(0, 2), 10));
      if (hour < from) continue;
      newest = Math.max(newest, hour);
      if (+row.spend > 0) rows.push([row.ad_id, hour, Math.round(+row.spend * 100) / 100]);
    }
    url = d.paging && d.paging.next;
  }
  const stmts = [env.DB.prepare(`DELETE FROM adspend_h WHERE hour >= ?1`).bind(from)];
  for (const [id, n] of Object.entries(names)) {
    stmts.push(env.DB.prepare(`INSERT INTO ad (ad_id, name, adset, campaign, ts) VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT(ad_id) DO UPDATE SET name = excluded.name, adset = excluded.adset, campaign = excluded.campaign, ts = excluded.ts`).bind(id, n[0] || '', n[1] || '', n[2] || '', now));
  }
  for (const [id, hour, spend] of rows) stmts.push(env.DB.prepare(`INSERT INTO adspend_h (ad_id, hour, spend) VALUES (?1, ?2, ?3) ON CONFLICT(ad_id, hour) DO UPDATE SET spend = excluded.spend`).bind(id, hour, spend));
  // Remember the newest hour Meta has reported, so the viewer can say how fresh the spend is.
  stmts.push(env.DB.prepare(`INSERT INTO state (k, v, ts) VALUES ('ads_sync_h', ?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v, ts = excluded.ts`).bind(String(newest), now));
  for (let k = 0; k < stmts.length; k += 50) await env.DB.batch(stmts.slice(k, k + 50));
  return { ads: Object.keys(names).length, hourly_rows: rows.length, from: new Date(from).toISOString(), newest_hour: newest ? new Date(newest).toISOString() : null };
}

// ---------- the numbers ----------

const BUYER = ORDER_SIDS; // counting purchases: the visit the order came from
const BUYER7 = BUYER_SIDS; // comparing behaviour: any visit by someone who ordered within 7 days

export async function insights(env, o) {
  const D = env.DB, { from, to } = o;
  const dev = ['Mobile', 'Desktop', 'Tablet'].includes(o.dev) ? o.dev : '';
  const w = `day BETWEEN ?1 AND ?2` + (dev ? ` AND dev = ?3` : '');
  const a = dev ? [from, to, dev] : [from, to];
  const q = (sql) => D.prepare(sql).bind(...a);

  const [funnel, ads, speed, speedBy, sizes, groups, firstAtc, pixel, ...hes] = (
    await D.batch([
      // 1. The funnel, per visit, all the way through checkout.
      q(`SELECT COUNT(*) visits, SUM(deep) past_first_screen, SUM(att) tapped_add_to_cart, SUM(atc) item_added, SUM(cot) tapped_checkout,
                SUM(s1) checkout_started, SUM(s2) contact_done, SUM(s3) shipping_done, SUM(s4) payment_entered, SUM(s5) checkout_completed, SUM(ordered) order_linked
         FROM (SELECT p.sid, MAX(p.doc_h > 0 AND p.h > 0 AND p.max_y > p.h * 1.25) deep, MAX(p.att) att, MAX(p.atc) atc, MAX(p.cot) cot,
                      p.sid IN ${BUYER} ordered FROM pv p WHERE ${w} GROUP BY p.sid) x
         LEFT JOIN (SELECT sid, MAX(step = 'started') s1, MAX(step IN ('contact', 'address')) s2, MAX(step = 'shipping') s3, MAX(step = 'payment') s4, MAX(step = 'completed') s5
                    FROM co GROUP BY sid) c ON c.sid = x.sid`),
      // 2. By Meta ad (utm_content carries the ad id on the first page of the visit).
      q(`SELECT ad, MAX(camp) camp, MAX(term) adset, COUNT(*) visits, ROUND(AVG(active), 1) avg_active, SUM(active) active_total, SUM(active < 3) bounced, SUM(deep) past_first,
                SUM(att) att, SUM(cot) cot, SUM(atc) atc, SUM(reached) reached, SUM(ordered) orders, ROUND(SUM(revenue), 2) revenue,
                SUM(ordered AND ctype = 'new') new_c, SUM(ordered AND ctype = 'returning') ret_c, ROUND(SUM(CASE WHEN ordered AND ctype = 'new' THEN revenue ELSE 0 END), 2) new_rev,
                SUM(ordered AND sub = 1) sub_o, SUM(ordered AND sub = 1 AND ctype = 'new') sub_new, SUM(ordered AND sub = 1 AND ctype = 'returning') sub_ret, SUM(ordered AND sub = 0) one_o, ROUND(SUM(CASE WHEN ordered AND sub = 1 THEN revenue ELSE 0 END), 2) sub_rev
         FROM (SELECT p.sid, MAX(p.ctype) ctype, MAX(p.atc) atc, (MAX(p.cot) > 0 OR p.sid IN (SELECT sid FROM co)) reached, MAX(CASE WHEN p.n = 1 THEN p.content END) ad, MAX(CASE WHEN p.n = 1 THEN p.camp END) camp, MAX(CASE WHEN p.n = 1 THEN p.term END) term,
                      SUM(p.active) active, MAX(p.doc_h > 0 AND p.h > 0 AND p.max_y > p.h * 1.25) deep, MAX(p.att) att, MAX(p.cot) cot,
                      p.sid IN ${BUYER} ordered, (SELECT COALESCE(SUM(amount), 0) FROM ident i WHERE i.sid = p.sid AND i.kind = 'order') revenue,
                      (SELECT MAX(sub) FROM ident i WHERE i.sid = p.sid AND i.kind = 'order') sub
               FROM pv p WHERE ${w} GROUP BY p.sid)
         WHERE ad GLOB '[0-9][0-9][0-9][0-9][0-9]*' GROUP BY ad ORDER BY visits DESC LIMIT 400`),
      // 3. Speed, bucketed by how long the first content took to appear.
      q(`SELECT CASE WHEN fcp = 0 THEN '4 not reported' WHEN fcp < 1500 THEN '1 under 1.5s' WHEN fcp < 3000 THEN '2 1.5 to 3s' ELSE '3 over 3s' END bucket,
                COUNT(*) views, SUM(active < 3) bounced, SUM(att) att, ROUND(AVG(active), 1) avg_active
         FROM pv WHERE ${w} AND n = 1 GROUP BY 1 ORDER BY 1`),
      q(`SELECT CASE WHEN browser IN ('Facebook app', 'Instagram app') THEN os || ' ' || browser ELSE os || ' browser' END who, COUNT(*) views,
                ROUND(AVG(NULLIF(fcp, 0))) fcp, ROUND(AVG(NULLIF(lcp, 0))) lcp, ROUND(AVG(NULLIF(loadt, 0))) loaded, ROUND(AVG(NULLIF(fid, 0))) first_tap_delay, SUM(fcp > 0) measured
         FROM pv WHERE ${w} AND n = 1 GROUP BY 1 HAVING SUM(fcp > 0) > 0 ORDER BY views DESC LIMIT 8`),
      // 4. Size and purchase options tapped, by their wording (the rest of hesitation is in hesitate.js, at the end of this batch).
      q(`SELECT kind, txt, COUNT(*) taps, COUNT(DISTINCT pv) views FROM click WHERE ${w} AND kind IN ('size', 'sub') AND txt != '' GROUP BY kind, txt ORDER BY views DESC LIMIT 24`),
      // 5. Buyers versus non-buyers, per visit. ("+c.kind" makes SQLite find a page view's taps by the page view,
      //    not by walking every tap of that kind once per page view. Keep the plus sign; `npm test` checks it.)
      q(`SELECT ordered, COUNT(*) visits, ROUND(AVG(pages), 2) pages, ROUND(AVG(active), 1) active, SUM(deep) past_first, SUM(att) att, SUM(cot) cot,
                SUM(faq) opened_faq, SUM(gal) used_gallery, SUM(sub) touched_subscribe, SUM(size) changed_size
         FROM (SELECT p.sid, p.sid IN ${BUYER7} ordered, COUNT(*) pages, SUM(p.active) active, MAX(p.doc_h > 0 AND p.h > 0 AND p.max_y > p.h * 1.25) deep, MAX(p.att) att, MAX(p.cot) cot,
                      EXISTS (SELECT 1 FROM click c WHERE c.pv = p.id AND +c.kind = 'faq') faq, EXISTS (SELECT 1 FROM click c WHERE c.pv = p.id AND +c.kind = 'gal') gal,
                      EXISTS (SELECT 1 FROM click c WHERE c.pv = p.id AND +c.kind = 'sub') sub, EXISTS (SELECT 1 FROM click c WHERE c.pv = p.id AND +c.kind = 'size') size
               FROM pv p WHERE ${w} GROUP BY p.sid) GROUP BY ordered`),
      q(`SELECT p.sid IN ${BUYER7} ordered, COUNT(*) views, ROUND(AVG(m) / 1000.0, 1) secs_to_first_add_to_cart_tap
         FROM (SELECT pv, MIN(t) m FROM click WHERE ${w} AND kind = 'atc' GROUP BY pv) c JOIN pv p ON p.id = c.pv GROUP BY 1`),
      D.prepare(`SELECT COUNT(*) n, MAX(ts) last FROM co WHERE ts > ?1`).bind(Date.now() - 7 * 864e5),
      // 6. Hesitation at the buy box: what happened after each kind of tap (hesitate.js).
      ...hesitationQueries(q, w),
    ])
  ).map((r) => r.results);

  // Ad names and spend for the same stretch of time as the visits.
  const spendFrom = Math.max(dayStartUtc(from), liveSince(env));
  const spendTo = dayStartUtc(to) + 25 * 3600e3;
  const synced = await D.prepare(`SELECT v, ts FROM state WHERE k = 'ads_sync_h'`).first();
  // Every ad that spent in that window is listed, including ads whose clicks never became a visit
  // Lens could see: leaving them out would understate spend for the ad set and the campaign.
  const spends = (
    await D.prepare(
      `SELECT ad_id, SUM(CASE WHEN hour >= ?1 THEN spend ELSE spend * (hour + 3600000 - ?1) / 3600000.0 END) spend
       FROM adspend_h WHERE hour + 3600000 > ?1 AND hour < ?2 GROUP BY ad_id`
    ).bind(spendFrom, spendTo).all()
  ).results.filter((x) => x.spend > 0.005);
  const have = new Set(ads.map((x) => x.ad));
  for (const sp of spends) if (!have.has(sp.ad_id)) ads.push({ ad: sp.ad_id, camp: '', adset: '', visits: 0, avg_active: 0, active_total: 0, bounced: 0, past_first: 0, att: 0, cot: 0, atc: 0, reached: 0, orders: 0, revenue: 0, new_c: 0, ret_c: 0, new_rev: 0, sub_o: 0, sub_new: 0, sub_ret: 0, one_o: 0, sub_rev: 0 });
  const names = ads.length
    ? (await D.prepare(`SELECT ad_id, name, adset, campaign FROM ad WHERE ad_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ads.map((x) => x.ad))).all()).results
    : [];
  const nameOf = Object.fromEntries(names.map((n) => [n.ad_id, n])), spendOf = Object.fromEntries(spends.map((s) => [s.ad_id, s.spend]));

  const f = funnel[0] || {}, v = f.visits || 0;
  const pixelOn = (pixel[0] && pixel[0].n) > 0;
  const step = (name, n, prev) => ({ step: name, visits: n || 0, of_all_visits_pct: pct(n, v), of_previous_step_pct: prev == null ? null : Math.min(100, pct(n, prev)) });
  const steps = [
    step('Visited', v, null),
    step('Scrolled past the first screen', f.past_first_screen, v),
    step('Tapped Add to cart', f.tapped_add_to_cart, v),
    step('Item actually added', f.item_added, f.tapped_add_to_cart),
    step('Tapped Checkout', f.tapped_checkout, f.item_added),
  ];
  if (pixelOn) {
    steps.push(step('Checkout page opened', f.checkout_started, f.tapped_checkout), step('Contact and address entered', f.contact_done, f.checkout_started),
      step('Shipping chosen', f.shipping_done, f.contact_done), step('Payment details entered', f.payment_entered, f.shipping_done), step('Order completed', f.checkout_completed, f.payment_entered));
  } else {
    steps.push(step('Order linked to the visit', f.order_linked, f.tapped_checkout));
  }

  const grp = (b) => groups.find((g) => g.ordered === b) || {};
  const detail = hesitationDetail(hes, { options: sizes, visits: (grp(1).visits || 0) + (grp(0).visits || 0), buyers: grp(1).visits || 0 });
  const row = (name, key, isPct) => {
    const B = grp(1), N = grp(0);
    return { measure: name, buyers: isPct ? pct(B[key], B.visits) + '%' : (B[key] ?? 0), non_buyers: isPct ? pct(N[key], N.visits) + '%' : (N[key] ?? 0) };
  };
  const fa = (b) => (firstAtc.find((x) => x.ordered === b) || {}).secs_to_first_add_to_cart_tap ?? null;

  return {
    range: { from, to }, device: dev || 'All devices',
    checkout_pixel_connected: pixelOn,
    // Spend only counts from here (never before Lens went live) up to the newest hour Meta has reported.
    spend_window: { from: new Date(spendFrom).toISOString(), newest_hour_from_meta: synced && +synced.v ? new Date(+synced.v + 3600e3).toISOString() : null, last_synced: synced ? new Date(synced.ts).toISOString() : null },
    funnel: steps,
    ads: ads.map((x) => {
      const n = nameOf[x.ad] || {}, sp = spendOf[x.ad];
      return {
        ad_id: x.ad, ad: n.name || '(name not synced)', ad_set: n.adset || x.adset || '', campaign: n.campaign || x.camp || '',
        visits: x.visits, bounced_pct: pct(x.bounced, x.visits), past_first_screen_pct: pct(x.past_first, x.visits), avg_active_sec: x.avg_active,
        tapped_add_to_cart_pct: pct(x.att, x.visits), tapped_checkout_pct: pct(x.cot, x.visits), orders: x.orders, linked_revenue: x.revenue,
        add_to_carts: x.atc || 0, checkout_reached: x.reached || 0, purchases: x.orders || 0, revenue: x.revenue || 0, conversion_rate_pct: pct(x.orders, x.visits),
        cost_per_purchase: sp && x.orders ? Math.round((sp / x.orders) * 100) / 100 : null,
        // Shopify's own split: new = this was the customer's first order, existing = they had ordered before.
        new_customers: x.new_c || 0, existing_customers: x.ret_c || 0, new_customer_revenue: x.new_rev || 0,
        cost_per_new_customer: sp && x.new_c ? Math.round((sp / x.new_c) * 100) / 100 : null,
        // Subscription or one-off: an order with any line on a Shopify selling plan is a new subscription (membership).
        new_subscriptions: x.sub_o || 0, new_subscriptions_new_customers: x.sub_new || 0, new_subscriptions_existing_customers: x.sub_ret || 0, one_off_purchases: x.one_o || 0, subscription_revenue: x.sub_rev || 0,
        spend: sp == null ? null : Math.round(sp * 100) / 100, cost_per_visit: sp && x.visits ? Math.round((sp / x.visits) * 100) / 100 : null,
        // raw counts, so the viewer can total and regroup whatever is filtered
        n: { bounced: x.bounced || 0, past_first: x.past_first || 0, add_to_cart: x.atc || 0, checkout: x.reached || 0, active: x.active_total || 0 },
      };
    }),
    speed: {
      by_first_paint: speed.map((s) => ({ page_appeared_after: s.bucket.slice(2), landing_views: s.views, bounced_pct: pct(s.bounced, s.views), tapped_add_to_cart_pct: pct(s.att, s.views), avg_active_sec: s.avg_active })),
      by_browser: speedBy.map((s) => ({ browser: s.who, landing_views: s.views, measured: s.measured, page_appeared_ms: s.fcp, main_content_ms: s.lcp, fully_loaded_ms: s.loaded, first_tap_delay_ms: s.first_tap_delay })),
    },
    // The first three are the plain counts older readers of this answer expect; hesitation_detail is the full picture.
    hesitation: detail.actions.map((k) => ({ action: k.action, taps: k.taps, page_views: k.page_views, of_which_buyers: k.bought })),
    faq_opened: detail.questions.slice(0, 15).map((x) => ({ question: x.question, opens: x.opens, page_views: x.page_views, of_which_buyers: x.bought })),
    options_tapped: sizes.slice(0, 10).map((x) => ({ option: x.txt, taps: x.taps, page_views: x.views })),
    hesitation_detail: detail,
    buyers_vs_non_buyers: {
      buyer_means: `a visit by someone who ordered within ${BUYER_DAYS} days of it (same browser, or a browser tied to the same Shopify customer)`,
      buyers: grp(1).visits || 0, non_buyers: grp(0).visits || 0,
      rows: [
        row('Pages per visit', 'pages'), row('Active seconds per visit', 'active'), row('Scrolled past the first screen', 'past_first', true),
        row('Tapped Add to cart', 'att', true), row('Tapped Checkout', 'cot', true), row('Opened an FAQ or info panel', 'opened_faq', true),
        row('Used the photo gallery', 'used_gallery', true), row('Tapped subscribe or one-off', 'touched_subscribe', true), row('Tapped a size option', 'changed_size', true),
        { measure: 'Seconds on the page before the first Add to cart tap', buyers: fa(1), non_buyers: fa(0) },
      ],
    },
  };
}

// Markdown for the AI report.
export function insightsMd(x) {
  const o = [];
  const table = (head, rows) => {
    o.push('| ' + head.join(' | ') + ' |');
    o.push('|' + head.map(() => '---').join('|') + '|');
    rows.forEach((r) => o.push('| ' + r.map((c) => String(c == null ? '' : c).replace(/\|/g, '/')).join(' | ') + ' |'));
    o.push('');
  };
  o.push('## Funnel, visit by visit');
  o.push(x.checkout_pixel_connected
    ? 'Checkout steps come from the Shopify checkout pixel. "Of previous step" is the share that made it from the step above.'
    : 'The Shopify checkout pixel is not sending yet, so nothing is known between the Checkout tap and the order.');
  o.push('');
  table(['Step', 'Visits', 'Of all visits', 'Of previous step'], x.funnel.map((s) => [s.step, s.visits, s.of_all_visits_pct + '%', s.of_previous_step_pct == null ? '' : s.of_previous_step_pct + '%']));

  o.push('## Buyers versus non-buyers');
  o.push(`A buyer visit is ${x.buyers_vs_non_buyers.buyer_means}; visits from the last 7 days can still become one. ${x.buyers_vs_non_buyers.buyers} buyer visits, ${x.buyers_vs_non_buyers.non_buyers} others.` + (x.buyers_vs_non_buyers.buyers < 30 ? ' Fewer than 30 buyers: read the buyers column as anecdote.' : ''));
  o.push('');
  table(['Measure', 'Buyers', 'Non-buyers'], x.buyers_vs_non_buyers.rows.map((r) => [r.measure, r.buyers, r.non_buyers]));

  o.push('## By Meta ad');
  o.push('Each visit is credited to the ad id on its first page. Add to carts = an item was actually added. Checkout reached = the checkout page opened (or, before the checkout pixel was connected, the Checkout button was tapped). Purchases and revenue = orders tied to that visit, so they understate Meta\'s and Shopify\'s totals. New customers / existing customers = Shopify\'s own split of those purchases: new means it was the customer\'s first ever order. One-off / new subscriptions = the same purchases split by what was bought: an order with any subscription line (a new membership) counts as a new subscription, and new subscriptions are split again by new and existing customer. Conversion rate = purchases / visits. Spend is Meta\'s, hour by hour, counted only for the hours Lens was recording inside this date range (never before the tag went live, ' + liveSinceText() + '), so it lines up with the visits. The newest hour or two may not be in yet. Linked revenue only counts orders tied to a recording, so it understates.');
  o.push('');
  if (x.ads.length > 25) { o.push(`Top 25 of ${x.ads.length} ads by visits.`); o.push(''); }
  if (x.ads.length) table(['Ad', 'Ad set', 'Campaign', 'Visits', 'Bounced (under 3s active)', 'Past first screen', 'Avg active sec', 'Add to carts', 'Checkout reached', 'Purchases', 'One-off', 'New subscriptions', 'New subs from new customers', 'New subs from existing customers', 'New customers', 'Existing customers', 'Conversion rate', 'Revenue', 'Spend', 'Cost per purchase', 'Cost per new customer'],
    x.ads.slice(0, 25).map((a) => [a.ad, a.ad_set, a.campaign, a.visits, a.bounced_pct + '%', a.past_first_screen_pct + '%', a.avg_active_sec, a.add_to_carts, a.checkout_reached, a.purchases, a.one_off_purchases, a.new_subscriptions, a.new_subscriptions_new_customers, a.new_subscriptions_existing_customers, a.new_customers, a.existing_customers, a.conversion_rate_pct + '%', BRAND.symbol + a.revenue, a.spend == null ? '' : BRAND.symbol + a.spend, a.cost_per_purchase == null ? '' : BRAND.symbol + a.cost_per_purchase, a.cost_per_new_customer == null ? '' : BRAND.symbol + a.cost_per_new_customer]));
  else { o.push('No visits with a Meta ad id in this range.'); o.push(''); }

  o.push('## Speed as the visitor felt it');
  o.push('Landing page views only. "Page appeared" is the first content painted. iPhones do not report the main-content time or the first-tap delay.');
  o.push('');
  table(['Page appeared after', 'Landing views', 'Bounced', 'Tapped Add to cart', 'Avg active sec'], x.speed.by_first_paint.map((s) => [s.page_appeared_after, s.landing_views, s.bounced_pct + '%', s.tapped_add_to_cart_pct + '%', s.avg_active_sec]));
  if (x.speed.by_browser.length) table(['Browser', 'Landing views', 'Page appeared (ms)', 'Main content (ms)', 'Fully loaded (ms)', 'First tap delay (ms)'], x.speed.by_browser.map((s) => [s.browser, s.landing_views, s.page_appeared_ms, s.main_content_ms, s.fully_loaded_ms, s.first_tap_delay_ms]));

  hesitationMd(x.hesitation_detail, table, o);
  if (x.options_tapped.length) { o.push('### Size and purchase options tapped, by their wording'); o.push(''); table(['Option', 'Taps', 'Page views'], x.options_tapped.map((s) => [s.option, s.taps, s.page_views])); }
  return o.join('\n');
}
