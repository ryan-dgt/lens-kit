// What buyers looked at before they bought.
//
//   apiBuyer(u, env)                 GET /api/buyer?sid=            one buyer: everything Lens saw them do before the order
//   apiBuyerPatterns(u, env, f, t)   GET /api/buyer-patterns        new customers against existing customers, plus the buyer list
//   buyerPatterns(env, o)            the same numbers for the AI report
//   buyerPatternsMd(x)               Markdown for the AI report
//
// A "buyer" is an order Lens could tie to a visit. Their journey is every page view by the same
// browser (and by any other browser already tied to the same Shopify customer) from their previous
// order, if Lens saw one, up to this order. Nothing here holds a name or an email: the viewer adds
// those live from Shopify through /api/buyers.
import { BRAND, liveSinceText } from './brand.js';

const ID = /^[a-f0-9]{24}$/;
const MAX_BUYERS = 400;
const SEC_MIN = 2; // seconds in a section before it counts as "looked at"
const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const r1 = (x) => Math.round((x || 0) * 10) / 10;
const userTag = (vid) => 'U-' + String(vid || '').slice(0, 6).toUpperCase();
const median = (list) => {
  const a = list.filter((x) => x != null && Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
};
const inList = (list) => JSON.stringify([...new Set(list)]);
const KIND = { size: 'Size option', sub: 'Subscribe or one-off', qty: 'Quantity', rm: 'Removed from cart', faq: 'FAQ or info panel', gal: 'Photo gallery', atc: 'Add to cart', co: 'Checkout', vid: 'Played a video', rev: 'Reviews' };
const TYPE = { new: 'New customer', returning: 'Existing customer' };
// A size card's text runs into its prices ("3 Months500 g bag$64.00..."): keep the name, drop the prices.
const tidyOption = (t) => String(t || '').split(BRAND.symbol || '$')[0].replace(/([a-z])(\d)/g, '$1 $2').replace(/\s+/g, ' ').trim() || String(t || '');

function source(p) {
  const s = ((p.src || '') + ' ' + (p.med || '')).toLowerCase();
  const ref = (p.ref || '').replace(/^www\./, '');
  if (/^\d{5,}$/.test(p.content || '') || /facebook|instagram|meta|\bfb\b|\big\b/.test(s)) return 'Meta ad';
  if (/klaviyo|email/.test(s)) return 'Email';
  if (/google|gclid|cpc|pmax/.test(s)) return 'Google ad';
  if (/sms/.test(s)) return 'SMS';
  if (p.src) return p.src;
  if (/google\./.test(ref)) return 'Google search';
  if (/facebook\.|instagram\./.test(ref)) return 'Facebook or Instagram (no ad id)';
  if (ref) return ref;
  return 'Direct or unknown';
}

// Active seconds in each section of one page view. The tag counts active seconds per tenth of the
// page; each tenth is shared out by how much of it a section covers. Null = no section map for this page.
function sectionSeconds(p, lay) {
  if (!lay) return null;
  const dwell = [p.d0, p.d1, p.d2, p.d3, p.d4, p.d5, p.d6, p.d7, p.d8, p.d9].map((x) => x || 0);
  const total = dwell.reduce((a, b) => a + b, 0);
  if (!total) return null;
  const L = lay.doc_h, out = [];
  let used = 0;
  lay.secs.forEach((s, k) => {
    let att = 0;
    for (let d = 0; d < 10; d++) {
      const a = (d / 10) * L, b = ((d + 1) / 10) * L;
      att += dwell[d] * (Math.max(0, Math.min(b, s[2]) - Math.max(a, s[1])) / (b - a));
    }
    used += att;
    // A template's main section is named after the page title, which says nothing about where it is.
    const name = /__main$/.test(s[3] || '') ? 'Top of page (main section)' : s[0] || s[3] || 'Section ' + (k + 1);
    if (att > 0) out.push({ order: k + 1, name, sec: att });
  });
  if (total - used > 0.5) out.push({ order: 999, name: 'Between sections (header, footer, gaps)', sec: total - used });
  return out;
}

// orders: [{sid, label, ref, amount, currency, ts, cust}] -> one profile per order, newest first.
async function profiles(env, orders) {
  const D = env.DB;
  if (!orders.length) return [];
  const all = async (sql, ...binds) => (await D.prepare(sql).bind(...binds).all()).results;

  // Who is behind each order: the browser of the visit the order came from, plus any other browser tied to the same customer.
  const sess = await all(`SELECT sid, MAX(vid) vid, MAX(ctype) ctype, MAX(cust) cust FROM pv WHERE sid IN (SELECT value FROM json_each(?1)) GROUP BY sid`, inList(orders.map((o) => o.sid)));
  const sessOf = Object.fromEntries(sess.map((s) => [s.sid, s]));
  const custs = orders.map((o) => o.cust || (sessOf[o.sid] || {}).cust || '').filter(Boolean);
  const known = custs.length ? await all(`SELECT vid, cust FROM known WHERE cust IN (SELECT value FROM json_each(?1))`, inList(custs)) : [];
  const vidsOfCust = {};
  known.forEach((k) => (vidsOfCust[k.cust] = vidsOfCust[k.cust] || new Set()).add(k.vid));
  const people = orders.map((o) => {
    const s = sessOf[o.sid] || {}, cust = o.cust || s.cust || '';
    const vids = new Set(cust && vidsOfCust[cust] ? vidsOfCust[cust] : []);
    if (s.vid) vids.add(s.vid);
    return { o, vid: s.vid || '', cust, ctype: s.ctype || '', vids };
  });
  const allVids = [...new Set(people.flatMap((p) => [...p.vids]))];
  if (!allVids.length) return [];

  const pvs = await all(
    `SELECT id, sid, vid, n, ts, host, path, ref, src, med, camp, content, dev, browser, os, country, active, max_y, doc_h, h,
            rage, dead, errs, atc, att, cot, fcp, snap, d0, d1, d2, d3, d4, d5, d6, d7, d8, d9,
            tv, zph, zbb, zdt, zhd, bk, vsec, rv, tb, cart0
     FROM pv WHERE vid IN (SELECT value FROM json_each(?1)) ORDER BY ts LIMIT 30000`,
    inList(allVids)
  );
  const pvByVid = {};
  pvs.forEach((p) => (pvByVid[p.vid] = pvByVid[p.vid] || []).push(p));
  const sidVid = Object.fromEntries(pvs.map((p) => [p.sid, p.vid]));

  // Earlier orders by the same people, so a second order's journey starts after the first.
  const allSids = [...new Set(pvs.map((p) => p.sid))];
  const idents = [];
  for (let k = 0; k < allSids.length; k += 4000) {
    idents.push(...(await all(`SELECT sid, ts FROM ident WHERE kind = 'order' AND sid IN (SELECT value FROM json_each(?1))`, JSON.stringify(allSids.slice(k, k + 4000)))));
  }
  const orderTimesByVid = {};
  idents.forEach((i) => { const v = sidVid[i.sid]; if (v) (orderTimesByVid[v] = orderTimesByVid[v] || []).push(i.ts); });

  // Each person's journey rows.
  people.forEach((p) => {
    const before = [...p.vids].flatMap((v) => orderTimesByVid[v] || []).filter((t) => t < p.o.ts - 60000);
    const since = before.length ? Math.max(...before) : 0;
    p.rows = [...p.vids].flatMap((v) => pvByVid[v] || []).filter((r) => r.ts <= p.o.ts && r.ts > since) // pages opened after the order are not part of deciding to buy.sort((a, b) => a.ts - b.ts);
    p.since = since;
  });

  const pvIds = [...new Set(people.flatMap((p) => p.rows.map((r) => r.id)))];
  const clicks = [];
  for (let k = 0; k < pvIds.length; k += 3000) {
    clicks.push(...(await all(`SELECT pv, t, kind, txt, tag, dead, rage FROM click WHERE pv IN (SELECT value FROM json_each(?1)) ORDER BY pv, t`, JSON.stringify(pvIds.slice(k, k + 3000)))));
  }
  const clicksOf = {};
  clicks.forEach((c) => (clicksOf[c.pv] = clicksOf[c.pv] || []).push(c));

  const layouts = {};
  (await all(`SELECT host, path, dev, doc_h, secs FROM layout LIMIT 5000`)).forEach((l) => {
    try {
      const secs = JSON.parse(l.secs) || [];
      if (secs.length && l.doc_h) layouts[l.host + '|' + l.path + '|' + l.dev] = { doc_h: l.doc_h, secs };
    } catch {}
  });
  const steps = await all(`SELECT sid, step, ts FROM co WHERE sid IN (SELECT value FROM json_each(?1)) ORDER BY ts`, inList(orders.map((o) => o.sid)));
  const stepsOf = {};
  steps.forEach((s) => (stepsOf[s.sid] = stepsOf[s.sid] || []).push(s));
  const adIds = [...new Set(pvs.map((p) => p.content).filter((c) => /^\d{5,25}$/.test(c || '')))];
  const adOf = adIds.length ? Object.fromEntries((await all(`SELECT ad_id, name, adset, campaign FROM ad WHERE ad_id IN (SELECT value FROM json_each(?1))`, JSON.stringify(adIds))).map((a) => [a.ad_id, a])) : {};

  return people.map((p) => {
    const o = p.o, rows = p.rows;
    const visitNo = {};
    rows.forEach((r) => { if (!(r.sid in visitNo)) visitNo[r.sid] = Object.keys(visitNo).length + 1; });
    const pages = {}, sections = {}, faqs = {}, options = {};
    const count = { gal: 0, qty: 0, rm: 0, atc: 0, co: 0, size: 0, sub: 0, faq: 0, vid: 0, rev: 0 };
    // Signals from the newer tag (version 2 and up): only meaningful if at least one of their pages was sent by it.
    const x = { photos: 0, buy_box: 0, details: 0, title_description: 0, back_to_buy_box: 0, video_sec: 0, reviews: 0, tab_returns: 0, cart_on_arrival: 0 };
    const hasNew = rows.some((r) => r.tv >= 2);
    let active = 0, dead = 0, rage = 0, errs = 0, mapped = 0, firstAtc = null;
    const timeline = rows.map((r) => {
      active += r.active || 0; dead += r.dead || 0; rage += r.rage || 0; errs += r.errs || 0;
      x.photos += r.zph || 0; x.buy_box += r.zbb || 0; x.details += r.zdt || 0; x.title_description += r.zhd || 0; x.back_to_buy_box += r.bk || 0; x.video_sec += r.vsec || 0;
      x.reviews += r.rv || 0; x.tab_returns += r.tb || 0; x.cart_on_arrival = Math.max(x.cart_on_arrival, r.cart0 || 0);
      const scrolled = r.doc_h ? Math.min(100, Math.round((r.max_y / r.doc_h) * 100)) : null;
      const pg = (pages[r.path] = pages[r.path] || { path: r.path, views: 0, active_sec: 0, scrolled_pct: 0 });
      pg.views++; pg.active_sec += r.active || 0; pg.scrolled_pct = Math.max(pg.scrolled_pct, scrolled || 0);
      const ss = sectionSeconds(r, layouts[r.host + '|' + r.path + '|' + r.dev]);
      if (ss) {
        ss.forEach((s) => {
          const key = r.path + '|' + s.name;
          const e = (sections[key] = sections[key] || { page: r.path, section: s.name, order: s.order, sec: 0 });
          e.sec += s.sec; mapped += s.sec;
        });
      }
      const did = [];
      (clicksOf[r.id] || []).forEach((c) => {
        if (!c.kind) return;
        if (c.kind === 'faq' && /^load image \d+/i.test(c.txt || '')) c.kind = 'gal'; // gallery thumbnails recorded before the tag fix
        if (c.kind === 'size' || c.kind === 'sub') c.txt = tidyOption(c.txt);
        count[c.kind] = (count[c.kind] || 0) + 1;
        if (c.kind === 'atc' && firstAtc == null) firstAtc = c.t;
        if (c.kind === 'faq' && c.txt) {
          const f = (faqs[c.txt] = faqs[c.txt] || { question: c.txt, opens: 0, page: r.path, visit: visitNo[r.sid] });
          f.opens++;
        }
        if ((c.kind === 'size' || c.kind === 'sub') && c.txt) {
          const k = c.kind + '|' + c.txt;
          const e = (options[k] = options[k] || { kind: KIND[c.kind], option: c.txt, taps: 0 });
          e.taps++;
        }
        did.push(KIND[c.kind] + (c.txt && c.kind !== 'atc' && c.kind !== 'co' ? ': ' + c.txt : ''));
      });
      return { visit: visitNo[r.sid], sid: r.sid, when: r.ts, path: r.path, device: r.dev, active_sec: r.active || 0, scrolled_pct: scrolled, did, has_video: !!r.snap };
    });
    const first = rows[0] || {};
    const ad = adOf[first.content] || null;
    const co = stepsOf[o.sid] || [];
    const started = co.find((s) => s.step === 'started'), done = co.find((s) => s.step === 'completed');
    const secList = Object.values(sections).sort((a, b) => b.sec - a.sec).map((s) => ({ page: s.page, section: s.section, order: s.order, sec: r1(s.sec), share_pct: pct(s.sec, mapped) }));
    return {
      sid: o.sid, user: userTag(p.vid), vid: p.vid, order: o.label || o.ref, amount: o.amount, currency: o.currency, ordered_at: o.ts,
      type: p.ctype === 'new' || p.ctype === 'returning' ? p.ctype : '', type_label: TYPE[p.ctype] || 'Not labelled yet',
      journey_since_previous_order: !!p.since,
      summary: {
        visits: Object.keys(visitNo).length, page_views: rows.length, active_sec: active,
        first_seen: first.ts || null, minutes_first_seen_to_order: first.ts ? Math.max(0, Math.round((o.ts - first.ts) / 60000)) : null,
        bought_on_first_visit: Object.keys(visitNo).length <= 1,
        devices: [...new Set(rows.map((r) => r.dev))], browser: first.browser || '', country: first.country || '',
        landing_page: first.path || '', came_from: rows.length ? source(first) : '', ad: ad ? ad.name : '', ad_set: ad ? ad.adset : '', campaign: ad ? ad.campaign : (first.camp || ''),
        page_appeared_ms: first.fcp || null,
        dead_taps: dead, rage_taps: rage, script_errors: errs,
        secs_before_first_add_to_cart_tap: firstAtc == null ? null : Math.round(firstAtc / 1000),
        checkout_secs: started && done ? Math.max(0, Math.round((done.ts - started.ts) / 1000)) : null,
      },
      newer_signals: hasNew ? Object.assign(x, { video_plays: count.vid }) : null,
      counts: { faq_opens: count.faq, gallery_taps: count.gal, size_taps: count.size, subscribe_taps: count.sub, quantity_taps: count.qty, removed_from_cart: count.rm, add_to_cart_taps: count.atc, checkout_taps: count.co },
      pages: Object.values(pages).sort((a, b) => b.active_sec - a.active_sec),
      sections: secList,
      faqs: Object.values(faqs).sort((a, b) => b.opens - a.opens),
      options: Object.values(options).sort((a, b) => b.taps - a.taps),
      checkout: co.map((s) => ({ step: s.step, at: s.ts })),
      timeline,
    };
  });
}

async function ordersIn(env, from, to, dev) {
  return (
    await env.DB.prepare(
      `SELECT i.sid, GROUP_CONCAT(i.label, ', ') label, MIN(i.ref) ref, ROUND(SUM(i.amount), 2) amount, MAX(i.currency) currency, MIN(i.ts) ts, MAX(i.cust) cust
       FROM ident i WHERE i.kind = 'order' AND i.sid IN (SELECT sid FROM pv WHERE day BETWEEN ?1 AND ?2 AND (?3 = '' OR dev = ?3))
       GROUP BY i.sid ORDER BY ts DESC LIMIT ${MAX_BUYERS}`
    ).bind(from, to, dev).all()
  ).results;
}

// New customers against existing customers.
export async function buyerPatterns(env, o) {
  const dev = ['Mobile', 'Desktop', 'Tablet'].includes(o.dev) ? o.dev : '';
  const list = await profiles(env, await ordersIn(env, o.from, o.to, dev));
  const G = { new: list.filter((b) => b.type === 'new'), returning: list.filter((b) => b.type === 'returning') };
  const other = list.filter((b) => !b.type).length;
  const mins = (m) => (m == null ? null : m < 90 ? Math.round(m) + ' min' : m < 2880 ? r1(m / 60) + ' hours' : r1(m / 1440) + ' days');
  const secs = (s) => (s == null ? null : s >= 60 ? Math.floor(s / 60) + 'm ' + Math.round(s % 60) + 's' : Math.round(s) + 's');
  const share = (g, f) => (g.length ? pct(g.filter(f).length, g.length) + '%' : null);
  const avg = (g, f) => (g.length ? r1(g.reduce((a, b) => a + (f(b) || 0), 0) / g.length) : null);
  const row = (measure, f) => ({ measure, new_customers: f(G.new), existing_customers: f(G.returning) });
  const nw = (g) => g.filter((b) => b.newer_signals);
  const measures = [
    row('Buyers Lens could follow', (g) => g.length),
    row('Average order value', (g) => (g.length ? BRAND.symbol + Math.round(g.reduce((a, b) => a + (b.amount || 0), 0) / g.length) : null)),
    row('Bought on the first visit Lens saw', (g) => share(g, (b) => b.summary.bought_on_first_visit)),
    row('Visits before buying (median)', (g) => median(g.map((b) => b.summary.visits))),
    row('Pages viewed before buying (median)', (g) => median(g.map((b) => b.summary.page_views))),
    row('Active time on the site before buying (median)', (g) => secs(median(g.map((b) => b.summary.active_sec)))),
    row('First seen to order (median)', (g) => mins(median(g.map((b) => b.summary.minutes_first_seen_to_order)))),
    row('Time on the page before the first Add to cart tap (median)', (g) => secs(median(g.map((b) => b.summary.secs_before_first_add_to_cart_tap)))),
    row('Time inside checkout (median, where Lens saw both ends)', (g) => secs(median(g.map((b) => b.summary.checkout_secs)))),
    row('Opened at least one FAQ or info panel', (g) => share(g, (b) => b.counts.faq_opens > 0)),
    row('FAQ or info panels opened per buyer (average)', (g) => avg(g, (b) => b.faqs.length)),
    row('Used the photo gallery', (g) => share(g, (b) => b.counts.gallery_taps > 0)),
    row('Tapped a size option', (g) => share(g, (b) => b.counts.size_taps > 0)),
    row('Tapped subscribe or one-off', (g) => share(g, (b) => b.counts.subscribe_taps > 0)),
    row('Changed quantity', (g) => share(g, (b) => b.counts.quantity_taps > 0)),
    row('Removed an item from the cart', (g) => share(g, (b) => b.counts.removed_from_cart > 0)),
    row('Hit a dead or rage tap', (g) => share(g, (b) => b.summary.dead_taps + b.summary.rage_taps > 0)),
    // From here down: only buyers whose pages were sent by the newer tag (version 2 and up).
    row('Buyers with the newer signals', (g) => nw(g).length),
    row('Time on the photos (median)', (g) => secs(median(nw(g).map((b) => b.newer_signals.photos)))),
    row('Time on the buy box (median)', (g) => secs(median(nw(g).map((b) => b.newer_signals.buy_box)))),
    row('Time on the detail panels (median)', (g) => secs(median(nw(g).map((b) => b.newer_signals.details)))),
    row('Time on the title and description (median)', (g) => secs(median(nw(g).map((b) => b.newer_signals.title_description)))),
    row('Scrolled back up to the buy box', (g) => share(nw(g), (b) => b.newer_signals.back_to_buy_box > 0)),
    row('Played a video', (g) => share(nw(g), (b) => b.newer_signals.video_plays > 0 || b.newer_signals.video_sec > 0)),
    row('Swiped or tapped the reviews', (g) => share(nw(g), (b) => b.newer_signals.reviews > 0)),
    row('Left the tab and came back', (g) => share(nw(g), (b) => b.newer_signals.tab_returns > 0)),
    row('Arrived with items already in the cart', (g) => share(nw(g), (b) => b.newer_signals.cart_on_arrival > 0)),
  ];

  // Tables with one row per thing and a column pair per group.
  const tally = (pick) => {
    const rows = {};
    for (const t of ['new', 'returning']) {
      G[t].forEach((b) => {
        const seen = new Set();
        pick(b).forEach(([key, label, value]) => {
          const e = (rows[key] = rows[key] || { label, new: { n: 0, sum: 0 }, returning: { n: 0, sum: 0 } });
          e[t].sum += value || 0;
          if (!seen.has(key)) { e[t].n++; seen.add(key); }
        });
      });
    }
    return Object.values(rows);
  };
  const two = (e, t) => ({ buyers: e[t].n, buyers_pct: pct(e[t].n, G[t].length) });
  const sections = tally((b) => b.sections.filter((s) => s.sec >= SEC_MIN && s.order !== 999).map((s) => [s.page + '|' + s.section, { page: s.page, section: s.section }, s.sec]))
    .map((e) => ({
      page: e.label.page, section: e.label.section,
      new_buyers_pct: pct(e.new.n, G.new.length), new_avg_sec: G.new.length ? r1(e.new.sum / G.new.length) : 0,
      existing_buyers_pct: pct(e.returning.n, G.returning.length), existing_avg_sec: G.returning.length ? r1(e.returning.sum / G.returning.length) : 0,
    }))
    .sort((a, b) => b.new_avg_sec + b.existing_avg_sec - (a.new_avg_sec + a.existing_avg_sec)).slice(0, 30);
  const faqs = tally((b) => b.faqs.map((f) => [f.question, f.question, f.opens]))
    .map((e) => ({ question: e.label, new_buyers: two(e, 'new').buyers, new_buyers_pct: two(e, 'new').buyers_pct, existing_buyers: two(e, 'returning').buyers, existing_buyers_pct: two(e, 'returning').buyers_pct }))
    .sort((a, b) => b.new_buyers + b.existing_buyers - (a.new_buyers + a.existing_buyers)).slice(0, 25);
  const pages = tally((b) => b.pages.map((p) => [p.path, p.path, p.active_sec]))
    .map((e) => ({ page: e.label, new_buyers_pct: two(e, 'new').buyers_pct, new_avg_sec: G.new.length ? r1(e.new.sum / G.new.length) : 0, existing_buyers_pct: two(e, 'returning').buyers_pct, existing_avg_sec: G.returning.length ? r1(e.returning.sum / G.returning.length) : 0, n: e.new.n + e.returning.n }))
    .sort((a, b) => b.n - a.n).slice(0, 20);
  const options = tally((b) => b.options.map((x) => [x.kind + '|' + x.option, { kind: x.kind, option: x.option }, x.taps]))
    .map((e) => ({ kind: e.label.kind, option: e.label.option, new_buyers_pct: two(e, 'new').buyers_pct, existing_buyers_pct: two(e, 'returning').buyers_pct, n: e.new.n + e.returning.n }))
    .sort((a, b) => b.n - a.n).slice(0, 20);
  const sources = tally((b) => (b.summary.came_from ? [[b.summary.came_from, b.summary.came_from, 1]] : []))
    .map((e) => ({ came_from: e.label, new_buyers: e.new.n, new_buyers_pct: two(e, 'new').buyers_pct, existing_buyers: e.returning.n, existing_buyers_pct: two(e, 'returning').buyers_pct }))
    .sort((a, b) => b.new_buyers + b.existing_buyers - (a.new_buyers + a.existing_buyers)).slice(0, 12);

  return {
    range: { from: o.from, to: o.to }, device: dev || 'All devices',
    buyers: { total: list.length, new_customers: G.new.length, existing_customers: G.returning.length, not_labelled_yet: other, capped_at: list.length >= MAX_BUYERS ? MAX_BUYERS : null },
    small_sample: G.new.length < 30 || G.returning.length < 30,
    looked_at_means: `at least ${SEC_MIN} active seconds with that section in the middle of the screen`,
    measures, sections, faqs, pages, options, sources,
    // One line per buyer, for the list in the viewer and the AI report. No names here.
    list: list.map((b) => ({
      sid: b.sid, user: b.user, order: b.order, type: b.type, type_label: b.type_label, amount: b.amount, ordered_at: b.ordered_at,
      visits: b.summary.visits, page_views: b.summary.page_views, active_sec: b.summary.active_sec, came_from: b.summary.came_from, ad: b.summary.ad, device: b.summary.devices.join(', '),
      top_sections: b.sections.filter((s) => s.order !== 999).slice(0, 3).map((s) => s.section + ' (' + Math.round(s.sec) + 's)'),
      faqs: b.faqs.map((f) => f.question),
    })),
  };
}

export async function apiBuyerPatterns(u, env, from, to) {
  return json(await buyerPatterns(env, { from, to, dev: u.searchParams.get('dev') || '' }));
}

// One buyer.  GET /api/buyer?sid=<the visit the order came from>
export async function apiBuyer(u, env) {
  const sid = u.searchParams.get('sid') || '';
  if (!ID.test(sid)) return json({ error: 'bad sid' }, 400);
  const orders = (
    await env.DB.prepare(
      `SELECT sid, GROUP_CONCAT(label, ', ') label, MIN(ref) ref, ROUND(SUM(amount), 2) amount, MAX(currency) currency, MIN(ts) ts, MAX(cust) cust
       FROM ident WHERE kind = 'order' AND sid = ?1 GROUP BY sid`
    ).bind(sid).all()
  ).results;
  if (!orders.length) return json({ error: 'No order is tied to this visit.' }, 404);
  const list = await profiles(env, orders);
  if (!list.length) return json({ error: 'The visit behind this order is no longer stored.' }, 404);
  return json({ looked_at_means: `at least ${SEC_MIN} active seconds with that section in the middle of the screen`, buyer: list[0] });
}

// Markdown for the AI report.
export function buyerPatternsMd(x) {
  const o = [];
  const table = (head, rows) => {
    o.push('| ' + head.join(' | ') + ' |');
    o.push('|' + head.map(() => '---').join('|') + '|');
    rows.forEach((r) => o.push('| ' + r.map((c) => String(c == null ? '' : c).replace(/\|/g, '/')).join(' | ') + ' |'));
    o.push('');
  };
  const b = x.buyers;
  o.push('## What buyers looked at before buying: new customers against existing customers');
  o.push(
    `${b.total} orders could be tied to a visit: ${b.new_customers} new customers (their first ever order, per Shopify), ${b.existing_customers} existing customers, ${b.not_labelled_yet} not labelled yet. ` +
      'Each buyer\'s journey is every page view Lens saw from the same browser (or another browser tied to the same Shopify customer) before the order, back to their previous order if Lens saw one. ' +
      `Lens only has data from ${liveSinceText()} and only on browsers it could tie to the buyer, so earlier research and other devices are missing: "visits before buying" is a floor. ` +
      `"Looked at" a section means ${x.looked_at_means}; time per section is worked out from tenths of the page, so short sections are approximate.` +
      (x.small_sample ? ' One or both groups have fewer than 30 buyers: treat differences as leads to check, not findings.' : '')
  );
  o.push('');
  table(['Measure', 'New customers', 'Existing customers'], x.measures.map((m) => [m.measure, m.new_customers, m.existing_customers]));
  if (x.sections.length) {
    o.push('Sections buyers spent time on (average active seconds is across every buyer in the group, including those who never reached the section):');
    o.push('');
    table(['Page', 'Section', 'New: looked at it', 'New: avg sec', 'Existing: looked at it', 'Existing: avg sec'],
      x.sections.map((s) => [s.page, s.section, s.new_buyers_pct + '%', s.new_avg_sec, s.existing_buyers_pct + '%', s.existing_avg_sec]));
  }
  if (x.faqs.length) {
    o.push('FAQ and info panels buyers opened before buying:');
    o.push('');
    table(['Question or panel', 'New buyers', 'New %', 'Existing buyers', 'Existing %'], x.faqs.map((f) => [f.question, f.new_buyers, f.new_buyers_pct + '%', f.existing_buyers, f.existing_buyers_pct + '%']));
  }
  if (x.pages.length) table(['Page visited before buying', 'New: visited', 'New: avg sec', 'Existing: visited', 'Existing: avg sec'], x.pages.map((p) => [p.page, p.new_buyers_pct + '%', p.new_avg_sec, p.existing_buyers_pct + '%', p.existing_avg_sec]));
  if (x.options.length) table(['Control', 'Option tapped', 'New buyers', 'Existing buyers'], x.options.map((p) => [p.kind, p.option, p.new_buyers_pct + '%', p.existing_buyers_pct + '%']));
  if (x.sources.length) table(['Came from (first page Lens saw)', 'New buyers', 'New %', 'Existing buyers', 'Existing %'], x.sources.map((s) => [s.came_from, s.new_buyers, s.new_buyers_pct + '%', s.existing_buyers, s.existing_buyers_pct + '%']));
  if (x.list.length) {
    o.push(`Buyer by buyer (newest first${x.list.length > 40 ? ', first 40 of ' + x.list.length : ''}). User ids only: no names are in this report.`);
    o.push('');
    table(['User', 'Type', 'Order value', 'Visits', 'Pages', 'Active sec', 'Came from', 'Top sections', 'FAQs opened'],
      x.list.slice(0, 40).map((v) => [v.user, v.type_label, BRAND.symbol + v.amount, v.visits, v.page_views, v.active_sec, v.came_from + (v.ad ? ': ' + v.ad : ''), v.top_sections.join('; '), v.faqs.join('; ')]));
  }
  return o.join('\n');
}
