// What predicts a purchase: for each thing a visitor can do, how often visits that did
// it ended in a purchase against visits that did not.
//
//   apiPredict(u, env, from, to)   GET /api/predict?from=&to=[&dev=]
//   predict(env, o)                the same numbers, for the AI report
//   predictData / predictFrom      the two halves of predict: fetch once, then shape per traffic source
//   predictMd(x)                   Markdown for the AI report
//
// Prospects only: visits by people who were already customers are left out, because they buy
// whatever the page does and would make every behaviour look good. A purchase = the same person
// ordered within 7 days (label.js). This is a table of patterns, not causes: see the notes it carries.

import { BUYER_SIDS, BUYER_DAYS } from './label.js';

const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const MIN_VISITS = 30; // each side needs this many visits ...
const MIN_BUYERS = 5; // ... and the two sides this many buyers between them, or the row is "too few to say"

// "+c.kind": look a page view's taps up by the page view, never by walking every tap of that kind per page view.
const tapped = (k) => `MAX(EXISTS (SELECT 1 FROM click c WHERE c.pv = p.id AND +c.kind = '${k}'))`;
// One column per visit. v2 = only visits sent by the newer tag carry it, so only those are compared.
const COLS = {
  active: `SUM(p.active)`,
  pages: `COUNT(*)`,
  deep: `MAX(p.doc_h > 0 AND p.h > 0 AND p.max_y > p.h * 1.25)`,
  half: `MAX(p.doc_h > 0 AND p.max_y >= p.doc_h * 0.5)`,
  att: `MAX(p.att)`,
  faq: tapped('faq'), gal: tapped('gal'), size: tapped('size'), sub: tapped('sub'), qty: tapped('qty'), vid: tapped('vid'),
  friction: `MAX(p.dead + p.rage > 0)`,
  zph: `SUM(p.zph)`, zbb: `SUM(p.zbb)`, zdt: `SUM(p.zdt)`, zhd: `SUM(p.zhd)`, bk: `SUM(p.bk)`, vsec: `SUM(p.vsec)`, rv: `SUM(p.rv)`, tb: `SUM(p.tb)`,
  cart0: `MAX(COALESCE(p.cart0, 0))`,
  before: `MAX(EXISTS (SELECT 1 FROM pv q WHERE q.vid = p.vid AND q.sid != p.sid AND q.ts < p.ts))`,
  kl: `MAX(p.kl)`,
  phone: `MAX(p.dev = 'Mobile')`,
  meta: `MAX(p.n = 1 AND (p.content GLOB '[0-9][0-9][0-9][0-9][0-9]*' OR p.src LIKE '%facebook%' OR p.src LIKE '%instagram%' OR p.src = 'fb' OR p.src = 'ig'))`,
  email: `MAX(p.n = 1 AND (p.src LIKE '%klaviyo%' OR p.med LIKE '%email%' OR p.src LIKE '%email%'))`,
  google: `MAX(p.n = 1 AND (p.src LIKE '%google%' OR p.ref LIKE '%google.%'))`,
};
// Where a visit came from, by its first page. One answer per visit, checked in this order: a Meta ad id
// (or a Facebook / Instagram source), then email, then Google (ads and search together), else other.
const SRC = `CASE WHEN ${COLS.meta} THEN 'meta' WHEN ${COLS.email} THEN 'email' WHEN ${COLS.google} THEN 'google' ELSE 'other' END`;
const SOURCES = { meta: 'Meta ads', google: 'Google (ads and search)', email: 'Email', other: 'Direct and everything else' };
const ROWS = [
  ['Time and depth', 'Stayed active 30 seconds or more', 'active >= 30'],
  ['Time and depth', 'Stayed active 2 minutes or more', 'active >= 120'],
  ['Time and depth', 'Viewed 2 or more pages', 'pages >= 2'],
  ['Time and depth', 'Scrolled past the first screen', 'deep'],
  ['Time and depth', 'Scrolled halfway down a page', 'half'],
  ['At the buy box', 'Tapped a size option', 'size'],
  ['At the buy box', 'Tapped subscribe or one-off', 'sub'],
  ['At the buy box', 'Changed quantity', 'qty'],
  ['At the buy box', 'Opened an FAQ or info panel', 'faq'],
  ['At the buy box', 'Used the photo gallery', 'gal'],
  ['At the buy box', 'Tapped Add to cart (for reference: a step, not a cause)', 'att'],
  ['At the buy box', '10 seconds or more on the photos', 'zph >= 10', 1],
  ['At the buy box', '15 seconds or more on the buy box', 'zbb >= 15', 1],
  ['At the buy box', '5 seconds or more on the detail panels', 'zdt >= 5', 1],
  ['At the buy box', '5 seconds or more on the title and description', 'zhd >= 5', 1],
  ['At the buy box', 'Scrolled back up to the buy box', 'bk > 0', 1],
  ['Proof', 'Played a video', 'vid OR vsec > 0', 1],
  ['Proof', 'Watched 10 seconds or more of video', 'vsec >= 10', 1],
  ['Proof', 'Swiped or tapped the reviews', 'rv > 0', 1],
  ['Comparing', 'Left the tab and came back', 'tb > 0', 1],
  ['Trouble', 'Hit a dead or rage tap', 'friction'],
  ['Who they were', 'Arrived with items already in the cart', 'cart0 > 0', 1],
  ['Who they were', 'Had visited before (since Lens went live)', 'before'],
  ['Who they were', 'Already on the email list', 'kl'],
  ['Who they were', 'On a phone', 'phone'],
  ['Who they were', 'Came from a Meta ad', 'meta'],
  ['Who they were', 'Came from an email', 'email'],
  ['Who they were', 'Came from Google', 'google'],
];

// did / didn't, with a plain reading of how far to trust the gap (two-proportion z test).
function compare(label, group, did, didB, base, baseB, v2) {
  const not = base - did, notB = baseB - didB;
  const r1 = did ? didB / did : 0, r0 = not ? notB / not : 0;
  let trust = 'too few to say';
  if (did >= MIN_VISITS && not >= MIN_VISITS && didB + notB >= MIN_BUYERS) {
    const p = (didB + notB) / (did + not), se = Math.sqrt(p * (1 - p) * (1 / did + 1 / not));
    const z = se ? Math.abs(r1 - r0) / se : 0;
    trust = z >= 2.58 ? 'strong' : z >= 1.96 ? 'likely' : 'not clear';
  }
  return {
    group, behaviour: label, newer_tag_only: !!v2,
    did: did, did_bought: didB, did_bought_pct: pct(didB, did),
    did_not: not, did_not_bought: notB, did_not_bought_pct: pct(notB, not),
    times_as_likely: r0 > 0 && did ? Math.round((r1 / r0) * 10) / 10 : null,
    trust,
  };
}

// The numbers behind the table, for every traffic source at once. Three statements, one pass each:
// asking for one source, or for all of them as the AI report does, costs the same as asking once.
// (Re-running the whole thing per source made the AI report five times the work.)
export async function predictData(env, o) {
  const dev = ['Mobile', 'Desktop', 'Tablet'].includes(o.dev) ? o.dev : '';
  const binds = dev ? [o.from, o.to, dev] : [o.from, o.to];
  const where = `p.day BETWEEN ?1 AND ?2` + (dev ? ` AND p.dev = ?3` : '');
  // Every visit in the range with just enough to say where it came from, whose it was, and whether it bought.
  const lite = `SELECT p.sid, MAX(p.ctype = 'returning') existing, p.sid IN ${BUYER_SIDS} bought, ${SRC} src FROM pv p WHERE ${where} GROUP BY p.sid`;
  const visits = `SELECT p.sid, MAX(p.ctype = 'returning') existing, p.sid IN ${BUYER_SIDS} bought, MAX(p.tv >= 2) v2, ${SRC} src,
      ${Object.entries(COLS).map(([k, sql]) => `${sql} ${k}`).join(',\n      ')}
    FROM pv p WHERE ${where} GROUP BY p.sid`;
  const sums = ROWS.map((r, i) => `SUM(${r[3] ? 'v2 AND ' : ''}(${r[2]})) n${i}, SUM(${r[3] ? 'v2 AND ' : ''}(${r[2]}) AND bought) b${i}`).join(', ');
  // Prospects only, counted per source (g). Out comes the top few for all sources together (src '')
  // and the top few inside each source. A visit has exactly one source, so the counts add up.
  const top = (n, g) => `WITH v AS MATERIALIZED (${lite}), g AS MATERIALIZED (${g})
    SELECT * FROM (SELECT '' src, k, SUM(n) n, SUM(b) b FROM g GROUP BY k ORDER BY n DESC, k LIMIT ${n})
    UNION ALL SELECT src, k, n, b FROM (SELECT src, k, n, b, ROW_NUMBER() OVER (PARTITION BY src ORDER BY n DESC, k) r FROM g) WHERE r <= ${n}`;
  const [groups, faqs, pages] = (
    await env.DB.batch([
      env.DB.prepare(`SELECT src, COALESCE(existing, 0) existing, COUNT(*) total, SUM(bought) total_b, SUM(v2) newer, SUM(v2 AND bought) newer_b, ${sums} FROM (${visits}) GROUP BY 1, 2`).bind(...binds),
      env.DB.prepare(
        top(20, `SELECT v.src, c.txt k, COUNT(DISTINCT p.sid) n, COUNT(DISTINCT CASE WHEN v.bought THEN p.sid END) b
         FROM click c JOIN pv p ON p.id = c.pv JOIN v ON v.sid = p.sid
         WHERE ${where} AND c.kind = 'faq' AND c.txt != '' AND COALESCE(v.existing, 0) = 0 GROUP BY 1, 2`)
      ).bind(...binds),
      env.DB.prepare(
        top(15, `SELECT v.src, p.path k, COUNT(DISTINCT p.sid) n, COUNT(DISTINCT CASE WHEN v.bought THEN p.sid END) b
         FROM pv p JOIN v ON v.sid = p.sid
         WHERE ${where} AND p.path NOT LIKE '%/*' AND COALESCE(v.existing, 0) = 0 GROUP BY 1, 2`)
      ).bind(...binds),
    ])
  ).map((r) => r.results);
  return { from: o.from, to: o.to, dev, groups, faqs, pages };
}

// The table for all sources (src '') or for one source, from the numbers above.
export function predictFrom(d, srcKey) {
  const src = SOURCES[srcKey] ? srcKey : '';
  const { groups } = d;
  const cell = (k, ex) => groups.filter((r) => (!k || r.src === k) && !!r.existing === ex).reduce((a, r) => ({ n: a.n + r.total, b: a.b + (r.total_b || 0) }), { n: 0, b: 0 });
  // Prospects in this source: add the per-source rows up, column by column.
  const t = {};
  for (const r of groups) {
    if (r.existing || (src && r.src !== src)) continue;
    for (const [k, v] of Object.entries(r)) if (typeof v === 'number') t[k] = (t[k] || 0) + v;
  }
  const n = t.total || 0, b = t.total_b || 0, n2 = t.newer || 0, b2 = t.newer_b || 0; // (n0, b0, n1 ... are the per-row sums)
  const by_source = [''].concat(Object.keys(SOURCES)).map((k) => {
    const pr = cell(k, false);
    return { key: k, source: k ? SOURCES[k] : 'All sources', visits: pr.n, bought: pr.b, bought_pct: pct(pr.b, pr.n), existing_customer_visits_left_out: cell(k, true).n };
  });
  const existing = cell(src, true).n;
  // Inside one source, "came from ..." is true of every visit, so those rows are dropped.
  const rows = ROWS.map((r, i) => (src && ['meta', 'email', 'google'].includes(r[2]) ? null : compare(r[1], r[0], t['n' + i] || 0, t['b' + i] || 0, r[3] ? n2 : n, r[3] ? b2 : b, r[3]))).filter(Boolean);
  const rank = { strong: 0, likely: 1, 'not clear': 2, 'too few to say': 3 };
  rows.sort((x, y) => rank[x.trust] - rank[y.trust] || (y.times_as_likely || 0) - (x.times_as_likely || 0));
  const mine = (list) => list.filter((x) => x.src === src);
  return {
    range: { from: d.from, to: d.to }, device: d.dev || 'All devices',
    source: { key: src, label: src ? SOURCES[src] : 'All sources' },
    source_means: 'by the first page of the visit, checked in this order: a Meta ad id or a Facebook / Instagram source, then email, then Google (ads and search together), else direct and everything else',
    by_source,
    purchase_means: `the same person ordered within ${BUYER_DAYS} days of the visit (same browser, or a browser tied to the same Shopify customer)`,
    prospects: { visits: n, bought: b, bought_pct: pct(b, n), existing_customer_visits_left_out: existing },
    newer_tag: { visits: n2, bought: b2, bought_pct: pct(b2, n2), note: 'Rows marked "newer tag only" compare just these visits: the signal did not exist in tag versions before 2 (only matters for data recorded by an older copy of the tag).' },
    small_sample: b < 100,
    trust_means: 'strong = a gap this size would show up by chance less than 1 time in 100; likely = less than 1 in 20; not clear = could easily be chance; too few to say = under 30 visits on one side or under 5 buyers in all.',
    rows,
    faqs: mine(d.faqs).map((f) => compare(f.k, 'FAQ opened', f.n, f.b || 0, n, b)),
    pages: mine(d.pages).map((p) => compare(p.k, 'Page visited', p.n, p.b || 0, n, b)),
  };
}

export async function predict(env, o) {
  return predictFrom(await predictData(env, o), o.src);
}

export async function apiPredict(u, env, from, to) {
  return json(await predict(env, { from, to, dev: u.searchParams.get('dev') || '', src: u.searchParams.get('src') || '' }));
}

export function predictMd(x) {
  const o = [];
  const table = (head, rows) => {
    o.push('| ' + head.join(' | ') + ' |');
    o.push('|' + head.map(() => '---').join('|') + '|');
    rows.forEach((r) => o.push('| ' + r.map((c) => String(c == null ? '' : c).replace(/\|/g, '/')).join(' | ') + ' |'));
    o.push('');
  };
  const line = (r) => [r.behaviour, r.did, r.did_bought_pct + '%', r.did_not, r.did_not_bought_pct + '%', r.times_as_likely == null ? '' : r.times_as_likely + 'x', r.trust];
  const p = x.prospects;
  o.push('## What predicts a purchase (prospects only)');
  o.push(
    `${p.visits} visits by people who were not yet customers; ${p.bought} (${p.bought_pct}%) were by someone who then bought. A purchase means ${x.purchase_means}. ` +
      `${p.existing_customer_visits_left_out} visits by existing customers are left out, because they buy whatever the page does. ` +
      'Each row compares visits that did the thing with visits that did not. "Times as likely" = the first rate divided by the second. ' +
      `Trust: ${x.trust_means} ` +
      'These are patterns, not causes: people who open an FAQ may buy more because they were already interested, so use a row to choose what to test, then prove it with a split test. ' +
      'Orders Lens could not tie to a visit count as non-buyers, and visits from the last 7 days can still turn into purchases, so every bought rate is a floor. ' +
      `${x.newer_tag.note} (${x.newer_tag.visits} such visits so far, ${x.newer_tag.bought} bought.)` +
      (x.small_sample ? ' FEWER THAN 100 BUYERS: treat every row as a lead to check.' : '')
  );
  o.push('');
  o.push(`By traffic source (${x.source_means}). Sources convert at very different rates, so a behaviour that is more common in one source can look like it predicts buying when it is really the source: check a row inside each source (the tables further down) before trusting it.`);
  o.push('');
  table(['Source', 'Prospect visits', 'Bought', 'Bought rate', 'Existing-customer visits left out'], x.by_source.map((s) => [s.source, s.visits, s.bought, s.bought_pct + '%', s.existing_customer_visits_left_out]));
  o.push('All sources together:');
  o.push('');
  table(['Behaviour', 'Visits that did', 'Bought', 'Visits that did not', 'Bought', 'Times as likely', 'Trust'], x.rows.map(line));
  if (x.faqs.length) { o.push('By FAQ or info panel opened:'); o.push(''); table(['Question or panel', 'Visits that opened it', 'Bought', 'Visits that did not', 'Bought', 'Times as likely', 'Trust'], x.faqs.map(line)); }
  if (x.pages.length) { o.push('By page visited:'); o.push(''); table(['Page', 'Visits that saw it', 'Bought', 'Visits that did not', 'Bought', 'Times as likely', 'Trust'], x.pages.map(line)); }
  return o.join('\n');
}

// One source on its own, for the AI report: only the rows with enough visits to say anything.
export function predictSourceMd(x) {
  const o = [], p = x.prospects;
  const rows = x.rows.filter((r) => r.trust !== 'too few to say');
  o.push(`### Inside ${x.source.label} only`);
  o.push(`${p.visits} prospect visits, ${p.bought} bought (${p.bought_pct}%).` + (p.bought < 30 ? ' Fewer than 30 buyers in this source: leads only.' : '') + (rows.length ? '' : ' No behaviour has enough visits on both sides yet.'));
  o.push('');
  if (rows.length) {
    o.push('| Behaviour | Visits that did | Bought | Visits that did not | Bought | Times as likely | Trust |');
    o.push('|---|---|---|---|---|---|---|');
    rows.forEach((r) => o.push(`| ${r.behaviour.replace(/\|/g, '/')} | ${r.did} | ${r.did_bought_pct}% | ${r.did_not} | ${r.did_not_bought_pct}% | ${r.times_as_likely == null ? '' : r.times_as_likely + 'x'} | ${r.trust} |`));
    o.push('');
  }
  return o.join('\n');
}
