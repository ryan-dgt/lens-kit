// Hesitation at the buy box, with context.
//
// A count of taps says nothing about hesitation: half of these taps are people buying. This module
// adds what happened next (did the page view go on to Add to cart or Checkout, did the person buy,
// was this the last thing touched before leaving), reads the subscribe / one-off and size taps as
// sequences (switching back and forth, trading down), groups the FAQ panels into themes, and turns
// the patterns into a short list of likely causes with a fix to test for each.
//
//   hesitationQueries(q, w)       the statements, to go in the Insights batch (reads only)
//   hesitationDetail(results, n)  the numbers and the findings
//   hesitationMd(h)               Markdown for the AI report and the assistant tools
//
// Everything here is a pattern, never a cause: a finding is a reason to watch recordings and run a
// test. No names, no emails: page-view ids never leave this module.
//
// Query rules (see README, "Costs and limits"): taps are found once
// per query by kind and day; everything looked up per page view goes through the page view's own
// taps ("+b.kind" keeps SQLite on that index). `npm test` checks the plans.

import { BUYER_SIDS, BUYER_DAYS } from './label.js';
import { BRAND } from './brand.js';

const KINDS = ['size', 'sub', 'qty', 'rm', 'faq', 'gal', 'vid', 'rev'];
const LABEL = { size: 'Tapped a size option', sub: 'Tapped subscribe or one-off', qty: 'Changed quantity', rm: 'Removed an item from the cart', faq: 'Opened an FAQ or info panel', gal: 'Flicked through the gallery', vid: 'Played a video', rev: 'Tapped in the reviews' };
// Which half of the table a row sits in. The "reading" on each row comes from the data, so a row
// that stops behaving like its group shows it.
const GROUP = { size: 'choosing', sub: 'choosing', qty: 'choosing', rm: 'choosing', faq: 'reassurance', gal: 'reassurance', vid: 'reassurance', rev: 'reassurance' };
const MIN = 30; // fewer page views than this on either side: too few to say
const HEAVY = 5; // this many gallery taps on one page view counts as heavy use

const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const BUY_TAP = `+b.kind IN ('atc', 'co')`;

// Subscribe / one-off taps as letters: S subscribe, O one-off, x anything else inside that block
// (the offer wording, the guarantee line: text people tap as if it would open).
const SUB_CODE = `CASE WHEN txt LIKE '%one-off%' OR txt LIKE '%one off%' OR txt LIKE '%one-time%' OR txt LIKE '%one time%' THEN 'O' WHEN txt LIKE '%subscri%' THEN 'S' ELSE 'x' END`;
// Size taps as letters, biggest first (brand file "sizes"): A = the biggest, B the next, ... ? = anything else.
const SIZES = (BRAND.sizes || []).slice(0, 8);
const LETTERS = 'ABCDEFGH';
const like = (m) => `txt LIKE '%${String(m).replace(/'/g, "''").replace(/[%_]/g, '')}%'`;
const SIZE_CODE = SIZES.length
  ? `CASE ${SIZES.map((z, i) => `WHEN ${z.match.map(like).join(' OR ')} THEN '${LETTERS[i]}'`).join(' ')} ELSE '?' END`
  : `'?'`;
const SIZE_NAME = Object.fromEntries(SIZES.map((z, i) => [LETTERS[i], z.name]));
const SIZE_RANK = Object.fromEntries(SIZES.map((z, i) => [LETTERS[i], SIZES.length - i])); // bigger size, bigger rank
const subCode = (txt) => (/one[- ]?(off|time)/i.test(txt) ? 'O' : /subscri/i.test(txt) ? 'S' : 'x');

export function hesitationQueries(q, w) {
  // One row per page view and kind of tap, with what the page view did afterwards.
  const perView = (inner, cols) => `
    SELECT ${cols}, k.taps, k.last_t, p.sid IN ${BUYER_SIDS} bought, p.ctype = 'returning' existing, (p.att > 0 OR p.cot > 0) tapped_buy,
           (SELECT MIN(b.t) FROM click b WHERE b.pv = k.pv AND ${BUY_TAP} AND b.t > k.first_t) - k.first_t wait,
           (SELECT MAX(b.t) FROM click b WHERE b.pv = k.pv) last_any
    FROM (${inner}) k CROSS JOIN pv p ON p.id = k.pv`; // CROSS JOIN: taps first, then each one's page view by id, never the other way round
  // "Left on it" = the last thing touched on the page view, by someone who never tapped a buy button there and did not buy.
  const LEFT = `SUM(NOT bought AND NOT tapped_buy AND last_t = last_any)`;
  // Three statements, so the list of buyers is worked out three times and no more.
  return [
    q(`SELECT kind, COUNT(*) views, SUM(taps) taps, SUM(bought) bought, SUM(wait IS NOT NULL) went_on, ${LEFT} left_on_it, SUM(existing) existing,
              SUM(taps >= ${HEAVY}) heavy, SUM(taps >= ${HEAVY} AND wait IS NOT NULL) heavy_went_on, SUM(taps >= ${HEAVY} AND bought) heavy_bought,
              ROUND(AVG(MIN(wait, 600000)) / 1000.0, 1) secs_to_buy_tap
       FROM (${perView(`SELECT pv, kind, COUNT(*) taps, MIN(t) first_t, MAX(t) last_t FROM click WHERE ${w} AND kind IN (${KINDS.map((k) => `'${k}'`).join(', ')}) GROUP BY pv, kind`, 'k.kind')})
       GROUP BY kind`),
    // FAQ panels and review controls, by their wording.
    q(`SELECT kind, txt, SUM(taps) taps, COUNT(*) views, SUM(bought) bought, SUM(wait IS NOT NULL) went_on, ${LEFT} left_on_it
       FROM (${perView(`SELECT pv, kind, txt, COUNT(*) taps, MIN(t) first_t, MAX(t) last_t FROM click WHERE ${w} AND kind IN ('faq', 'rev') AND txt != '' GROUP BY pv, kind, txt`, 'k.kind, k.txt')})
       GROUP BY kind, txt ORDER BY views DESC, taps DESC LIMIT 60`),
    // Subscribe / one-off and size: the taps of one page view strung together in order, then counted by pattern.
    q(`SELECT kind, seq, went_on, bought, COUNT(*) views FROM (
         SELECT g.kind, g.seq, p.sid IN ${BUYER_SIDS} bought,
                EXISTS (SELECT 1 FROM click b WHERE b.pv = g.pv AND ${BUY_TAP} AND b.t > g.first_t) went_on
         FROM (SELECT pv, kind, MIN(t) first_t, substr(MAX(seq), 1, 40) seq
               FROM (SELECT pv, kind, t, group_concat(o, '') OVER (PARTITION BY pv, kind ORDER BY t) seq
                     FROM (SELECT pv, kind, t, CASE WHEN kind = 'sub' THEN ${SUB_CODE} ELSE ${SIZE_CODE} END o FROM click WHERE ${w} AND kind IN ('sub', 'size')))
               GROUP BY pv, kind) g
         CROSS JOIN pv p ON p.id = g.pv)
       GROUP BY kind, seq, went_on, bought ORDER BY views DESC LIMIT 600`),
  ];
}

// ---------- reading the numbers ----------

// How far to trust a gap between two rates (two-proportion z test, the same reading as "What predicts a purchase").
function gap(aYes, aN, bYes, bN) {
  if (aN < MIN || bN < MIN) return 'too few to say';
  const p = (aYes + bYes) / (aN + bN), se = Math.sqrt(p * (1 - p) * (1 / aN + 1 / bN));
  const z = se ? Math.abs(aYes / aN - bYes / bN) / se : 0;
  return z >= 2.58 ? 'strong' : z >= 1.96 ? 'likely' : 'not clear';
}
const bucket = () => ({ views: 0, went_on: 0, bought: 0 });
const put = (b, r) => { b.views += r.views; if (r.went_on) b.went_on += r.views; if (r.bought) b.bought += r.views; };
const rateRow = (pattern, b) => ({ pattern, page_views: b.views, went_on: b.went_on, went_on_pct: pct(b.went_on, b.views), bought: b.bought, bought_pct: pct(b.bought, b.views) });
const collapse = (s) => s.replace(/(.)\1+/g, '$1'); // LLM -> LM: tapping the same option twice is not a switch

// FAQ and info panels by what the question is really about. First match wins. Written for things people
// eat, drink or apply: change the words and suggestions here if you sell something else.
const THEMES = [
  ['proof', 'Proof and trust', /differen|third[- ]party|(?<!drug )test(ed|ing)\b|clinical|trial|research|stud(y|ies)|scien|certif|quality|where .*(made|from)|who (is|are) (we|behind|the company)/i,
    'The visitor is not yet convinced it is different from the alternatives, or that it has been properly tested.',
    'Bring the answer up beside the buy button: three short points on what makes it different, and a "third party tested" badge that opens the results.'],
  ['safety', 'Safety and side effects', /safe|drug test|side effect|medic|other supplement|interact|pregnan|allerg|doctor|blood pressure/i,
    'The visitor is checking it is safe and right for them, every day or alongside what they already use.',
    'Add one line near the buy button that answers "Is it right for me?" and opens the safety answers.'],
  ['results', 'Results and timing', /result|how soon|how long (until|before|does it take)|feel the effect|start seeing|notice|work\b|working/i,
    'The visitor wants to know how long before they notice a result.',
    'Put the "when will I notice" answer beside the size cards, so the size they pick matches the time they should give it.'],
  ['value', 'How long it lasts and what it costs', /how long will|(bottle|pack|bag|box|tub|jar) .*last|last\b|price|cost|discount|subscri|cancel|cheaper|worth/i,
    'The visitor is working out how long one lasts and what it really costs them.',
    'Say how long each size lasts and the cost per day on the size card itself.'],
  ['contents', 'What is in it', /what'?s in|is in it|ingredient|what is in|contain|alcohol/i,
    'The visitor wants to see exactly what is in it.',
    'Add the label as a photo in the gallery and a one-line ingredients summary beside the buy button.'],
  ['use', 'How to take it', /how do i take|best time|time of day|fasting|how (much|many)|per day|dos(e|age)|when should|with food|taste/i,
    'The visitor cannot yet picture using it day to day.',
    'Show a three-step "how to take it" strip (how to use it, how often, how long one lasts) in the photos or under the buy button.'],
  ['forme', 'Is it for me', /who is .*for|for (women|men)|\bwomen\b|my age|over \d\d|suitable/i,
    'The visitor is not sure it is meant for someone like them.',
    'Name who it is for in the first lines of the buy box, in customers\' own words.'],
  ['delivery', 'Delivery, returns and guarantee', /ship|deliver|return|refund|guarantee|money back|arrive|courier/i,
    'The visitor wants to know when it arrives and what happens if it does not work for them.',
    'Put delivery time and the guarantee in one line directly under the buy button.'],
];
const themeOf = (txt) => (THEMES.find((t) => t[2].test(txt)) || ['other'])[0];
const themeName = (key) => (THEMES.find((t) => t[0] === key) || [0, 'Other panels'])[1];

export function hesitationDetail([kinds, labels, seqs], ctx = {}) {
  const faqs = labels.filter((r) => r.kind === 'faq').slice(0, 40), revs = labels.filter((r) => r.kind === 'rev').slice(0, 8);
  const subSeq = seqs.filter((r) => r.kind === 'sub'), sizeSeq = seqs.filter((r) => r.kind === 'size');
  // --- per action ---
  const actions = KINDS.map((k) => {
    const r = kinds.find((x) => x.kind === k);
    if (!r) return null;
    const boughtPct = pct(r.bought, r.views), wentPct = pct(r.went_on, r.views);
    return {
      kind: k, action: LABEL[k], group: GROUP[k], taps: r.taps, page_views: r.views, taps_per_view: Math.round((r.taps / r.views) * 10) / 10,
      went_on: r.went_on, went_on_pct: wentPct, bought: r.bought, bought_pct: boughtPct,
      left_on_it: r.left_on_it, left_on_it_pct: pct(r.left_on_it, r.views),
      existing_customers: r.existing, existing_customers_pct: pct(r.existing, r.views),
      secs_to_buy_tap: r.secs_to_buy_tap,
      reading: r.views < MIN ? 'Too few to say' : boughtPct >= 40 ? 'Mostly people who buy' : boughtPct < 25 && wentPct < 30 ? 'Mostly people who leave' : 'Mixed',
      watch: 'k_' + k, // the Recordings filter that lists these visits
    };
  }).filter(Boolean).sort((a, b) => b.page_views - a.page_views);
  const kindRow = (k) => kinds.find((x) => x.kind === k);

  // --- subscribe or one-off: how many switched, and back again ---
  const sub = { once: bucket(), switched: bucket(), flip: bucket(), small: bucket(), endS: bucket(), endO: bucket(), smallAny: 0, total: 0 };
  for (const r of subSeq) {
    sub.total += r.views;
    if (r.seq.includes('x')) sub.smallAny += r.views;
    const c = collapse(r.seq.replace(/x/g, ''));
    if (!c) { put(sub.small, r); continue; }
    put(c.length === 1 ? sub.once : c.length === 2 ? sub.switched : sub.flip, r);
    put(c[c.length - 1] === 'S' ? sub.endS : sub.endO, r);
  }
  const subscribe = [
    rateRow('Tapped one option and left it there', sub.once), rateRow('Switched once', sub.switched), rateRow('Switched back and forth (two or more switches)', sub.flip),
    rateRow('Last tapped Subscribe', sub.endS), rateRow('Last tapped One-off', sub.endO), rateRow('Only tapped the wording around the options', sub.small),
  ].filter((r) => r.page_views);

  // --- size: the last one tapped, and which way they moved ---
  const size = { last: {}, one: bucket(), down: bucket(), up: bucket(), round: bucket() };
  for (const r of sizeSeq) {
    const c = collapse(r.seq.replace(/\?/g, ''));
    if (!c) continue;
    const first = c[0], last = c[c.length - 1];
    put((size.last[last] = size.last[last] || bucket()), r);
    put(c.length === 1 ? size.one : SIZE_RANK[last] < SIZE_RANK[first] ? size.down : SIZE_RANK[last] > SIZE_RANK[first] ? size.up : size.round, r);
  }
  const sizes = LETTERS.slice(0, SIZES.length).split('').filter((c) => size.last[c]).map((c) => rateRow('Last tapped the ' + SIZE_NAME[c], size.last[c]));
  const sizeMoves = [
    rateRow('Tapped one size only', size.one), rateRow('Traded down (ended on a smaller size than the first one tapped)', size.down),
    rateRow('Traded up (ended on a bigger size)', size.up), rateRow('Went round and came back to the first size', size.round),
  ].filter((r) => r.page_views);

  // --- FAQ panels: every question with what happened next, then by theme ---
  const questions = faqs.map((f) => ({
    question: f.txt, theme: themeName(themeOf(f.txt)), opens: f.taps, page_views: f.views,
    went_on_pct: pct(f.went_on, f.views), bought: f.bought, bought_pct: pct(f.bought, f.views), left_on_it: f.left_on_it,
  }));
  const byTheme = {};
  for (const f of faqs) {
    const key = themeOf(f.txt);
    const t = (byTheme[key] = byTheme[key] || { key, opens: 0, views: 0, went_on: 0, bought: 0, left_on_it: 0, questions: 0, top: f.txt });
    t.opens += f.taps; t.views += f.views; t.went_on += f.went_on; t.bought += f.bought; t.left_on_it += f.left_on_it; t.questions++;
  }
  const themes = Object.values(byTheme).sort((a, b) => b.opens - a.opens).map((t) => {
    return { key: t.key, theme: themeName(t.key), questions: t.questions, opens: t.opens, question_views: t.views, went_on_pct: pct(t.went_on, t.views), bought_pct: pct(t.bought, t.views), left_on_it: t.left_on_it, most_opened: t.top };
  });

  // --- small print people tapped inside the subscribe block ---
  const smallPrint = (ctx.options || []).filter((o) => o.kind === 'sub' && o.txt && subCode(o.txt) === 'x').slice(0, 4).map((o) => ({ text: o.txt, taps: o.taps, page_views: o.views }));

  // --- findings: pattern, evidence, likely cause, what to test ---
  const findings = [];
  const add = (status, views, pattern, evidence, cause, test, watch) => {
    const few = status === 'too few to say';
    findings.push({ status, page_views: views, pattern, evidence, likely_cause: few ? 'Too few page views to read anything into this yet.' : cause, test: few ? '' : test, watch: watch || '' });
  };
  const pv = (n) => n + (n === 1 ? ' page view' : ' page views');
  // Lower went-on rate than the comparison group, and the gap is unlikely to be chance.
  const verdict = (a, b) => {
    const t = gap(a.went_on, a.views, b.went_on, b.views);
    if (t === 'too few to say') return t;
    if (a.went_on / a.views >= b.went_on / b.views) return 'no sign of a problem';
    return t === 'not clear' ? 'lead' : 'worth testing';
  };
  const wo = (b) => pct(b.went_on, b.views) + '%';

  // 1. Subscribe or one-off, back and forth.
  if (sub.total) {
    const steady = { views: sub.once.views + sub.switched.views, went_on: sub.once.went_on + sub.switched.went_on };
    const v = verdict(sub.flip, steady);
    add(v, sub.flip.views, 'Switched between Subscribe and One-off, then back again',
      `${pv(sub.flip.views)} switched two or more times. ${wo(sub.flip)} of them then tapped Add to cart or Checkout, against ${wo(steady)} of the ${steady.views} that chose once or switched once.`,
      v === 'no sign of a problem' ? 'They are comparing the two prices, and then buying: the switching is part of choosing.' : 'The visitor is unsure what a subscription commits them to.',
      v === 'no sign of a problem' ? 'Nothing to fix here yet.' : 'Under the options, say they can skip, pause or cancel any time, and show what the next order will cost.', 'k_sub');
  }
  // 2. The wording around the options, tapped as if it would open.
  if (sub.smallAny >= 5) {
    add(sub.smallAny < MIN ? 'too few to say' : 'lead', sub.smallAny, 'Tapped the offer or guarantee wording beside the options',
      `${pv(sub.smallAny)} tapped text in the subscribe block that is not a button` + (smallPrint.length ? `, most often "${smallPrint[0].text}".` : '.'),
      'The visitor expected that line to open and tell them more.',
      'Make the line open a short panel: the price after the first order, how to cancel, and how the guarantee works.', 'k_sub');
  }
  // 3. Size: does the biggest size stop people?
  const big = SIZES.length > 1 ? size.last.A : null, rest = bucket();
  LETTERS.slice(1, SIZES.length).split('').forEach((c) => { if (size.last[c]) { rest.views += size.last[c].views; rest.went_on += size.last[c].went_on; rest.bought += size.last[c].bought; } });
  if (big && rest.views) {
    const v = verdict(big, rest);
    add(v, big.views, 'Last tapped the ' + SIZE_NAME.A,
      `${pv(big.views)} ended on the ${SIZE_NAME.A}. ${wo(big)} then tapped Add to cart or Checkout, against ${wo(rest)} of the ${rest.views} that ended on a smaller size.`,
      v === 'no sign of a problem' ? 'The price of the biggest size is not putting people off.' : 'The price of the ' + SIZE_NAME.A + ' is where they stop.',
      v === 'no sign of a problem' ? 'Nothing to fix here yet.' : 'Show the cost per day (or per use) on each size card, and what the ' + SIZE_NAME.A + ' saves against buying smaller sizes.', 'k_size');
  }
  // 4. Size: trading down.
  if (size.down.views && size.one.views) {
    const v = verdict(size.down, size.one);
    add(v, size.down.views, 'Traded down to a smaller size',
      `${pv(size.down.views)} moved from a bigger size to a smaller one. ${wo(size.down)} then tapped Add to cart or Checkout, against ${wo(size.one)} of the ${size.one.views} that tapped one size only.`,
      v === 'no sign of a problem' ? 'Trading down ends in a purchase as often as picking one size: they found a price they were happy with.' : 'They want to try it, but the outlay still feels high.',
      v === 'no sign of a problem' ? 'Nothing to fix here yet.' : 'Put the guarantee beside the smallest size, so trying it carries no risk.', 'k_size');
  }
  // 5. FAQ themes: each is a question the page had not answered by the time they got to the buy box.
  for (const t of themes.filter((x) => x.key !== 'other').slice(0, 3)) {
    const def = THEMES.find((x) => x[0] === t.key);
    add(t.question_views < MIN ? 'too few to say' : 'lead', t.question_views, `Opened a panel about: ${t.theme.toLowerCase()}`,
      `${t.opens} opens across ${t.questions} ${t.questions === 1 ? 'panel' : 'panels'}, most often "${t.most_opened}". ${t.went_on_pct}% then tapped Add to cart or Checkout and ${t.bought_pct}% bought; ${t.left_on_it} left with it as the last thing they touched.`,
      def[3], def[4], 'k_faq');
  }
  // 6. Heavy gallery use.
  const gal = kindRow('gal');
  if (gal && gal.heavy) {
    const heavy = { views: gal.heavy, went_on: gal.heavy_went_on }, light = { views: gal.views - gal.heavy, went_on: gal.went_on - gal.heavy_went_on };
    const v = light.views ? verdict(heavy, light) : 'too few to say';
    add(v, gal.heavy, `Flicked through ${HEAVY} or more photos`,
      `${pv(gal.heavy)}. ${wo(heavy)} then tapped Add to cart or Checkout, against ${light.views ? wo(light) : 'none'} of the ${light.views} that looked at fewer.`,
      v === 'no sign of a problem' ? 'The photos are doing their job: people who look at more of them go on at least as often.' : 'The visitor is looking for something the photos have not shown them yet.',
      v === 'no sign of a problem' ? 'Nothing to fix here yet.' : 'Watch a few of these recordings to see which photo they stop on. Likely gaps: the label or ingredients, the product in a hand for size, how to use it.', 'k_gal');
  }
  // 7. Reviews.
  const rev = kindRow('rev');
  if (rev) {
    add(rev.views < MIN ? 'too few to say' : 'lead', rev.views, 'Tapped around in the reviews',
      `${pv(rev.views)}, ${Math.round((rev.taps / rev.views) * 10) / 10} taps each. ${pct(rev.went_on, rev.views)}% then tapped Add to cart or Checkout and ${pct(rev.bought, rev.views)}% bought` + (revs.length ? `. Most tapped: "${revs[0].txt}".` : '.'),
      'The visitor is hunting for a review from someone like them, or for the bad ones.',
      'Let visitors filter reviews by what they want help with, and pin two or three that answer the commonest doubts.', 'k_rev');
  }
  // 8. Removing from the cart.
  const rm = kindRow('rm');
  if (rm) {
    const v = rm.views < MIN ? 'too few to say' : rm.left_on_it >= 10 ? 'lead' : 'no sign of a problem';
    add(v, rm.views, 'Removed something from the cart',
      `${pv(rm.views)}. ${pct(rm.went_on, rm.views)}% then tapped Add to cart or Checkout and ${pct(rm.bought, rm.views)}% bought; ${rm.left_on_it} left with a removal as the last thing they touched.`,
      v === 'no sign of a problem' ? 'Removing nearly always ends at the checkout: it is tidying the cart, not backing out.' : 'Either the total was more than they wanted to spend, or they were adjusting the cart to reach an offer. Lens does not yet record what was removed.',
      v === 'no sign of a problem' ? 'Nothing to fix here yet.' : 'Watch these recordings before changing anything.', 'k_rm');
  }
  const order = { 'worth testing': 0, lead: 1, 'no sign of a problem': 2, 'too few to say': 3 };
  findings.sort((a, b) => order[a.status] - order[b.status] || b.page_views - a.page_views);

  return {
    how_to_read: `Each row is page views where that happened. "Then went on" = a tap on Add to cart or Checkout later on the same page view. "Bought" = the person ordered within ${BUYER_DAYS} days. "Left on it" = it was the last thing touched on a page view with no buy tap, by someone who did not buy. These are patterns, not causes: use a finding to pick recordings to watch and a test to run.`,
    baseline: ctx.visits ? { visits: ctx.visits, buyer_visits: ctx.buyers, buyer_visits_pct: pct(ctx.buyers, ctx.visits) } : null,
    status_means: `worth testing = fewer of them go on than the comparison group, and a gap that size would show up by chance less than 1 time in 20; lead = a pattern worth watching in recordings, with no fair comparison or a gap that could be chance; no sign of a problem = they go on at least as often as the comparison group; too few to say = under ${MIN} page views on one side.`,
    findings, actions, subscribe, sizes, size_moves: sizeMoves, themes, questions, small_print: smallPrint,
    review_taps: revs.map((r) => ({ tapped: r.txt, taps: r.taps, page_views: r.views, went_on_pct: pct(r.went_on, r.views), bought_pct: pct(r.bought, r.views) })),
  };
}

// ---------- Markdown ----------
export function hesitationMd(h, table, o) {
  o.push('## Hesitation at the buy box');
  o.push(h.how_to_read + (h.baseline ? ` For scale, ${h.baseline.buyer_visits_pct}% of all visits in this range were by someone who bought.` : ''));
  o.push('');
  if (!h.actions.length) { o.push('No taps on the buy box in this range.'); o.push(''); return; }
  o.push('### What to test first');
  o.push('Status: ' + h.status_means);
  o.push('');
  table(['Status', 'Pattern', 'Page views', 'Evidence', 'Likely cause', 'What to test'], h.findings.map((f) => [f.status, f.pattern, f.page_views, f.evidence, f.likely_cause, f.test]));
  const act = (g) => h.actions.filter((a) => a.group === g).map((a) => [a.action, a.page_views, a.taps_per_view, a.went_on_pct + '%', a.bought_pct + '%', a.left_on_it, a.existing_customers_pct + '%', a.secs_to_buy_tap == null ? '' : a.secs_to_buy_tap, a.reading]);
  const head = ['Action', 'Page views', 'Taps per view', 'Then went on to Add to cart or Checkout', 'Bought', 'Left on it', 'Existing customers', 'Avg seconds to the buy tap', 'Reading'];
  o.push('### Choosing: size, subscription, quantity, cart');
  o.push('');
  table(head, act('choosing'));
  o.push('### Looking for reassurance: questions, photos, reviews, video');
  o.push('');
  table(head, act('reassurance'));
  const rates = (title, rows) => { if (rows.length) { o.push('### ' + title); o.push(''); table(['Pattern', 'Page views', 'Then went on', 'Bought'], rows.map((r) => [r.pattern, r.page_views, r.went_on_pct + '%', r.bought_pct + '%'])); } };
  rates('Subscribe or one-off: switching', h.subscribe);
  rates('Last size tapped', h.sizes);
  rates('Trading up or down in size', h.size_moves);
  if (h.themes.length) {
    o.push('### Questions by theme');
    o.push('A page view that opened two panels in a theme counts once per panel.');
    o.push('');
    table(['Theme', 'Panels', 'Opens', 'Then went on', 'Bought', 'Left on it', 'Most opened'], h.themes.map((t) => [t.theme, t.questions, t.opens, t.went_on_pct + '%', t.bought_pct + '%', t.left_on_it, t.most_opened]));
  }
  if (h.questions.length) {
    o.push('### Questions and info panels opened');
    o.push('Each one is something the visitor needed answered before deciding.');
    o.push('');
    table(['Question or panel', 'Theme', 'Opens', 'Page views', 'Then went on', 'Bought', 'Left on it'], h.questions.slice(0, 25).map((q) => [q.question, q.theme, q.opens, q.page_views, q.went_on_pct + '%', q.bought_pct + '%', q.left_on_it]));
  }
  if (h.review_taps.length) {
    o.push('### What they tapped in the reviews');
    o.push('');
    table(['Tapped', 'Taps', 'Page views', 'Then went on', 'Bought'], h.review_taps.map((r) => [r.tapped, r.taps, r.page_views, r.went_on_pct + '%', r.bought_pct + '%']));
  }
}
