/* Lens viewer. Brand settings come from /brand.js (served by the Worker, signed-in only). Loaded as a file (not inline) so the page's content security policy can
   refuse every script that is not ours. */
(function () {
  'use strict';
  const $ = (s, r) => (r || document).querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const BRAND = window.LENS_BRAND || { name: 'Lens', time_zone: 'UTC', locale: 'en-US', symbol: '$', main_host: '', reveal: '', integrations: {} };
  const TZ = BRAND.time_zone, SYM = BRAND.symbol;
  document.title = BRAND.name + ' Lens';
  { const b = document.getElementById('brandName'); if (b) b.innerHTML = esc(BRAND.name) + ' <span>Lens</span>'; }
  const localDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
  const when = (ts) => new Date(ts).toLocaleString(BRAND.locale, { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const secs = (s) => { s = Math.round(s); return s >= 60 ? Math.floor(s / 60) + 'm ' + (s % 60) + 's' : s + 's'; };
  const clock = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2); };
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
  // The key is never kept in the browser: signing in swaps it for a 30-day session cookie that
  // scripts cannot read. Remove any key an older version of this page stored.
  try { localStorage.removeItem('lens_key'); } catch (e) {}
  const state = { tab: 'rec', mode: 'all' };
  // Signed out (or the session ran out): reload, and the Worker hands back the bare sign-in page instead of this one.
  // If a reload was tried in the last few seconds and we are still here, fall back to the key box so it cannot loop.
  const askKey = () => {
    let last = 0;
    try { last = +sessionStorage.getItem('lens_out') || 0; sessionStorage.setItem('lens_out', String(Date.now())); } catch (e) {}
    if (Date.now() - last > 8000) { location.reload(); return; }
    $('#keyBox').style.display = 'flex';
    $('#keyIn').focus();
  };

  // ---------- plumbing ----------
  async function api(path, params) {
    const u = new URL(path, location.origin);
    Object.entries(params || {}).forEach(([k, v]) => { if (v) u.searchParams.set(k, v); });
    const r = await fetch(u, { credentials: 'same-origin' });
    if (r.status === 401 || r.status === 429) { askKey(); throw new Error('key'); }
    if (!r.ok) throw new Error((await r.text()).slice(0, 200));
    return r.json();
  }
  async function apiText(path, params) {
    const u = new URL(path, location.origin);
    Object.entries(params || {}).forEach(([k, v]) => { if (v !== '' && v != null) u.searchParams.set(k, v); });
    const r = await fetch(u, { credentials: 'same-origin' });
    if (r.status === 401 || r.status === 429) { askKey(); throw new Error('key'); }
    if (!r.ok) throw new Error((await r.text()).slice(0, 200));
    return r.text();
  }
  async function copy(text, btn) {
    const was = btn.textContent;
    try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; }
    catch (e) { btn.textContent = 'Copy blocked: select the text instead'; }
    setTimeout(() => { btn.textContent = was; }, 1800);
  }
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  $('#keyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: $('#keyIn').value.trim() }) });
    $('#keyIn').value = '';
    if (!r.ok) {
      let msg = 'Wrong key';
      try { msg = (await r.json()).error || msg; } catch (err) {}
      $('#keyErr').textContent = msg;
      return;
    }
    $('#keyErr').textContent = '';
    $('#keyBox').style.display = 'none';
    refresh();
  });
  $('#signOut').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' });
    location.reload(); // back to the bare sign-in page
  });
  // Screen size. In-app browsers (Facebook, Instagram) often report a sliver of a screen while the page
  // is still sliding open (464x210, 393x134). A phone or tablet screen is never wider than it is tall
  // in normal use here, so a height under 1.4x the width is replaced with a real one: the tallest
  // height seen for that width, or a typical phone shape.
  const NO_NOSCRIPT = ['noscript { display: none !important; }']; // replays run without scripts, which would otherwise show <noscript> code as text
  const touchSize = (w) => w > 0 && w < 1000;
  const badHeight = (w, h) => touchSize(w) && (!h || h < w * 1.4);
  const typicalHeight = (w) => Math.round(w * 1.75);
  // Rewrite the size events inside a recording so the replay frame is the true screen shape.
  function fixSizes(events, knownHeights) {
    let best = 0;
    events.forEach((e) => {
      const d = e.data || {};
      const size = e.type === 4 || (e.type === 3 && d.source === 4);
      if (size && !badHeight(d.width, d.height)) best = Math.max(best, d.height || 0);
    });
    (knownHeights || []).forEach((k) => { if (!badHeight(k.w, k.h)) best = Math.max(best, k.h || 0); });
    events.forEach((e) => {
      const d = e.data || {};
      if ((e.type === 4 || (e.type === 3 && d.source === 4)) && badHeight(d.width, d.height)) d.height = best && !badHeight(d.width, best) ? best : typicalHeight(d.width);
    });
    return events;
  }
  // Recording events come from visitors' browsers: keep only well-formed ones.
  const cleanEvents = (list) => (Array.isArray(list) ? list.filter((e) => e && typeof e.type === 'number' && typeof e.timestamp === 'number' && e.data !== undefined) : []);
  // Date range: quick buttons (days in the brand's time zone), or type the dates by hand.
  const RANGES = { today: [0, 0], yesterday: [1, 1], '7': [6, 0], '14': [13, 0], '30': [29, 0] };
  function setRange(key) {
    const now = Date.now(), r = RANGES[key];
    $('#from').value = localDay(new Date(now - r[0] * 864e5));
    $('#to').value = localDay(new Date(now - r[1] * 864e5));
    markRange();
  }
  // Light up whichever button matches the dates showing (none, if they were typed by hand).
  function markRange() {
    const now = Date.now();
    document.querySelectorAll('#ranges button').forEach((b) => {
      const r = RANGES[b.dataset.r];
      b.classList.toggle('on', $('#from').value === localDay(new Date(now - r[0] * 864e5)) && $('#to').value === localDay(new Date(now - r[1] * 864e5)));
    });
  }
  setRange('7');
  $('#ranges').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    setRange(b.dataset.r);
    refresh();
  });
  // Labels for taps on known controls, and for how far a visit got in checkout.
  const KIND = { atc: 'Add to cart', co: 'Checkout', size: 'Size option', sub: 'Subscribe / one-off', qty: 'Quantity', rm: 'Removed from cart', faq: 'Opened FAQ', gal: 'Gallery', vid: 'Played video', rev: 'Reviews' };
  const kindChip = (k) => (KIND[k] ? '<span class="chip ' + (k === 'atc' || k === 'co' ? 'green' : k === 'rm' ? 'amber' : 'blue') + '">' + KIND[k] + '</span>' : '');
  const CO_STEP = { started: 'Reached checkout', contact: 'Checkout: entered details', address: 'Checkout: entered details', shipping: 'Checkout: chose shipping', payment: 'Checkout: entered payment', completed: 'Checkout completed' };
  const userTag = (vid) => 'U-' + String(vid || '').slice(0, 6).toUpperCase(); // one browser = one user id
  const filters = () => ({ from: $('#from').value, to: $('#to').value, dev: $('#dev').value, seg: $('#seg').value, host: $('#store').value });
  // Stores come from the brand file. The filter is the site the visit happened on, and covers Recordings and Heatmaps only.
  const STORES = BRAND.stores || [];
  const storeName = (host) => (STORES.find((s) => s.host === host) || {}).name || '';
  const storeNote = () => ($('#store').value ? ' · ' + storeName($('#store').value) + ' store' : '');
  const storeOnOff = () => { $('#store').disabled = state.tab === 'ins' || state.tab === 'ai'; };
  $('#store').insertAdjacentHTML('beforeend', STORES.map((s) => '<option value="' + esc(s.host) + '">' + esc(s.name) + '</option>').join(''));
  $('#storeWrap').hidden = !STORES.length;

  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (state.tab === 'ins') insY = $('#insScroll').scrollTop; // a hidden tab forgets how far down it was
    state.tab = b.dataset.tab;
    document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('main').forEach((m) => m.classList.toggle('on', m.id === state.tab));
    if (state.tab === 'ins') $('#insScroll').scrollTop = insY;
    storeOnOff();
    refresh();
  });
  ['from', 'to', 'dev', 'store', 'seg', 'flag'].forEach((id) => $('#' + id).addEventListener('change', () => { markRange(); refresh(); }));
  $('#orderQ').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(refresh, 350); });
  let qTimer;
  $('#pathQ').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(refresh, 350); });
  function refresh() { (state.tab === 'rec' ? loadSessions() : state.tab === 'heat' ? loadPages() : state.tab === 'ins' ? loadInsights() : loadReport()).catch((e) => { if (e.message !== 'key') console.error(e); }); }

  // ---------- insights: funnel, buyers, ads, speed, objections ----------
  function tbl(title, note, head, rows, fixedOrder) {
    return (title ? '<h3>' + esc(title) + '</h3>' : '') + (note ? '<p class="meta">' + esc(note) + '</p>' : '') +
      (rows.length ? '<div class="tw"><table' + (fixedOrder ? ' class="nosort"' : '') + '><tr>' + head.map((h, i) => '<th' + (i ? ' class="num"' : '') + '>' + esc(h) + '</th>').join('') + '</tr>' +
        rows.map((r) => '<tr>' + r.map((c, i) => '<td' + (i ? ' class="num"' : '') + '>' + esc(c == null ? '' : c) + '</td>').join('') + '</tr>').join('') + '</table></div>' : '<p class="meta">Nothing in this range yet.</p>');
  }
  // Click-to-sort for the plain Insights tables (the ad table has its own, above the filters).
  $('#insOut').addEventListener('click', (e) => {
    const th = e.target.closest('th');
    const table = th && th.closest('table');
    if (!table || table.classList.contains('ads') || table.classList.contains('nosort')) return; // the funnel and the buyers comparison keep their order
    const i = [...th.parentNode.children].indexOf(th);
    const dir = th.dataset.dir === 'desc' ? 'asc' : 'desc';
    table.querySelectorAll('th').forEach((h) => h.removeAttribute('data-dir'));
    th.dataset.dir = dir;
    const val = (r) => {
      if (r.cells[i].dataset.v) return +r.cells[i].dataset.v; // a cell can carry its own sort value (2m 5s sorts as 125)
      const t = r.cells[i].textContent.trim();
      const n = parseFloat(t.replace(/[^\d.-]/g, ''));
      return t === '' ? null : isNaN(n) || /^[a-z]/i.test(t) ? t.toLowerCase() : n;
    };
    const rows = [...table.rows].slice(1);
    rows.sort((a, b) => {
      const x = val(a), y = val(b);
      if (x == null || y == null) return (x == null) - (y == null);
      if (typeof x !== typeof y) return typeof x === 'number' ? -1 : 1;
      return (x < y ? -1 : x > y ? 1 : 0) * (dir === 'asc' ? 1 : -1);
    });
    rows.forEach((r) => table.tBodies[0].appendChild(r));
  });
  // Hesitation at the buy box: what happened after each kind of tap, and what to test (src/hesitate.js).
  function hesitationHtml(h) {
    if (!h || !h.actions.length) return '<h3>Hesitation at the buy box</h3><p class="meta">No taps on the buy box in this range yet.</p>';
    const p = (v) => v + '%';
    const chip = { 'worth testing': 'red', lead: 'amber', 'no sign of a problem': 'green', 'too few to say': 'grey' };
    const read = { 'Mostly people who buy': 'green', 'Mostly people who leave': 'red', Mixed: 'amber', 'Too few to say': 'grey' };
    const watch = (flag) => (flag ? '<a class="watch" data-flag="' + esc(flag) + '" title="Recordings of visits that did this and did not buy">Watch</a>' : '');
    // Cells are plain text unless given as { h: html, v: sort value }.
    const grid = (head, rows, cls) => '<div class="tw"><table' + (cls ? ' class="' + cls + '"' : '') + '><tr>' + head.map((t, i) => '<th' + (i && !/^(Evidence|Likely cause|What to test|Pattern|Theme|Most opened|Reading|Status)$/.test(t) ? ' class="num"' : '') + '>' + esc(t) + '</th>').join('') + '</tr>' +
      rows.map((r) => '<tr' + (r.thin ? ' class="thin"' : '') + '>' + r.cells.map((c, i) => {
        const o = c && typeof c === 'object' ? c : { h: esc(c == null ? '' : c) };
        return '<td' + (o.cls ? ' class="' + o.cls + '"' : typeof c === 'number' || (typeof c === 'string' && /^[\d.]+%$/.test(c)) ? ' class="num"' : '') + (o.v == null ? '' : ' data-v="' + o.v + '"') + '>' + o.h + '</td>';
      }).join('') + '</tr>').join('') + '</table></div>';
    const acts = (g) => grid(['Action', 'Page views', 'Taps per view', 'Then went on', 'Bought', 'Left on it', 'Existing customers', 'Avg secs to buy tap', 'Reading', ''],
      h.actions.filter((a) => a.group === g).map((a) => ({ cells: [a.action, a.page_views, a.taps_per_view, p(a.went_on_pct), p(a.bought_pct), a.left_on_it, p(a.existing_customers_pct), a.secs_to_buy_tap == null ? '' : a.secs_to_buy_tap,
        { h: '<span class="chip ' + read[a.reading] + '">' + esc(a.reading) + '</span>' }, { h: watch(a.watch) }] })));
    const rates = (title, note, rows) => (rows.length ? '<h4>' + esc(title) + '</h4>' + (note ? '<p class="meta">' + esc(note) + '</p>' : '') +
      grid(['Pattern', 'Page views', 'Then went on', 'Bought'], rows.map((r) => ({ thin: r.page_views < 30, cells: [r.pattern, r.page_views, p(r.went_on_pct), p(r.bought_pct)] }))) : '');
    let o = '<h3>Hesitation at the buy box</h3><p class="meta">' + esc(h.how_to_read) + (h.baseline ? ' <b>For scale, ' + h.baseline.buyer_visits_pct + '% of all visits in this range were by someone who bought.</b>' : '') + '</p>';
    o += '<h4>What to test first</h4><p class="meta">' + esc(h.status_means.charAt(0).toUpperCase() + h.status_means.slice(1)) + '</p>' +
      grid(['Status', 'Pattern', 'Page views', 'Evidence', 'Likely cause', 'What to test', ''], h.findings.map((f) => ({ thin: f.status === 'too few to say', cells: [
        { h: '<span class="chip ' + chip[f.status] + '">' + esc(f.status) + '</span>', v: ['worth testing', 'lead', 'no sign of a problem', 'too few to say'].indexOf(f.status) },
        { h: '<b>' + esc(f.pattern) + '</b>' }, f.page_views, { h: esc(f.evidence), cls: 'ev' }, f.likely_cause, f.test, { h: watch(f.watch) }] })), 'find nosort');
    o += '<h4>Choosing: size, subscription, quantity, cart</h4><p class="meta">Mostly done by people who go on to buy. A low "Then went on" here is the thing to look into.</p>' + acts('choosing');
    o += '<h4>Looking for reassurance: questions, photos, reviews, video</h4><p class="meta">Mostly done by people who are not sure yet. Each one is something the page had not settled for them.</p>' + acts('reassurance');
    o += rates('Subscribe or one-off: switching', 'One row per pattern of taps on a page view. The last two rows are the same page views again, split by the option tapped last.', h.subscribe);
    o += rates('Last size tapped', '', h.sizes);
    o += rates('Trading up or down in size', 'Lens cannot see which size was selected when the page opened, so direction is only known between taps.', h.size_moves);
    if (h.themes.length) o += '<h4>Questions by theme</h4><p class="meta">A page view that opened two panels in a theme counts once per panel.</p>' +
      grid(['Theme', 'Panels', 'Opens', 'Then went on', 'Bought', 'Left on it', 'Most opened'], h.themes.map((t) => ({ cells: [t.theme, t.questions, t.opens, p(t.went_on_pct), p(t.bought_pct), t.left_on_it, t.most_opened] })));
    if (h.questions.length) o += '<h4>Questions and info panels opened</h4><p class="meta">Each one is something the visitor needed answered before deciding.</p>' +
      grid(['Question or panel', 'Theme', 'Opens', 'Page views', 'Then went on', 'Bought', 'Left on it'], h.questions.map((q) => ({ thin: q.page_views < 30, cells: [q.question, q.theme, q.opens, q.page_views, p(q.went_on_pct), p(q.bought_pct), q.left_on_it] })));
    if (h.review_taps.length) o += '<h4>What they tapped in the reviews</h4>' +
      grid(['Tapped', 'Taps', 'Page views', 'Then went on', 'Bought'], h.review_taps.map((r) => ({ cells: [r.tapped, r.taps, r.page_views, p(r.went_on_pct), p(r.bought_pct)] })));
    return o;
  }
  // "Watch" on a hesitation row: the Recordings tab, filtered to visits that did it and did not buy.
  $('#insOut').addEventListener('click', (e) => {
    const a = e.target.closest('a.watch');
    if (!a) return;
    $('#flag').value = a.dataset.flag;
    $('#seg').value = 'nonbuyers';
    state.vid = ''; state.ad = '';
    $('#tabs button[data-tab="rec"]').click();
  });
  // Changing a date, a device or any other control redraws the page where the reader is, never from the top:
  // the old numbers stay on screen (faded) until the new ones arrive, and the section being read is put back
  // in the same spot once they do. Keep it that way.
  let insY = 0, insSeq = 0, insHands = 0; // insHands counts scrolls by hand, so a late section never moves a page the reader has since moved
  const insHeads = () => [...document.querySelectorAll('#insOut h3, #insOut h4')];
  const headKey = (h) => h.tagName + h.textContent.split(':')[0].trim();
  function insPlace() {
    const sc = $('#insScroll'), top = sc.getBoundingClientRect().top, heads = insHeads();
    // The section being read: the first heading in the top half of the screen, else the last one scrolled past.
    const cur = heads.find((h) => { const y = h.getBoundingClientRect().top - top; return y >= 0 && y < sc.clientHeight / 2; }) ||
      heads.filter((h) => h.getBoundingClientRect().top < top).pop();
    const mark = { key: cur && sc.scrollTop > 0 ? headKey(cur) : '', off: cur ? cur.getBoundingClientRect().top - top : 0, y: sc.scrollTop, hands: insHands };
    return () => {
      if (mark.hands !== insHands) return;
      const h = mark.key && insHeads().find((n) => headKey(n) === mark.key);
      if (h) sc.scrollTop += h.getBoundingClientRect().top - sc.getBoundingClientRect().top - mark.off;
      else sc.scrollTop = mark.y;
    };
  }
  async function loadInsights() {
    const out = $('#insOut'), seq = ++insSeq;
    if ($('#adsBox')) out.classList.add('busy'); else out.innerHTML = '<p class="meta">Loading…</p>';
    let x;
    try { x = await api('/api/insights', { from: $('#from').value, to: $('#to').value, dev: $('#dev').value }); }
    finally { if (seq === insSeq) out.classList.remove('busy'); }
    if (seq !== insSeq) return; // a newer request is on its way
    const keep = insPlace();
    const was = (id) => ($(id) && !/Loading…<\/p>$/.test($(id).innerHTML) ? $(id).innerHTML : ''); // what a late section showed before, kept until its new numbers land
    const oldPred = was('#predBox'), oldBuy = was('#buyBox');
    const adsWas = $('#adsTable .adsw'), adsAt = adsWas ? [adsWas.scrollLeft, adsWas.scrollTop] : null;
    const p = (v) => (v == null ? '' : v + '%'), money = (v) => (v == null ? '' : SYM + v);
    out.innerHTML =
      tbl('Funnel, visit by visit', x.checkout_pixel_connected ? 'Checkout steps come from the Shopify checkout pixel.' : 'The Shopify checkout pixel is not connected yet, so nothing is known between the Checkout tap and the order.',
        ['Step', 'Visits', 'Of all visits', 'Of previous step'], x.funnel.map((s) => [s.step, s.visits, p(s.of_all_visits_pct), p(s.of_previous_step_pct)]), true) +
      tbl('Buyers versus non-buyers', 'A buyer visit is ' + x.buyers_vs_non_buyers.buyer_means + '. ' + x.buyers_vs_non_buyers.buyers + ' buyer visits, ' + x.buyers_vs_non_buyers.non_buyers + ' others (visits from the last 7 days can still become buyer visits).' + (x.buyers_vs_non_buyers.buyers < 30 ? ' Fewer than 30 buyers: treat the buyers column as anecdote.' : ''),
        ['Measure', 'Buyers', 'Non-buyers'], x.buyers_vs_non_buyers.rows.map((r) => [r.measure, r.buyers, r.non_buyers]), true) +
      (oldPred ? '<div id="predBox" class="busy">' + oldPred + '</div>' : '<div id="predBox"><h3>What predicts a purchase</h3><p class="meta">Loading…</p></div>') +
      (oldBuy ? '<div id="buyBox" class="busy">' + oldBuy + '</div>' : '<div id="buyBox"><h3>What buyers looked at before buying: new against existing customers</h3><p class="meta">Loading…</p></div>') +
      '<div id="adsBox"></div>' +
      tbl('Speed as the visitor felt it', 'Landing page views, grouped by how long the first content took to appear.',
        ['Page appeared after', 'Landing views', 'Bounced', 'Tapped Add to cart', 'Avg active'], x.speed.by_first_paint.map((s) => [s.page_appeared_after, s.landing_views, p(s.bounced_pct), p(s.tapped_add_to_cart_pct), s.avg_active_sec + 's'])) +
      tbl('Speed by browser', 'Milliseconds. iPhones do not report main content or first tap delay.',
        ['Browser', 'Landing views', 'Page appeared', 'Main content', 'Fully loaded', 'First tap delay'], x.speed.by_browser.map((s) => [s.browser, s.landing_views, s.page_appeared_ms, s.main_content_ms, s.fully_loaded_ms, s.first_tap_delay_ms])) +
      '<div id="hesBox">' + hesitationHtml(x.hesitation_detail) + '</div>' +
      tbl('Size and purchase options tapped', 'By the wording on the option.', ['Option', 'Taps', 'Page views'], x.options_tapped.map((s) => [s.option, s.taps, s.page_views]));
    adsData = x.ads;
    drawAds(true);
    if (adsAt && $('#adsTable .adsw')) { $('#adsTable .adsw').scrollLeft = adsAt[0]; $('#adsTable .adsw').scrollTop = adsAt[1]; }
    keep();
    // The two slower sections sit above the ad table: when each lands, put the reader back where they were.
    const late = (id, load, title) => load().catch((e) => { if (e.message !== 'key' && seq === insSeq && $(id)) $(id).innerHTML = '<h3>' + title + '</h3><p class="meta">Could not load: ' + esc(e.message) + '</p>'; })
      .then(() => { if (seq !== insSeq) return; if ($(id)) $(id).classList.remove('busy'); keep(); });
    late('#predBox', loadPredict, 'What predicts a purchase');
    late('#buyBox', loadBuyerPatterns, 'What buyers looked at before buying');
    const sw = x.spend_window || {};
    $('#adsSpendNote').textContent = 'Spend counts only the hours Lens was recording: from ' + when(Date.parse(sw.from)) + (sw.newest_hour_from_meta ? ' to ' + when(Date.parse(sw.newest_hour_from_meta)) + ' (the newest hour Meta has reported)' : '') + '.';
  }


  // ---------- insights: the list of sections down the side ----------
  // Built from the headings on the page, so a new section shows up here without being listed anywhere.
  let navSig = '', navHeads = [], navPick = -1; // navPick = the section just clicked, kept lit until the reader scrolls by hand
  const navLabel = (t) => { t = t.split(':')[0].trim(); return t.length > 46 ? t.slice(0, 44).trim() + '…' : t; };
  function buildInsNav() {
    const heads = [...document.querySelectorAll('#insOut h3, #insOut h4')].filter((h) => h.textContent.trim());
    const sig = heads.map((h) => h.tagName + h.textContent).join('|');
    if (sig === navSig && heads.every((h, i) => h === navHeads[i])) return;
    navSig = sig;
    navHeads = heads;
    navPick = -1;
    $('#insNav').innerHTML = '<div class="navt">On this page</div>' + heads.map((h, i) => '<a data-i="' + i + '"' + (h.tagName === 'H4' ? ' class="sub"' : '') + ' title="' + esc(h.textContent.trim()) + '">' + esc(navLabel(h.textContent)) + '</a>').join('');
    markInsNav();
  }
  // Light up the section at the top of the screen.
  function markInsNav() {
    const top = $('#insScroll').getBoundingClientRect().top + 60;
    let cur = 0;
    navHeads.forEach((h, i) => { if (h.getBoundingClientRect().top <= top) cur = i; });
    // The last few sections cannot reach the top of the screen (the page ends first), so a clicked one stays lit.
    if (navPick >= 0 && navPick < navHeads.length) cur = navPick;
    // On a narrow screen sub-sections are hidden, so light up the section they sit under.
    const links = [...document.querySelectorAll('#insNav a')];
    let main = cur;
    while (main > 0 && navHeads[main].tagName === 'H4') main--;
    links.forEach((a, i) => a.classList.toggle('on', i === cur || (i === main && getComputedStyle(links[cur]).display === 'none')));
    const on = links[getComputedStyle(links[cur] || document.body).display === 'none' ? main : cur];
    if (on && on.scrollIntoView && (on.offsetTop < $('#insNav').scrollTop || on.offsetTop + on.offsetHeight > $('#insNav').scrollTop + $('#insNav').clientHeight || on.offsetLeft < $('#insNav').scrollLeft || on.offsetLeft + on.offsetWidth > $('#insNav').scrollLeft + $('#insNav').clientWidth)) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  $('#insNav').addEventListener('click', (e) => {
    const a = e.target.closest('a[data-i]');
    const h = a && navHeads[+a.dataset.i];
    if (h) { insHands++; navPick = +a.dataset.i; h.scrollIntoView({ block: 'start' }); markInsNav(); } // a straight jump: the page is long, and a slow glide lands in the wrong place when a table is still loading
  });
  let navTick = 0;
  ['wheel', 'touchstart', 'keydown', 'mousedown'].forEach((ev) => $('#insScroll').addEventListener(ev, () => { navPick = -1; insHands++; }, { passive: true }));
  $('#insScroll').addEventListener('scroll', () => { if (!navTick) navTick = requestAnimationFrame(() => { navTick = 0; if (navHeads.length) markInsNav(); }); }, { passive: true });
  // Sections fill in at different times (ads, predictions, buyers): rebuild the list whenever the page changes.
  let navTimer = 0;
  new MutationObserver(() => { clearTimeout(navTimer); navTimer = setTimeout(buildInsNav, 120); }).observe($('#insOut'), { childList: true, subtree: true });

  // By Meta ad, with filters: campaign, ad set, ad name, and a choice of what each row is.
  let adsData = [];
  const adsF = { campaign: '', adset: '', q: '', by: 'ad', sort: 'visits', dir: 'desc', min: 0 };
  function drawAds(rebuild) {
    const box = $('#adsBox');
    if (!box) return;
    const uniq = (list) => [...new Set(list.filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const inCampaign = adsData.filter((a) => !adsF.campaign || a.campaign === adsF.campaign);
    if (adsF.adset && !inCampaign.some((a) => a.ad_set === adsF.adset)) adsF.adset = '';
    const words = adsF.q.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = inCampaign.filter((a) => (!adsF.adset || a.ad_set === adsF.adset) && words.every((w) => (a.ad + ' ' + a.ad_id).toLowerCase().includes(w)));
    // Roll the filtered ads up to the chosen level.
    const keyOf = { ad: (a) => a.ad_id, adset: (a) => a.campaign + '|' + a.ad_set, campaign: (a) => a.campaign }[adsF.by];
    const groups = new Map();
    const add = (g, a) => {
      g.ads++; g.ids.push(a.ad_id); g.visits += a.visits; g.orders += a.orders || 0; g.revenue += a.linked_revenue || 0;
      g.newc += a.new_customers || 0; g.retc += a.existing_customers || 0; g.subo += a.new_subscriptions || 0; g.subn += a.new_subscriptions_new_customers || 0; g.subr += a.new_subscriptions_existing_customers || 0; g.oneo += a.one_off_purchases || 0;
      if (a.spend != null) { g.spend += a.spend; g.hasSpend = true; }
      ['bounced', 'past_first', 'add_to_cart', 'checkout', 'active'].forEach((k) => { g[k] += (a.n && a.n[k]) || 0; });
    };
    const blank = (a) => ({ ad: a ? a.ad : '', ad_set: a ? a.ad_set : '', campaign: a ? a.campaign : '', ads: 0, ids: [], visits: 0, orders: 0, newc: 0, retc: 0, subo: 0, subn: 0, subr: 0, oneo: 0, revenue: 0, spend: 0, hasSpend: false, bounced: 0, past_first: 0, add_to_cart: 0, checkout: 0, active: 0 });
    const total = blank();
    rows.forEach((a) => { const k = keyOf(a); if (!groups.has(k)) groups.set(k, blank(a)); add(groups.get(k), a); add(total, a); });
    const P = (n, d) => (d ? Math.round((n / d) * 1000) / 10 + '%' : ''), M = (v) => SYM + (v >= 100 ? Math.round(v).toLocaleString() : (Math.round(v * 100) / 100).toFixed(2));
    const nameOf = (g) => (adsF.by === 'ad' ? g.ad : adsF.by === 'adset' ? g.ad_set : g.campaign);
    const z = (v, html) => (v ? html : '<span class="zero">' + html + '</span>'); // zeros step back so real numbers stand out
    // A purchase count you can click to see who the customers were.
    const who = (g, n, type, total) => (n ? '<a class="who" data-ads="' + esc(g.ids.join(',')) + '" data-type="' + type + '" data-what="' + esc(total ? 'all ads shown' : nameOf(g)) + '" title="See who these customers are"><b>' + n + '</b></a>' : '<span class="zero">0</span>');
    // Colour: the stronger the tint, the more that number matters. Red = losing people, green = buying.
    // The tint is laid over the cell's own solid colour (a background image, not a new background), so rows scrolling
    // under the pinned totals row never show through a coloured cell.
    const tint = (rgb, strength) => { const c = 'rgba(' + rgb + ',' + Math.min(0.5, strength).toFixed(2) + ')'; return strength > 0.05 ? ' style="background-image:linear-gradient(' + c + ',' + c + ')"' : ''; };
    const shown = [...groups.values()].filter((g) => g.visits >= adsF.min);
    const maxVisits = Math.max(1, ...shown.map((g) => g.visits)), maxRev = Math.max(1, ...shown.map((g) => g.revenue));
    // Every column: heading, the value it sorts on (null always sorts last), what it shows, and its colour.
    const cols = [
      { k: 'name', label: { ad: 'Ad', adset: 'Ad set', campaign: 'Campaign' }[adsF.by], txt: 1, v: (g) => nameOf(g).toLowerCase(),
        h: (g, total) => (total ? '<div class="nm">Total of ' + shown.length + ' ' + { ad: 'ad', adset: 'ad set', campaign: 'campaign' }[adsF.by] + (shown.length === 1 ? '' : 's') + '</div>'
          : '<div class="nm" title="' + esc(nameOf(g)) + '">' + esc(nameOf(g)) + '</div>' +
            (adsF.by === 'ad' ? '<div class="sub2" title="' + esc(g.ad_set + ' · ' + g.campaign) + '">' + esc(g.ad_set) + ' · ' + esc(g.campaign) + '</div>'
              : adsF.by === 'adset' ? '<div class="sub2">' + esc(g.campaign) + ' · ' + g.ads + ' ad' + (g.ads === 1 ? '' : 's') + '</div>' : '<div class="sub2">' + g.ads + ' ad' + (g.ads === 1 ? '' : 's') + '</div>') +
            (g.visits ? '<a class="rec" data-ads="' + esc(g.ids.join(',')) + '" data-what="' + esc({ ad: 'ad', adset: 'ad set', campaign: 'campaign' }[adsF.by] + ' ' + nameOf(g)) + '">Watch recordings</a>' : '')) },
      { k: 'visits', grp: 'Traffic', label: 'Visits', tip: 'Visits that started on this ad', v: (g) => g.visits,
        h: (g) => '<b>' + g.visits + '</b>', st: (g, total) => (total ? '' : ' style="background:linear-gradient(90deg,rgba(47,107,69,.16) ' + Math.round((g.visits / maxVisits) * 100) + '%,transparent 0)"') },
      { k: 'bounced', grp: 'Traffic', label: 'Bounced', tip: 'Left with under 3 seconds of activity', v: (g) => (g.visits ? g.bounced / g.visits : null), h: (g) => P(g.bounced, g.visits),
        st: (g) => tint('179,56,44', g.visits ? Math.max(0, g.bounced / g.visits - 0.4) * 0.8 : 0) },
      { k: 'past', grp: 'Traffic', label: 'Scrolled', tip: 'Scrolled past the first screen', v: (g) => (g.visits ? g.past_first / g.visits : null), h: (g) => z(g.past_first, P(g.past_first, g.visits)) },
      { k: 'active', grp: 'Traffic', label: 'Active', tip: 'Average active seconds per visit', v: (g) => (g.visits ? g.active / g.visits : null), h: (g) => (g.visits ? z(g.active, Math.round(g.active / g.visits) + 's') : '') },
      { k: 'cart', grp: 'Buying', label: 'Carts', tip: 'Visits where an item was added to the cart', v: (g) => g.add_to_cart, h: (g) => z(g.add_to_cart, g.add_to_cart + ' <span class="sub">' + P(g.add_to_cart, g.visits) + '</span>') },
      { k: 'checkout', grp: 'Buying', label: 'Checkout', tip: 'Visits that reached the checkout', v: (g) => g.checkout, h: (g) => z(g.checkout, g.checkout + ' <span class="sub">' + P(g.checkout, g.visits) + '</span>') },
      { k: 'orders', grp: 'Buying', label: 'Purchases', tip: 'Orders tied to these visits. Click a number to see the customers', v: (g) => g.orders, h: (g, total) => who(g, g.orders, '', total) },
      { k: 'oneo', grp: 'Buying', label: 'One-off', tip: 'Purchases with no subscription line: a one-off order. Click a number to see the customers', v: (g) => g.oneo, h: (g, total) => who(g, g.oneo, 'oneoff', total) },
      { k: 'subn', grp: 'Buying', label: 'New sub · new cust.', tip: 'New subscriptions by NEW customers (their first ever order, per Shopify). Click a number to see the customers', v: (g) => g.subn,
        h: (g, total) => who(g, g.subn, 'subnew', total) + (g.orders - g.subo - g.oneo > 0 ? ' <span class="sub" title="Purchases not checked yet for one-off or subscription (checked every 10 minutes)">+' + (g.orders - g.subo - g.oneo) + '?</span>' : ''),
        st: (g, total) => (total ? '' : tint('193,159,66', g.subn ? 0.14 + Math.min(0.25, g.subn * 0.06) : 0)) },
      { k: 'subr', grp: 'Buying', label: 'New sub · existing cust.', tip: 'New subscriptions by EXISTING customers (they had ordered before, per Shopify). Click a number to see the customers', v: (g) => g.subr,
        h: (g, total) => who(g, g.subr, 'subret', total) + (g.subo - g.subn - g.subr > 0 ? ' <span class="sub" title="Subscriptions whose customer is not labelled new or existing yet (labels update every 10 minutes)">+' + (g.subo - g.subn - g.subr) + '?</span>' : ''),
        st: (g, total) => (total ? '' : tint('193,159,66', g.subr ? 0.1 + Math.min(0.2, g.subr * 0.05) : 0)) },
      { k: 'newc', grp: 'Buying', label: 'New cust.', tip: 'Purchases by NEW customers: Shopify says this was their first ever order', v: (g) => g.newc, h: (g, total) => who(g, g.newc, 'new', total),
        st: (g, total) => (total ? '' : tint('43,92,138', g.newc ? 0.12 + Math.min(0.25, g.newc * 0.06) : 0)) },
      { k: 'retc', grp: 'Buying', label: 'Existing cust.', tip: 'Purchases by EXISTING customers: Shopify says they had ordered before', v: (g) => g.retc, h: (g, total) => (g.retc ? who(g, g.retc, 'returning', total) : '<span class="zero">0</span>') + (g.orders - g.newc - g.retc > 0 ? ' <span class="sub" title="Purchases not labelled yet (labels update every 10 minutes)">+' + (g.orders - g.newc - g.retc) + '?</span>' : '') },
      { k: 'conv', grp: 'Buying', label: 'Conv.', tip: 'Conversion rate: purchases divided by visits', v: (g) => (g.visits ? g.orders / g.visits : null), h: (g) => z(g.orders, '<b>' + P(g.orders, g.visits) + '</b>'),
        st: (g) => tint('47,107,69', g.visits ? (g.orders / g.visits) * 2.5 : 0) },
      { k: 'revenue', grp: 'Money', label: 'Revenue', tip: 'Value of the orders tied to these visits', v: (g) => g.revenue, h: (g) => z(g.revenue, '<b>' + M(g.revenue) + '</b>'),
        st: (g, total) => (total ? '' : tint('47,107,69', (g.revenue / maxRev) * 0.3)) },
      { k: 'spend', grp: 'Money', label: 'Spend', tip: 'Meta spend for the hours Lens was recording', v: (g) => (g.hasSpend ? g.spend : null), h: (g) => (g.hasSpend ? M(g.spend) : '<span class="zero">n/a</span>') },
      { k: 'cpp', grp: 'Money', label: SYM + ' / purchase', tip: 'Spend divided by purchases', v: (g) => (g.hasSpend && g.orders ? g.spend / g.orders : null), h: (g) => (g.hasSpend && g.orders ? M(g.spend / g.orders) : '') },
      { k: 'cpn', grp: 'Money', label: SYM + ' / new cust.', tip: 'Spend divided by new-customer purchases', v: (g) => (g.hasSpend && g.newc ? g.spend / g.newc : null), h: (g) => (g.hasSpend && g.newc ? M(g.spend / g.newc) : '') },
      { k: 'roas', grp: 'Money', label: 'Return', tip: 'Revenue divided by spend (orders tied to visits only)', v: (g) => (g.hasSpend && g.spend ? g.revenue / g.spend : null), h: (g) => (g.hasSpend && g.spend ? z(g.revenue, (Math.round((g.revenue / g.spend) * 100) / 100).toFixed(2) + 'x') : ''),
        st: (g) => tint('47,107,69', g.hasSpend && g.spend ? Math.min(0.4, (g.revenue / g.spend) * 0.1) : 0) },
    ];
    // Subscriptions switched off in the brand file: no one-off / new subscription columns.
    if (!(BRAND.integrations || {}).subscriptions) for (let i = cols.length - 1; i >= 0; i--) if (['oneo', 'subn', 'subr'].includes(cols[i].k)) cols.splice(i, 1);
    // Click a column heading to sort by it: first click highest first, second click lowest first.
    const col = cols.find((c) => c.k === adsF.sort) || cols.find((c) => c.k === 'visits');
    const dir = adsF.dir === 'asc' ? 1 : -1;
    const list = shown.sort((a, b) => {
      const x = col.v(a), y = col.v(b);
      if (x == null || y == null) return (x == null) - (y == null); // blanks last, whichever way
      return (x < y ? -1 : x > y ? 1 : 0) * dir || b.visits - a.visits;
    });
    const hiddenThin = groups.size - shown.length;
    const totalShown = blank();
    rows.forEach((a) => { if (groups.get(keyOf(a)).visits >= adsF.min) add(totalShown, a); });
    const tr = (g, total) => '<tr class="' + (total ? 'total' : g.visits < 5 ? 'thin' : '') + '">' +
      cols.map((c) => '<td class="' + (c.txt ? 'txt' : 'num') + (c.k === col.k ? ' sorted' : '') + '"' + (c.st ? c.st(g, total) : '') + '>' + c.h(g, total) + '</td>').join('') + '</tr>';
    const span = (name) => cols.filter((c) => c.grp === name).length;
    const table = '<div class="tw adsw"><table class="ads"><thead>' +
      '<tr class="grp"><th class="txt"></th><th colspan="' + span('Traffic') + '">Traffic</th><th colspan="' + span('Buying') + '">Buying</th><th colspan="' + span('Money') + '">Money</th></tr>' +
      '<tr class="hd">' + cols.map((c) => '<th class="sortable' + (c.txt ? ' txt' : ' num') + '" data-k="' + c.k + '"' + (c.k === col.k ? ' data-dir="' + (dir === 1 ? 'asc' : 'desc') + '"' : '') + ' title="' + esc((c.tip ? c.tip + '. ' : '') + 'Click to sort high to low, again for low to high') + '">' + esc(c.label) + '</th>').join('') + '</tr>' +
      tr(totalShown, true) + '</thead><tbody>' + list.map((g) => tr(g, false)).join('') + '</tbody></table></div>' +
      (hiddenThin ? '<p class="meta">' + hiddenThin + ' with fewer than ' + adsF.min + ' visits hidden.</p>' : '') +
      '<p class="meta">Faded rows have fewer than 5 visits: too few to judge. Bar behind Visits = share of the busiest row. Red = high bounce, green = buying, ochre = new subscriptions, blue = new customers. One-off and the two New sub columns split Purchases by what was bought (any subscription line on the order makes it a new subscription); new subscriptions are then split by new or existing customer. New and existing customer follow Shopify: new means it was their first ever order.</p>';
    if (rebuild || !$('#adsFilters')) {
      const opt = (v, t, sel) => '<option value="' + esc(v) + '"' + (v === sel ? ' selected' : '') + '>' + esc(t) + '</option>';
      box.innerHTML = '<h3>By Meta ad</h3><p class="meta">Each visit is credited to the ad on its first page. Purchases and revenue are orders tied to that visit, so they run below Meta and Shopify. Conversion rate is purchases divided by visits. <span id="adsSpendNote"></span></p>' +
        '<div class="aibar" id="adsFilters">' +
        '<label>Campaign <select id="adsCampaign">' + opt('', 'All campaigns', adsF.campaign) + uniq(adsData.map((a) => a.campaign)).map((c) => opt(c, c, adsF.campaign)).join('') + '</select></label>' +
        '<label>Ad set <select id="adsAdset"></select></label>' +
        '<label>Ad name <input type="search" id="adsQ" placeholder="contains…" value="' + esc(adsF.q) + '"></label>' +
        '<span class="seg" id="adsBy">' + ['ad', 'adset', 'campaign'].map((b) => '<button type="button" data-by="' + b + '"' + (b === adsF.by ? ' class="on"' : '') + '>' + { ad: 'By ad', adset: 'By ad set', campaign: 'By campaign' }[b] + '</button>').join('') + '</span>' +
        '<label>Show <select id="adsMin">' + opt('0', 'everything', String(adsF.min)) + opt('5', '5+ visits', String(adsF.min)) + opt('10', '10+ visits', String(adsF.min)) + opt('25', '25+ visits', String(adsF.min)) + '</select></label>' +
        '<span class="count">Click any column heading to sort high to low; click again for low to high.</span>' +
        '<button class="btn ghost small" id="adsClear" type="button">Clear</button></div><div id="adsTable"></div>';
      $('#adsCampaign').onchange = (e) => { adsF.campaign = e.target.value; drawAds(); };
      $('#adsAdset').onchange = (e) => { adsF.adset = e.target.value; drawAds(); };
      $('#adsQ').oninput = (e) => { adsF.q = e.target.value; drawAds(); };
      $('#adsBy').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; adsF.by = b.dataset.by; document.querySelectorAll('#adsBy button').forEach((x) => x.classList.toggle('on', x === b)); drawAds(); };
      $('#adsMin').onchange = (e) => { adsF.min = +e.target.value; drawAds(); };
      $('#adsClear').onclick = () => { adsF.campaign = adsF.adset = adsF.q = ''; adsF.min = 0; drawAds(true); };
    }
    // The ad set list follows the campaign chosen.
    const sets = uniq(inCampaign.map((a) => a.ad_set));
    $('#adsAdset').innerHTML = '<option value="">All ad sets</option>' + sets.map((v) => '<option value="' + esc(v) + '"' + (v === adsF.adset ? ' selected' : '') + '>' + esc(v) + '</option>').join('');
    const adsOld = $('#adsTable .adsw'), adsLeft = adsOld ? adsOld.scrollLeft : 0; // keep the columns being read in view
    $('#adsTable').innerHTML = adsData.length ? table : '<p class="meta">No visits with a Meta ad id in this range.</p>';
    if (adsLeft && $('#adsTable .adsw')) $('#adsTable .adsw').scrollLeft = adsLeft;
    $('#adsTable').onclick = (e) => {
      const w = e.target.closest('a.who');
      if (w) { showBuyers(w.dataset.ads, w.dataset.type, w.dataset.what); return; }
      const rec = e.target.closest('a.rec');
      if (rec) { // jump to the recordings that started on this ad, ad set or campaign
        state.ad = rec.dataset.ads;
        state.adName = rec.dataset.what;
        state.vid = '';
        $('#flag').value = ''; // every visit, so the count matches the table
        $('#pathQ').value = ''; $('#orderQ').value = '';
        document.querySelector('#tabs button[data-tab=rec]').click();
        return;
      }
      const th = e.target.closest('th.sortable');
      if (!th) return;
      const textCol = th.dataset.k === 'name';
      if (adsF.sort === th.dataset.k) adsF.dir = adsF.dir === 'desc' ? 'asc' : 'desc';
      else { adsF.sort = th.dataset.k; adsF.dir = textCol ? 'asc' : 'desc'; } // names start A to Z, numbers start highest first
      drawAds();
    };
  }

  // Who bought: the customers behind a purchase count in the ad table. Names come live from Shopify.
  async function showBuyers(ads, type, what) {
    const box = $('#buyersBox'), body = $('#buyersBody');
    lastBuyers = [ads, type, what];
    const label = { new: 'New customers', returning: 'Existing customers', sub: 'New subscriptions', subnew: 'New subscriptions by new customers', subret: 'New subscriptions by existing customers', oneoff: 'One-off purchases', '': 'Purchases' }[type];
    $('#buyersTitle').textContent = label + ' from ' + what;
    body.innerHTML = '<p class="meta">Looking these customers up in Shopify…</p>';
    box.style.display = 'flex';
    try {
      const d = await api('/api/buyers', { from: $('#from').value, to: $('#to').value, dev: $('#dev').value, ad: ads, type: type });
      d.buyers.forEach((b) => { buyerInfo[b.sid] = b; });
      body.innerHTML = d.buyers.length ? '<table><tr><th>Customer</th><th>Order</th><th>Type</th><th>Bought</th><th class="num">Total</th><th></th></tr>' + d.buyers.map((b) =>
        '<tr><td><b>' + esc(b.customer) + '</b><div class="meta">' + esc(b.email) + (b.orders_to_date ? ' · ' + b.orders_to_date + ' order' + (b.orders_to_date === 1 ? '' : 's') + ' to date' : '') + '</div></td>' +
        '<td><a href="' + esc(b.url) + '" target="_blank" rel="noopener noreferrer">' + esc(b.order) + '</a><div class="meta">' + esc(when(Date.parse(b.when))) + '</div></td>' +
        '<td><span class="chip ' + (b.type === 'New customer' ? 'blue' : b.type === 'Existing customer' ? 'ochre' : 'grey') + '">' + esc(b.type) + '</span>' +
        (b.purchase ? '<div><span class="chip ' + (b.purchase === 'New subscription' ? 'ochre' : 'grey') + '">' + esc(b.purchase) + '</span></div>' : '') + '</td>' +
        '<td>' + esc(b.items.join(', ')) + '</td><td class="num">' + SYM + esc(b.total) + '</td>' +
        '<td><a class="buyer" data-sid="' + esc(b.sid) + '">What they looked at</a><br><a class="watch" data-order="' + esc(b.order_number) + '">Watch their visit</a></td></tr>').join('') + '</table>'
        : '<p class="meta">No purchases found for this row in these dates.</p>';
    } catch (err) {
      body.innerHTML = '<p class="meta">Could not load: ' + esc(err.message) + '</p>';
    }
  }
  $('#buyersBox').addEventListener('click', (e) => {
    const watch = e.target.closest('a.watch');
    if (watch) { // open that customer's visit in Recordings
      $('#buyersBox').style.display = 'none';
      state.ad = ''; state.vid = ''; state.openFirst = true;
      $('#flag').value = ''; $('#pathQ').value = ''; $('#orderQ').value = watch.dataset.order;
      document.querySelector('#tabs button[data-tab=rec]').click();
      return;
    }
    const one = e.target.closest('a.buyer');
    if (one) { showBuyer(one.dataset.sid); return; }
    if (e.target.id === 'buyerBack' && lastBuyers) { showBuyers.apply(null, lastBuyers); return; }
    if (e.target.id === 'buyerWatch') { // every recording by this buyer's browser
      $('#buyersBox').style.display = 'none';
      state.ad = ''; state.vid = e.target.dataset.vid;
      document.querySelector('#tabs button[data-tab=rec]').click();
      return;
    }
    if (e.target.id === 'buyersBox' || e.target.id === 'buyersClose') $('#buyersBox').style.display = 'none';
  });

  // ---------- buyers: what they looked at before buying ----------
  const buyerInfo = {}; // sid -> name, email, order: live from Shopify, kept only while this tab is open
  let lastBuyers = null; // the list a single buyer was opened from, for the Back button
  const span = (m) => (m == null ? '' : m < 90 ? Math.round(m) + ' min' : m < 2880 ? Math.round(m / 6) / 10 + ' hours' : Math.round(m / 144) / 10 + ' days');
  const typeChip = (label) => '<span class="chip ' + (label === 'New customer' ? 'blue' : label === 'Existing customer' ? 'ochre' : 'grey') + '">' + esc(label) + '</span>';
  const named = (sid) => { const i = buyerInfo[sid]; return i && i.customer && i.customer[0] !== '(' ? i : null; }; // "(no customer on the order)" is not a name
  const nice = (p) => { try { return decodeURI(p); } catch (e) { return p; } }; // /products/…%C2%AE… reads as ®
  const whoCell = (sid, fallback, order) => {
    const i = named(sid);
    return i ? '<b>' + esc(i.customer) + '</b><div class="meta">' + esc(i.email) + (i.email ? ' · ' : '') + esc(i.order) + '</div>' : '<b>' + esc(fallback) + '</b><div class="meta">' + esc(order) + '</div>';
  };
  // Plain two-group table: one row per thing, new customers beside existing customers.
  const sub = (title, note, head, rows) => '<h4>' + esc(title) + '</h4>' + (note ? '<p class="meta">' + esc(note) + '</p>' : '') + tbl('', '', head, rows);

  let buySeq = 0;
  async function loadBuyerPatterns() {
    if (!$('#buyBox')) return;
    const f = { from: $('#from').value, to: $('#to').value, dev: $('#dev').value };
    const mine = ++buySeq;
    const x = await api('/api/buyer-patterns', f);
    const box = $('#buyBox');
    if (!box || mine !== buySeq) return; // a newer request is on its way
    const b = x.buyers, P = (v) => v + '%';
    let h = '<h3>What buyers looked at before buying: new against existing customers</h3>';
    if (!b.total) { box.innerHTML = h + '<p class="meta">No purchases tied to a visit in these dates yet.</p>'; return; }
    h += '<p class="meta">' + b.total + ' purchases tied to a visit: <b>' + b.new_customers + ' new customers</b> (their first ever order, per Shopify), <b>' + b.existing_customers + ' existing customers</b>' +
      (b.not_labelled_yet ? ', ' + b.not_labelled_yet + ' not labelled yet (Shopify is checked every 10 minutes)' : '') + '. ' +
      'This is everything Lens saw each buyer do before the order: same browser, or another browser tied to the same Shopify customer. Earlier visits and other devices Lens could not tie to them are missing, so "visits before buying" is a minimum.' +
      (x.small_sample ? ' <b>Fewer than 30 buyers in a group: read differences as leads to check, not findings.</b>' : '') + '</p>';
    h += tbl('', '', ['Measure', 'New customers', 'Existing customers'], x.measures.map((m) => [m.measure, m.new_customers, m.existing_customers]), true);
    h += sub('Where on the page they spent their time', '"Looked at it" = ' + x.looked_at_means + '. Average seconds is across every buyer in the group, including those who never got to that section.',
      ['Section', 'Page', 'New: looked at it', 'New: avg sec', 'Existing: looked at it', 'Existing: avg sec'], x.sections.map((s) => [s.section, nice(s.page), P(s.new_buyers_pct), s.new_avg_sec, P(s.existing_buyers_pct), s.existing_avg_sec]));
    h += sub('FAQ and info panels they opened before buying', 'The share of buyers in each group who opened it at least once.',
      ['Question or panel', 'New buyers', 'New', 'Existing buyers', 'Existing'], x.faqs.map((q) => [q.question, q.new_buyers, P(q.new_buyers_pct), q.existing_buyers, P(q.existing_buyers_pct)]));
    h += sub('Pages they visited before buying', '', ['Page', 'New: visited', 'New: avg sec', 'Existing: visited', 'Existing: avg sec'], x.pages.map((p) => [nice(p.page), P(p.new_buyers_pct), p.new_avg_sec, P(p.existing_buyers_pct), p.existing_avg_sec]));
    if (x.options.length) h += sub('Sizes and purchase options they tapped', '', ['Option', 'Control', 'New buyers', 'Existing buyers'], x.options.map((o) => [o.option, o.kind, P(o.new_buyers_pct), P(o.existing_buyers_pct)]));
    h += sub('Where they came from', 'The first page Lens saw for each buyer.', ['Came from', 'New buyers', 'New', 'Existing buyers', 'Existing'], x.sources.map((s) => [s.came_from, s.new_buyers, P(s.new_buyers_pct), s.existing_buyers, P(s.existing_buyers_pct)]));
    h += '<h4>Buyer by buyer</h4><p class="meta">Click a buyer to see everything they looked at. Names come live from Shopify and are not stored in Lens.</p>' +
      '<div class="buyTools"><input type="search" id="buyQ" placeholder="Search name, email, order, ad, section or FAQ" autocomplete="off"><span class="meta" id="buyCount"></span></div><div id="buyListBox"></div>';
    box.innerHTML = h;
    buyRows = x.list;
    buyShown = BUY_FIRST;
    buyQ = '';
    buySort = { k: '', dir: 'desc' };
    drawBuyList();
    // Names, live from Shopify.
    api('/api/buyers', f).then((d) => {
      (d.buyers || []).forEach((i) => { buyerInfo[i.sid] = i; });
      drawBuyList();
    }).catch(() => {});
  }
  // Buyer by buyer: the first few, a Show more button, a search across every buyer (not just the ones showing),
  // and click-to-sort that sorts the whole list before it is cut down.
  const BUY_FIRST = 10, BUY_MORE = 25;
  let buyRows = [], buyShown = BUY_FIRST, buyQ = '', buySort = { k: '', dir: 'desc' };
  const BUY_COLS = [
    { k: 'who', label: 'Customer', v: (r) => ((named(r.sid) || {}).customer || r.user).toLowerCase() },
    { k: 'type', label: 'Type', v: (r) => r.type_label },
    { k: 'amount', label: 'Order', num: 1, v: (r) => r.amount },
    { k: 'visits', label: 'Visits', num: 1, v: (r) => r.visits },
    { k: 'pages', label: 'Pages', num: 1, v: (r) => r.page_views },
    { k: 'active', label: 'Active', num: 1, v: (r) => r.active_sec },
    { k: 'from', label: 'Came from', v: (r) => (r.came_from + ' ' + r.ad).toLowerCase() },
    { k: 'top', label: 'Spent longest on', v: (r) => (r.top_sections[0] || '').toLowerCase() },
    { k: 'faqs', label: 'FAQs opened', v: (r) => r.faqs.length },
    { k: '', label: '' },
  ];
  function drawBuyList() {
    const box = $('#buyListBox');
    if (!box) return;
    const words = buyQ.toLowerCase().split(/\s+/).filter(Boolean);
    const text = (r) => { const i = named(r.sid) || {}; return [i.customer, i.email, r.order, r.user, r.type_label, r.came_from, r.ad, r.device, r.top_sections.join(' '), r.faqs.join(' '), (i.items || []).join(' ')].join(' ').toLowerCase(); };
    const rows = words.length ? buyRows.filter((r) => { const t = text(r); return words.every((w) => t.includes(w)); }) : buyRows.slice();
    const col = BUY_COLS.find((c) => c.k && c.k === buySort.k);
    if (col) rows.sort((a, b) => { const x = col.v(a), y = col.v(b); return (x < y ? -1 : x > y ? 1 : 0) * (buySort.dir === 'asc' ? 1 : -1); });
    const shown = rows.slice(0, buyShown), left = rows.length - shown.length;
    $('#buyCount').textContent = (words.length ? rows.length + ' of ' + buyRows.length + ' buyers match' : buyRows.length + ' buyers') + (left > 0 ? ' · showing the first ' + shown.length : '') + (col ? '' : ' · newest first');
    box.innerHTML = rows.length ? '<div class="tw"><table id="buyList" class="nosort"><tr>' + BUY_COLS.map((c) => '<th' + (c.num ? ' class="num"' : '') + (c.k ? ' data-k="' + c.k + '"' : '') + (c.k && c.k === buySort.k ? ' data-dir="' + buySort.dir + '"' : '') + '>' + esc(c.label) + '</th>').join('') + '</tr>' +
      shown.map((v) => '<tr><td>' + whoCell(v.sid, v.user, v.order) + '</td><td>' + typeChip(v.type_label) + '</td>' +
        '<td class="num">$' + esc(v.amount) + '</td><td class="num">' + v.visits + '</td><td class="num">' + v.page_views + '</td><td class="num">' + secs(v.active_sec) + '</td>' +
        '<td>' + esc(v.came_from) + (v.ad ? '<div class="meta">' + esc(v.ad) + '</div>' : '') + '</td><td>' + esc(v.top_sections.join(', ')) + '</td><td>' + esc(v.faqs.join(' · ')) + '</td>' +
        '<td><a class="buyer" data-sid="' + esc(v.sid) + '">What they looked at</a></td></tr>').join('') + '</table></div>' +
      (left > 0 ? '<div class="buyMore"><button class="btn ghost" type="button" id="buyMore">Show ' + Math.min(BUY_MORE, left) + ' more</button>' + (left > BUY_MORE ? '<button class="btn ghost" type="button" id="buyAll">Show all ' + rows.length + '</button>' : '') + '</div>' : '')
      : '<p class="meta">No buyer matches "' + esc(buyQ) + '".</p>';
  }
  $('#insOut').addEventListener('input', (e) => {
    if (e.target.id !== 'buyQ') return;
    buyQ = e.target.value;
    buyShown = BUY_FIRST;
    drawBuyList();
  });
  $('#insOut').addEventListener('click', (e) => {
    if (e.target.id === 'buyMore') { buyShown += BUY_MORE; drawBuyList(); return; }
    if (e.target.id === 'buyAll') { buyShown = Infinity; drawBuyList(); return; }
    const th = e.target.closest('#buyList th[data-k]');
    if (!th) return;
    buySort = { k: th.dataset.k, dir: buySort.k === th.dataset.k && buySort.dir === 'desc' ? 'asc' : 'desc' };
    drawBuyList();
  });
  $('#insOut').addEventListener('click', (e) => {
    const a = e.target.closest('a.buyer');
    if (a) { lastBuyers = null; showBuyer(a.dataset.sid); }
  });
  $('#insOut').addEventListener('click', (e) => {
    const b = e.target.closest('#predSrcs button');
    if (!b) return;
    predSrc = b.dataset.src;
    loadPredict().catch((err) => console.error(err));
  });
  $('#recWho').addEventListener('click', (e) => {
    const a = e.target.closest('a.buyer');
    if (a) { lastBuyers = null; showBuyer(a.dataset.sid); }
  });


  // ---------- what predicts a purchase: did it against did not, prospects only ----------
  let predSrc = '', predSeq = 0; // '' = all sources, or meta / google / email / other
  async function loadPredict() {
    if (!$('#predBox')) return;
    const mine = ++predSeq;
    const x = await api('/api/predict', { from: $('#from').value, to: $('#to').value, dev: $('#dev').value, src: predSrc });
    const box = $('#predBox');
    if (!box || mine !== predSeq) return; // a newer request is on its way
    const p = x.prospects, chip = { strong: 'green', likely: 'blue', 'not clear': 'grey', 'too few to say': 'grey' };
    const rowsOf = (list, first) => '<div class="tw"><table class="pred"><tr><th>' + first + '</th><th class="num">Did it</th><th class="num">Bought</th><th class="num">Did not</th><th class="num">Bought</th><th class="num">Times as likely</th><th>Trust</th></tr>' +
      list.map((r) => '<tr' + (r.trust === 'too few to say' ? ' class="thin"' : '') + '><td>' + esc(r.behaviour) + (r.group && first === 'Behaviour' ? '<div class="meta">' + esc(r.group) + (r.newer_tag_only ? ' · newer tag only' : '') + '</div>' : '') + '</td>' +
        '<td class="num">' + r.did + '</td><td class="num" data-v="' + r.did_bought_pct + '"><b>' + r.did_bought_pct + '%</b> <span class="sub">' + r.did_bought + '</span></td>' +
        '<td class="num">' + r.did_not + '</td><td class="num" data-v="' + r.did_not_bought_pct + '">' + r.did_not_bought_pct + '% <span class="sub">' + r.did_not_bought + '</span></td>' +
        '<td class="num" data-v="' + (r.times_as_likely == null ? -1 : r.times_as_likely) + '">' + (r.times_as_likely == null ? '' : '<b>' + r.times_as_likely + 'x</b>') + '</td>' +
        '<td><span class="chip ' + chip[r.trust] + '">' + esc(r.trust) + '</span></td></tr>').join('') + '</table></div>';
    let h = '<h3>What predicts a purchase</h3><p class="meta"><b>' + p.visits + ' visits by people who were not yet customers; ' + p.bought + ' (' + p.bought_pct + '%) were by someone who then bought.</b> ' +
      'Bought = ' + esc(x.purchase_means) + '. ' + p.existing_customer_visits_left_out + ' visits by existing customers are left out, because they buy whatever the page does. ' +
      'Each row compares visits that did the thing with visits that did not.' + (x.small_sample ? ' <b>Fewer than 100 buyers so far: treat every row as a lead to check.</b>' : '') + '</p>' +
      '<p class="meta">Trust: ' + esc(x.trust_means) + ' These are patterns, not causes: use a row to choose what to test, then prove it with a split test. Orders Lens could not tie to a visit count as non-buyers, and visits from the last 7 days can still turn into purchases. ' +
      'Rows marked "newer tag only" compare just the ' + x.newer_tag.visits + ' visits since the tag update on 20 Nov (' + x.newer_tag.bought + ' bought).</p>';
    // One button per traffic source, each with its own visits and bought rate. Sources convert very differently,
    // so a row is only worth trusting if it also holds inside a source.
    h += '<div class="srcs" id="predSrcs">' + x.by_source.map((s) => '<button type="button" data-src="' + esc(s.key) + '"' + (s.key === x.source.key ? ' class="on"' : '') + '><b>' + esc(s.source) + '</b><span>' + s.visits + (s.visits === 1 ? ' visit · ' : ' visits · ') + s.bought_pct + '% bought</span></button>').join('') + '</div>' +
      '<p class="meta">Source = ' + esc(x.source_means) + '. Pick one to see what predicts a purchase inside that traffic only.</p>';
    if (!p.visits) { box.innerHTML = h + '<p class="meta">No visits from this source in these dates.</p>'; return; }
    if (x.source.key) h += '<h4>Inside ' + esc(x.source.label) + ' only</h4>';
    h += rowsOf(x.rows, 'Behaviour');
    if (x.faqs.length) h += '<h4>By FAQ or info panel opened</h4>' + rowsOf(x.faqs, 'Question or panel');
    if (x.pages.length) h += '<h4>By page visited</h4>' + rowsOf(x.pages.map((r) => Object.assign({}, r, { behaviour: nice(r.behaviour) })), 'Page');
    box.innerHTML = h;
  }

  // One buyer: everything Lens saw them do before the order.
  async function showBuyer(sid) {
    const box = $('#buyersBox'), body = $('#buyersBody');
    const title = () => { $('#buyersTitle').textContent = ((named(sid) || {}).customer || 'This buyer') + ': what they looked at before buying'; };
    title();
    body.innerHTML = '<p class="meta">Loading…</p>';
    box.style.display = 'flex';
    try {
      const d = await api('/api/buyer', { sid: sid });
      const b = d.buyer, s = b.summary, c = b.counts;
      if (!buyerInfo[sid]) { // opened from a recording: fetch the name now
        api('/api/who', { sid: sid }).then((w) => {
          const o = (w.orders || [])[0];
          if (o) { buyerInfo[sid] = { customer: o.customer, email: o.email, order: o.name, items: o.items }; title(); const el = $('#buyerWho'); if (el) el.innerHTML = head(); }
        }).catch(() => {});
      }
      const head = () => {
        const i = named(sid) || {};
        return '<b>' + esc(i.customer || 'User ' + b.user) + '</b> ' + esc(i.email || '') + ' ' + typeChip(b.type_label) + '<div class="meta">Order ' + esc(b.order) + ' · ' + SYM + esc(b.amount) + ' ' + esc(b.currency || '') + ' · ' + esc(when(b.ordered_at)) +
          (i.items && i.items.length ? ' · ' + esc(i.items.join(', ')) : '') + ' · user ' + esc(b.user) + '</div>';
      };
      const tile = (label, value, note) => '<div class="btile"><span>' + esc(label) + '</span><b>' + esc(value == null || value === '' ? 'n/a' : value) + '</b>' + (note ? '<i>' + esc(note) + '</i>' : '') + '</div>';
      const maxSec = Math.max(1, ...b.sections.map((x) => x.sec));
      let h = '<div class="bhead"><div id="buyerWho">' + head() + '</div><div>' + (lastBuyers ? '<a id="buyerBack">Back to the list</a> · ' : '') + '<a id="buyerWatch" data-vid="' + esc(b.vid) + '">Watch their recordings</a></div></div>';
      h += '<div class="btiles">' +
        tile('Visits before buying', s.visits, s.bought_on_first_visit ? 'bought on the first visit Lens saw' : b.journey_since_previous_order ? 'since their previous order' : '') +
        tile('Pages viewed', s.page_views) + tile('Active time on site', secs(s.active_sec)) + tile('First seen to order', span(s.minutes_first_seen_to_order)) +
        tile('Came from', s.came_from, s.ad || s.campaign || '') + tile('Landed on', nice(s.landing_page)) + tile('Device', s.devices.join(', '), s.browser) +
        tile('First Add to cart tap', s.secs_before_first_add_to_cart_tap == null ? null : 'after ' + secs(s.secs_before_first_add_to_cart_tap), 'on that page') +
        tile('Time in checkout', s.checkout_secs == null ? null : secs(s.checkout_secs)) + tile('FAQs opened', b.faqs.length) +
        tile('Dead / rage taps', s.dead_taps + ' / ' + s.rage_taps, s.script_errors ? s.script_errors + ' script errors' : '') + '</div>';
      const ns = b.newer_signals;
      if (ns) h += '<h4>Inside the top of the product page</h4><div class="btiles">' + tile('On the photos', secs(ns.photos)) + tile('On the title and description', secs(ns.title_description)) + tile('On the buy box', secs(ns.buy_box)) + tile('On the detail panels', secs(ns.details)) +
        tile('Came back up to the buy box', ns.back_to_buy_box + (ns.back_to_buy_box === 1 ? ' time' : ' times')) + tile('Video', ns.video_plays + (ns.video_plays === 1 ? ' play' : ' plays'), ns.video_sec ? secs(ns.video_sec) + ' watched' : '') +
        tile('Reviews', ns.reviews + ' swipes or taps') + tile('Left the tab and came back', ns.tab_returns + (ns.tab_returns === 1 ? ' time' : ' times')) + tile('In the cart on arrival', ns.cart_on_arrival + (ns.cart_on_arrival === 1 ? ' item' : ' items')) + '</div>';
      h += '<h4>Where they spent their time</h4><p class="meta">Active seconds with that section in the middle of the screen, added up over every visit before the order. Worked out from tenths of the page, so short sections are approximate.</p>' +
        (b.sections.length ? '<table><tr><th>Section</th><th>Page</th><th class="num">Active time</th><th class="num">Share</th><th></th></tr>' + b.sections.slice(0, 18).map((x) =>
          '<tr><td>' + esc(x.section) + '</td><td>' + esc(nice(x.page)) + '</td><td class="num">' + secs(x.sec) + '</td><td class="num">' + x.share_pct + '%</td><td class="tbarc"><div class="tbar" style="width:' + Math.round((x.sec / maxSec) * 100) + '%"></div></td></tr>').join('') + '</table>'
          : '<p class="meta">No section map for the pages they viewed, or they were not on a page long enough.</p>');
      h += '<h4>Questions and info panels they opened</h4>' + (b.faqs.length ? '<table><tr><th>Question or panel</th><th>Page</th><th class="num">Opens</th><th class="num">On visit</th></tr>' +
        b.faqs.map((q) => '<tr><td>' + esc(q.question) + '</td><td>' + esc(nice(q.page)) + '</td><td class="num">' + q.opens + '</td><td class="num">' + q.visit + '</td></tr>').join('') + '</table>' : '<p class="meta">None.</p>');
      h += '<h4>What they touched at the buy box</h4><p>' +
        [['Size taps', c.size_taps], ['Subscribe / one-off taps', c.subscribe_taps], ['Quantity changes', c.quantity_taps], ['Gallery taps', c.gallery_taps], ['Add to cart taps', c.add_to_cart_taps], ['Removed from cart', c.removed_from_cart], ['Checkout taps', c.checkout_taps]]
          .map((p) => '<span class="chip ' + (p[1] ? 'blue' : 'grey') + '">' + p[0] + ': ' + p[1] + '</span>').join(' ') + '</p>' +
        (b.options.length ? '<table><tr><th>Option tapped</th><th>Control</th><th class="num">Taps</th></tr>' + b.options.map((o) => '<tr><td>' + esc(o.option) + '</td><td>' + esc(o.kind) + '</td><td class="num">' + o.taps + '</td></tr>').join('') + '</table>' : '');
      h += '<h4>Pages</h4><table><tr><th>Page</th><th class="num">Views</th><th class="num">Active time</th><th class="num">Scrolled to</th></tr>' +
        b.pages.map((p) => '<tr><td>' + esc(nice(p.path)) + '</td><td class="num">' + p.views + '</td><td class="num">' + secs(p.active_sec) + '</td><td class="num">' + p.scrolled_pct + '%</td></tr>').join('') + '</table>';
      let lastVisit = 0;
      h += '<h4>Their path, page by page</h4><table><tr><th>Visit</th><th>When</th><th>Page</th><th class="num">Active</th><th class="num">Scrolled to</th><th>What they did</th></tr>' +
        b.timeline.map((t) => {
          const first = t.visit !== lastVisit;
          lastVisit = t.visit;
          return '<tr' + (first ? ' class="vstart"' : '') + '><td>' + (first ? '<b>' + t.visit + '</b>' : '') + '</td><td>' + esc(when(t.when)) + '</td><td>' + esc(nice(t.path)) + '<div class="meta">' + esc(t.device) + '</div></td><td class="num">' + secs(t.active_sec) + '</td><td class="num">' + (t.scrolled_pct == null ? '' : t.scrolled_pct + '%') + '</td><td>' + esc(t.did.join(' → ')) + '</td></tr>';
        }).join('') + '<tr class="vstart"><td></td><td>' + esc(when(b.ordered_at)) + '</td><td><b>Order ' + esc(b.order) + '</b></td><td></td><td></td><td>' + esc(b.checkout.map((x) => CO_STEP[x.step] || x.step).filter((v, k, a) => a.indexOf(v) === k).join(' → ')) + '</td></tr></table>';
      body.innerHTML = h;
    } catch (err) {
      body.innerHTML = '<p class="meta">Could not load: ' + esc(err.message) + '</p>';
    }
  }


  // ---------- AI report ----------
  let reportText = '';
  const reportParams = (format) => Object.assign(filters(), { host: '', dev: $('#dev').value || 'Mobile', pages: $('#aiPages').value, sessions: $('#aiVisits').value, format: format });
  const reportName = (ext) => 'lens-report-' + $('#from').value + '-to-' + $('#to').value + '-' + ($('#dev').value || 'Mobile').toLowerCase() + ($('#seg').value ? '-' + $('#seg').value : '') + '.' + ext;
  async function loadReport() {
    $('#aiInfo').textContent = 'Building…';
    reportText = await apiText('/api/report', reportParams('md'));
    $('#aiOut').textContent = reportText;
    $('#aiInfo').textContent = reportText.length.toLocaleString() + ' characters, roughly ' + Math.round(reportText.length / 4).toLocaleString() + ' tokens';
  }
  ['aiPages', 'aiVisits'].forEach((id) => $('#' + id).addEventListener('change', refresh));
  $('#aiCopy').addEventListener('click', (e) => copy(reportText, e.target));
  $('#aiDown').addEventListener('click', () => download(reportName('md'), reportText, 'text/markdown'));
  $('#aiJson').addEventListener('click', async () => download(reportName('json'), await apiText('/api/report', reportParams('json')), 'application/json'));

  // ---------- recordings ----------
  let player = null;
  async function loadSessions() {
    const d = await api('/api/sessions', state.vid ? { vid: state.vid } : Object.assign(filters(), { flag: $('#flag').value, path: $('#pathQ').value.trim(), order: $('#orderQ').value.trim(), ad: state.ad || '' }));
    $('#recCount').textContent = d.sessions.length === 200 ? '200+ visits (showing the latest 200)' : (d.sessions.length + (d.sessions.length === 1 ? ' visit' : ' visits')) + (state.vid ? '' : storeNote());
    $('#adBar').style.display = state.ad && !state.vid ? '' : 'none';
    if (state.ad && !state.vid) {
      $('#adBar').innerHTML = 'Only visits that started on the <b>' + esc(state.adName || 'chosen ads') + '</b>: ' + (d.sessions.length === 200 ? 'the latest 200' : d.sessions.length) + ' in these dates' + ($('#flag').value ? ' (also filtered: ' + esc($('#flag').selectedOptions[0].textContent) + ')' : '') + ' <button class="btn ghost small" id="adClear">Back to all visits</button>';
      $('#adClear').onclick = () => { state.ad = ''; refresh(); };
    }
    $('#userBar').style.display = state.vid ? '' : 'none';
    if (state.vid) {
      const pages = d.sessions.reduce((t, s) => t + s.pages, 0);
      $('#userBar').innerHTML = 'Everything by user <b>' + esc(userTag(state.vid)) + '</b> (all dates): ' + d.sessions.length + ' visit' + (d.sessions.length === 1 ? '' : 's') + ', ' + pages + ' page' + (pages === 1 ? '' : 's') +
        ' <button class="btn ghost small" id="userPlay">Play all in a row</button> <button class="btn ghost small" id="userClear">Back to all visits</button>';
      $('#userClear').onclick = () => { state.vid = ''; refresh(); };
      $('#userPlay').onclick = () => openSession({ vid: state.vid, ts: d.sessions.length ? d.sessions[d.sessions.length - 1].ts : Date.now() }).catch((err) => console.error(err));
    }
    $('#recList').innerHTML = d.sessions.map((s, i) => {
      const first = s.pvs[0] || {};
      const chips = [];
      (s.orders || []).forEach((o) => chips.push('<span class="chip green">Ordered ' + esc(o.name) + ' · ' + SYM + esc(Math.round(o.total)) + '</span>'));
      if (s.att || s.atc) chips.push('<span class="chip green">Add to cart</span>');
      if (s.checkout) chips.push('<span class="chip ' + (s.checkout === 'completed' ? 'green' : 'amber') + '">' + CO_STEP[s.checkout] + '</span>');
      else if (s.cot) chips.push('<span class="chip green">Checkout</span>');
      if (s.ctype === 'returning') chips.push('<span class="chip ochre">Returning customer</span>');
      if (s.ctype === 'new') chips.push('<span class="chip ochre">New customer</span>');
      if (s.customer) chips.push('<span class="chip blue">Logged-in customer</span>');
      if (s.klaviyo) chips.push('<span class="chip blue">On email list</span>');
      if (s.rage) chips.push('<span class="chip red">Rage taps ' + s.rage + '</span>');
      if (s.dead) chips.push('<span class="chip amber">Dead taps ' + s.dead + '</span>');
      if (s.errs) chips.push('<span class="chip blue">Script error</span>');
      if (!s.snap) chips.push('<span class="chip grey">' + (s.dur <= 4000 ? 'Left too fast to record' : 'No video') + '</span>');
      const depth = first.doc_h ? Math.min(100, Math.round((first.max_y / first.doc_h) * 100)) + '% scrolled' : '';
      return '<div class="row" data-i="' + i + '"><div class="top"><span>' + esc(when(s.ts)) + '</span><span>' + esc([storeName(first.host) ? storeName(first.host) + ' store' : '', s.dev, s.browser, s.country].filter(Boolean).join(' · ')) + '</span></div>' +
        '<div class="path">' + esc(first.path || '') + (s.pages > 1 ? ' <span class="meta">+' + (s.pages - 1) + ' more</span>' : '') + '</div>' +
        '<div class="meta">' + esc([secs(s.active) + ' active', depth, s.clicks + ' taps', s.src].filter(Boolean).join(' · ')) + '</div>' +
        '<div class="meta"><a class="user" data-vid="' + esc(s.vid) + '" title="Show everything this user has done">User ' + esc(userTag(s.vid)) + '</a>' + (s.user && s.user.visits > 1 ? ' · ' + s.user.visits + ' visits, ' + s.user.pages + ' pages in total' : '') + (s.split ? ' <span class="chip amber">Split visit</span>' : '') + '</div>' + chips.join('') + '</div>';
    }).join('') || '<div class="empty">No visits match these filters yet.</div>';
    if (state.openFirst) { // arrived from "Watch their visit": open it straight away
      state.openFirst = false;
      const firstRow = document.querySelector('#recList .row');
      if (firstRow && d.sessions.length) { firstRow.classList.add('on'); openSession(d.sessions[0]).catch((err) => console.error(err)); }
    }
    $('#recList').onclick = (e) => {
      const u = e.target.closest('a.user');
      if (u) { state.vid = u.dataset.vid; refresh(); return; }
      const row = e.target.closest('.row');
      if (!row) return;
      document.querySelectorAll('#recList .row').forEach((r) => r.classList.toggle('on', r === row));
      openSession(d.sessions[+row.dataset.i]).catch((err) => console.error(err));
    };
  }

  async function openSession(s) {
    $('#recEmpty').style.display = 'none';
    $('#recSummary').innerHTML = 'Loading…';
    $('#recWho').innerHTML = '';
    $('#recSize').textContent = '';
    $('#timeline').innerHTML = '';
    if (player) { try { player.$destroy(); } catch (e) {} player = null; }
    $('#playerBox').innerHTML = '';
    const whole = !s.sid; // no visit id = every visit by one user, in a row
    const d = await api('/api/session', whole ? { vid: s.vid } : { sid: s.sid });
    const recs = d.pvs.filter((p) => p.chunks > 0);
    const lists = await Promise.all(recs.map((p) => api('/api/events', { pv: p.id })));
    const events = cleanEvents([].concat.apply([], lists)).sort((a, b) => a.timestamp - b.timestamp);
    const f = d.pvs[0] || {};
    const visits = [...new Set(d.pvs.map((p) => p.sid))];
    $('#recSummary').innerHTML = (whole ? '<b>User ' + esc(userTag(s.vid)) + '</b> · all ' + visits.length + ' visit' + (visits.length === 1 ? '' : 's') + ' in a row · ' : '<b>' + esc(when(s.ts)) + '</b> · User ' + esc(userTag(f.vid)) + ' · ') + esc([f.dev, f.browser, f.os, f.country, f.w + '×' + f.h].filter(Boolean).join(' · ')) +
      (f.fcp ? ' · page appeared after ' + (f.fcp / 1000).toFixed(1) + 's' : '') +
      (f.src ? ' · from <b>' + esc(f.src) + '</b>' + (f.camp ? ' (' + esc(f.camp) + ')' : '') : f.ref ? ' · from ' + esc(f.ref) : '') +
      (whole ? '' : ' <button class="btn ghost small" id="visitCopy">Copy this visit for AI</button>');
    if (!whole) $('#visitCopy').onclick = async (e) => copy(await apiText('/api/transcript', { sid: s.sid }), e.target);
    // Who was it? Looked up live from Shopify and Klaviyo; Lens itself only holds ids.
    if (!whole && (s.customer || s.klaviyo || (s.orders || []).length)) {
      $('#recWho').innerHTML = 'Looking up who this was…';
      api('/api/who', { sid: s.sid }).then((w) => {
        const link = (url, text) => '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(text) + '</a>';
        const lines = [];
        if (w.customer) lines.push('<b>' + esc(w.customer.name || 'Customer') + '</b> ' + esc(w.customer.email) + ' · ' + w.customer.orders + ' orders, ' + SYM + Math.round(w.customer.spent) + ' spent · ' + link(w.customer.url, 'Shopify customer'));
        if (w.klaviyo) lines.push((w.customer ? 'Email list: ' : '<b>' + esc(w.klaviyo.name || 'On the email list') + '</b> ') + esc(w.klaviyo.email) + ' · ' + link(w.klaviyo.url, 'Klaviyo profile'));
        (w.orders || []).forEach((o) => lines.push('Order <b>' + esc(o.name) + '</b> · ' + SYM + esc(o.total) + ' ' + esc(o.currency) + ' · ' + esc(o.customer) + ' ' + esc(o.email) + ' · ' + esc(o.items.join(', ')) + ' · ' + link(o.url, 'Open order')));
        (w.notes || []).forEach((n) => lines.push('<span class="meta">' + esc(n) + '</span>'));
        if ((w.orders || []).length) lines.push('<a class="buyer" data-sid="' + esc(s.sid) + '">What this buyer looked at before buying</a>');
        $('#recWho').innerHTML = lines.join('<br>') || '<span class="meta">No match found in Shopify or Klaviyo.</span>';
      }).catch((err) => { $('#recWho').innerHTML = '<span class="meta">Lookup failed: ' + esc(err.message) + '</span>'; });
    }
    if (events.length < 2 || !events.some((e) => e.type === 2)) {
      const secsOn = Math.round(d.pvs.reduce((t, p) => t + p.dur, 0) / 1000);
      const why = secsOn <= 4
        ? 'This visitor left within ' + Math.max(1, secsOn) + ' second' + (secsOn > 1 ? 's' : '') + ', before the page could finish uploading.'
        : recs.length
          ? 'The first part of this recording never arrived (the visitor\'s connection dropped while it was uploading), so it cannot be played. The tag retries uploads, so this should be rare.'
          : 'No recording arrived for this visit.';
      $('#playerBox').innerHTML = '<div class="empty">' + why + ' Taps, scroll depth and active time were still counted and are listed below.</div>';
    } else {
      fixSizes(events, d.pvs);
      // The frame is the visitor's own screen: a phone is shown phone-shaped at its real size, a
      // desktop at its real shape, scaled down only when it will not fit.
      const first = events.find((e) => e.type === 4).data;
      const W = first.width || recs[0].w || 390, Hh = first.height || recs[0].h || typicalHeight(W);
      const stage = $('#recStage');
      const maxW = stage.clientWidth - 32, maxH = Math.max(420, window.innerHeight - 210);
      const k = Math.min(1, maxW / W, maxH / Hh);
      player = new rrwebPlayer({ target: $('#playerBox'), props: { events: events, width: Math.round(W * k), height: Math.round(Hh * k), autoPlay: true, skipInactive: true, insertStyleRules: NO_NOSCRIPT } });
      $('#recSize').textContent = W + ' × ' + Hh + ' screen' + (k < 1 ? ', shown at ' + Math.round(k * 100) + '%' : ', actual size');
    }
    // Timeline: pages and taps, each one jumps the video to that moment.
    const start = events.length ? events[0].timestamp : (f.t0 || 0);
    const items = [];
    let lastSid = '';
    d.pvs.forEach((p) => {
      if (whole && p.sid !== lastSid) {
        lastSid = p.sid;
        items.push({ at: p.t0 - start - 1, page: 1, html: '<span class="chip ochre">Visit ' + (visits.indexOf(p.sid) + 1) + ' of ' + visits.length + '</span> ' + esc(when(p.ts)) + (p.src ? ' · from ' + esc(p.src) : '') });
      }
      items.push({ at: p.t0 - start, page: 1, html: 'Page ' + p.n + ': ' + esc(p.path) + ' <span class="meta">' + esc(secs(p.active)) + ' active' + (p.doc_h ? ', ' + Math.min(100, Math.round((p.max_y / p.doc_h) * 100)) + '% scrolled' : '') + (p.err ? ', error: ' + esc(p.err) : '') + '</span>' });
      d.clicks.filter((c) => c.pv === p.id).forEach((c) => {
        const what = c.txt ? '“' + esc(c.txt) + '”' : '&lt;' + esc(c.tag) + '&gt;';
        items.push({ at: p.t0 + c.t - start, html: kindChip(c.kind) + 'Tapped ' + what + (c.dead ? ' <span class="chip amber">Nothing happened</span>' : '') + (c.rage ? ' <span class="chip red">Rage</span>' : '') + (!c.ia ? ' <span class="chip grey">Not a button</span>' : '') });
      });
    });
    items.sort((a, b) => a.at - b.at);
    $('#timeline').innerHTML = items.map((it, i) => '<div class="ev' + (it.page ? ' page' : '') + '" data-i="' + i + '"><span class="t">' + clock(it.at) + '</span><span>' + it.html + '</span></div>').join('');
    $('#timeline').onclick = (e) => {
      const ev = e.target.closest('.ev');
      if (ev && player) player.goto(Math.max(0, items[+ev.dataset.i].at - 1500), true);
    };
  }

  // ---------- heatmaps ----------
  const H = { replayer: null, doc: null, win: null, W: 0, VH: 0, data: null, groups: [], byEl: new Map(), fr: [], hi: null, page: null, raf: 0, lastKey: '' };
  const cv = $('#overlay') || (() => { const c = document.createElement('canvas'); c.id = 'overlay'; $('#frame').appendChild(c); return c; })();
  const heatBuf = document.createElement('canvas');
  const palette = (() => {
    const c = document.createElement('canvas'); c.width = 256; c.height = 1;
    const x = c.getContext('2d'), g = x.createLinearGradient(0, 0, 256, 0);
    g.addColorStop(0, '#2b5cff'); g.addColorStop(.35, '#19c3c9'); g.addColorStop(.55, '#42d64f'); g.addColorStop(.75, '#ffe23a'); g.addColorStop(1, '#ff2f1f');
    x.fillStyle = g; x.fillRect(0, 0, 256, 1);
    return x.getImageData(0, 0, 256, 1).data;
  })();

  async function loadPages() {
    const f = filters();
    const d = await api('/api/pages', f);
    // A heatmap is drawn for one device. With "All devices" chosen, each row is a page on one device.
    $('#pgCount').textContent = d.pages.length + (f.dev ? ' pages on ' + f.dev : ' rows, one per page and device') + (f.seg ? ' · ' + $('#seg').selectedOptions[0].textContent.toLowerCase() : '') + storeNote() + ' · figures are % of page views';
    $('#pgList').innerHTML = d.pages.map((p, i) =>
      '<div class="row' + (H.page && H.page.path === p.path && H.page.host === p.host && H.page.dev === p.dev ? ' on' : '') + '" data-i="' + i + '"><div class="pg"><div class="path">' + esc((p.host.replace(/^www\./, '') === BRAND.main_host ? '' : p.host) + p.path) + (f.dev ? '' : ' <span class="chip grey">' + esc(p.dev) + '</span>') + '</div><div class="n">' + p.views + (p.views === 1 ? ' view' : ' views') + '</div></div>' +
      '<div class="meta">' + (p.scroll == null ? '' : p.scroll + '% avg scroll · ') + secs(p.active) + ' active</div>' +
      (p.dead ? '<span class="chip amber">Dead taps ' + pct(p.dead, p.views) + '%</span>' : '') +
      (p.rage ? '<span class="chip red">Rage ' + pct(p.rage, p.views) + '%</span>' : '') +
      (p.errs ? '<span class="chip blue">Errors ' + pct(p.errs, p.views) + '%</span>' : '') +
      (p.att || p.atc ? '<span class="chip green">Add to cart ' + pct(Math.max(p.att || 0, p.atc || 0), p.views) + '%</span>' : '') +
      (p.cot ? '<span class="chip green">Checkout ' + pct(p.cot, p.views) + '%</span>' : '') + '</div>'
    ).join('') || '<div class="empty">No page views in this range yet.</div>';
    $('#pgList').onclick = (e) => {
      const row = e.target.closest('.row');
      if (!row) return;
      document.querySelectorAll('#pgList .row').forEach((r) => r.classList.toggle('on', r === row));
      openHeat(d.pages[+row.dataset.i]).catch((err) => { console.error(err); $('#heatNote').textContent = 'Could not load this page: ' + err.message; });
    };
    if (H.page) {
      const again = d.pages.find((p) => p.path === H.page.path && p.host === H.page.host && (f.dev || p.dev === H.page.dev));
      if (again) openHeat(again).catch((err) => console.error(err));
    }
  }

  async function openHeat(page) {
    H.page = page;
    const f = filters();
    f.dev = f.dev || page.dev; // "All devices": use the device of the row that was opened
    $('#heatEmpty').style.display = 'none';
    $('#heatNote').textContent = 'Loading…';
    const d = await api('/api/heat', { host: page.host, path: page.path, dev: f.dev, from: f.from, to: f.to });
    H.data = d;
    if (H.replayer) { try { H.replayer.destroy(); } catch (e) {} H.replayer = null; }
    $('#frame').querySelectorAll('.replayer-wrapper').forEach((n) => n.remove());
    H.doc = H.win = null;
    if (!d.snapshots.length) {
      $('#heatNote').textContent = 'No recording of this page on ' + f.dev + ' in this date range yet, so there is nothing to draw the taps on.';
      $('#heatStats').innerHTML = ''; $('#heatTable').innerHTML = '';
      return;
    }
    // Use the screen width most visitors had, and the newest recording at that width.
    const tally = {};
    d.snapshots.forEach((s) => { tally[s.w] = (tally[s.w] || 0) + 1; });
    const bestW = +Object.keys(tally).sort((a, b) => tally[b] - tally[a])[0];
    // ...and a recording whose screen height was read properly, when there is one.
    const snap = d.snapshots.find((s) => s.w === bestW && !badHeight(s.w, s.h)) || d.snapshots.find((s) => !badHeight(s.w, s.h)) || d.snapshots.find((s) => s.w === bestW);
    // The usual screen height for this page and device, from every visit (not just the recorded one).
    const heights = d.scroll.map((r) => r[2]).filter((h) => h > 0 && !badHeight(snap.w, h)).sort((a, b) => a - b);
    const usualH = heights.length ? heights[Math.floor(heights.length / 2)] : 0;
    let ev = cleanEvents(await api('/api/events', { pv: snap.id, max: 2 }));
    const i2 = ev.findIndex((e) => e.type === 2);
    if (i2 < 0) { $('#heatNote').textContent = 'That recording has no page snapshot. Try a wider date range.'; return; }
    const tFull = ev[i2].timestamp;
    // Keep the page as it looked 4s in (late widgets included), minus anything the visitor did.
    ev = ev.filter((e) => e.timestamp <= tFull + 4000 && (e.type === 4 || e.type === 2 || (e.type === 3 && [0, 8, 13, 15].includes(e.data.source))));
    const last = ev[ev.length - 1].timestamp;
    ev.push({ type: 5, timestamp: last + 10, data: { tag: 'end', payload: {} } });
    fixSizes(ev, usualH ? [{ w: snap.w, h: usualH }] : []);
    const meta = ev.find((e) => e.type === 4);
    H.W = (meta && meta.data.width) || snap.w;
    H.VH = (meta && meta.data.height) || usualH || snap.h;
    const frame = $('#frame');
    frame.style.width = H.W + 'px'; frame.style.height = H.VH + 'px';
    H.replayer = new rrwebReplay.Replayer(ev, { root: frame, mouseTail: false, triggerFocus: false, showWarning: false, speed: 1, insertStyleRules: NO_NOSCRIPT });
    H.replayer.pause(last + 10 - ev[0].timestamp);
    cv.width = heatBuf.width = H.W; cv.height = heatBuf.height = H.VH;
    frame.appendChild(cv);
    fit();
    await new Promise((r) => setTimeout(r, 350));
    H.doc = H.replayer.iframe.contentDocument;
    H.win = H.replayer.iframe.contentWindow;
    // The page copy has no scripts running, so two things need doing by hand: hide <noscript> code
    // text, and show every section. Themes fade sections in as you scroll to them, which would leave
    // everything below the first screen invisible in a still copy.
    const reveal = () => {
      try {
        H.doc.querySelectorAll('body *').forEach((el) => {
          const cs = H.win.getComputedStyle(el);
          if (+cs.opacity <= 0.05 && (cs.position === 'static' || cs.position === 'relative') && cs.display !== 'none' && el.offsetHeight > 8) {
            ['opacity:1', 'transform:none', 'animation:none', 'transition:none', 'visibility:visible'].forEach((d) => el.style.setProperty(d.split(':')[0], d.split(':')[1], 'important'));
          }
        });
      } catch (e) {}
    };
    try {
      const st = H.doc.createElement('style');
      st.textContent = NO_NOSCRIPT.join('') + '' + (BRAND.reveal || '[data-lens-none]') + '{opacity:1!important;transform:none!important;animation:none!important;transition:none!important;visibility:visible!important}';
      (H.doc.head || H.doc.documentElement).appendChild(st);
    } catch (e) {}
    reveal();
    setTimeout(reveal, 1500); // again once late styles and pictures have settled
    H.win.scrollTo(0, 0);
    // Tie every tap to the element it landed on in this copy of the page.
    const groups = new Map();
    d.clicks.forEach((c) => {
      let g = groups.get(c[0]);
      if (!g) { let el = null; try { el = H.doc.querySelector(c[0]); } catch (e) {} g = { el: el, pts: [] }; groups.set(c[0], g); }
      g.pts.push({ rx: c[1], ry: c[2], px: c[3], py: c[4], dw: c[5], dh: c[6], dead: c[7], rage: c[8] });
    });
    H.groups = Array.from(groups.values());
    H.byEl = new Map();
    d.top.forEach((t) => { let el = null; try { el = H.doc.querySelector(t.sel); } catch (e) {} t.el = el; if (el) H.byEl.set(el, t); });
    H.fr = d.scroll.map((s) => Math.min(1, s[0] / s[1])).sort((a, b) => a - b);
    const placed = d.clicks.length ? Math.round((d.clicks.filter((c) => groups.get(c[0]).el).length / d.clicks.length) * 100) : 100;
    $('#heatNote').innerHTML = (d.borrowed ? '<b>No recording of this page for this device in these dates, so the page copy is from ' + esc(d.borrowed) + '.</b> ' : '') + 'Drawn on a real visit to this page from <b>' + esc(when(snap.ts)) + '</b> on a ' + H.W + ' × ' + H.VH + ' screen' + (H.k < 1 ? ', shown at ' + Math.round(H.k * 100) + '%' : ', actual size') + '. ' + (placed === 100 ? 'Every tap is pinned to the exact element it landed on.' : placed + '% of taps are pinned to the exact element they landed on; the rest are placed by page position.');
    $('#scrub').style.display = '';
    H.lastKey = '';
    panel();
    if (!H.raf) loop();
  }

  function fit() {
    const st = $('#heatStage');
    const k = Math.min((st.clientHeight - 24) / H.VH, (st.clientWidth - 60) / H.W, 1); // never larger than the real screen
    $('#frame').style.transform = 'scale(' + k + ')';
    $('#frameWrap').style.width = H.W * k + 'px';
    $('#frameWrap').style.height = H.VH * k + 'px';
    H.k = k;
  }
  window.addEventListener('resize', () => { if (H.W) { fit(); H.lastKey = ''; } });

  const docH = () => Math.max(H.doc.documentElement.scrollHeight, H.doc.body ? H.doc.body.scrollHeight : 0);
  // Share of page views that got at least this far down (0 to 1 of the page).
  function reach(f) {
    const a = H.fr; if (!a.length) return 0;
    let lo = 0, hi = a.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < f) lo = m + 1; else hi = m; }
    return (a.length - lo) / a.length;
  }
  const depthAt = (share) => (H.fr.length ? H.fr[Math.min(H.fr.length - 1, Math.floor((1 - share) * H.fr.length))] : 0);

  function loop() {
    H.raf = requestAnimationFrame(loop);
    if (!H.win || state.tab !== 'heat') return;
    const key = [H.win.scrollY, docH(), state.mode, H.hi ? H.hi.sel : '', Math.floor(Date.now() / 700)].join('|');
    if (key === H.lastKey) return;
    H.lastKey = key;
    draw();
    const max = Math.max(1, docH() - H.VH);
    if (document.activeElement !== $('#scrub')) $('#scrub').value = Math.round((H.win.scrollY / max) * 1000);
  }

  function draw() {
    const x = cv.getContext('2d'), W = cv.width, VH = cv.height, sy = H.win.scrollY, dh = docH();
    x.clearRect(0, 0, W, VH);
    if (state.mode === 'scroll') {
      for (let y = 0; y < VH; y += 6) {
        const p = reach((sy + y) / dh);
        x.fillStyle = 'hsla(' + Math.round(240 - 240 * p) + ',85%,50%,.36)';
        x.fillRect(0, y, W, 6);
      }
      x.font = '600 ' + Math.round(13 / Math.min(1, H.k || 1)) + 'px -apple-system, sans-serif';
      [[.75, '75%'], [.5, 'Half'], [.25, '25%'], [.1, '10%']].forEach(([share, name]) => {
        const y = depthAt(share) * dh - sy;
        if (y < 0 || y > VH) return;
        x.fillStyle = '#1c1f1c'; x.fillRect(0, y - 1, W, 2);
        const t = name + ' of visitors got this far';
        const tw = x.measureText(t).width + 14, th = parseInt(x.font.split(' ')[1], 10) + 10;
        x.fillRect(8, y - th, tw, th);
        x.fillStyle = '#fff'; x.fillText(t, 15, y - 8);
      });
    } else {
      const f = state.mode === 'all' ? null : state.mode;
      const b = heatBuf.getContext('2d', { willReadFrequently: true });
      b.clearRect(0, 0, W, VH);
      const r = W < 700 ? 24 : 30;
      const maxN = Math.max.apply(null, H.groups.map((g) => (f ? g.pts.filter((p) => p[f]).length : g.pts.length)).concat([1]));
      b.globalAlpha = Math.max(.07, Math.min(.85, 1.7 / Math.sqrt(maxN)));
      H.groups.forEach((g) => {
        let rect = null;
        if (g.el) { const q = g.el.getBoundingClientRect(); if (q.width > 0 && q.height > 0) rect = q; }
        g.pts.forEach((p) => {
          if (f && !p[f]) return;
          const px = rect ? rect.left + p.rx * rect.width : (p.px / (p.dw || W)) * W;
          const py = rect ? rect.top + p.ry * rect.height : (p.py / (p.dh || dh)) * dh - sy;
          if (py < -r || py > VH + r) return;
          const gr = b.createRadialGradient(px, py, 0, px, py, r);
          gr.addColorStop(0, 'rgba(0,0,0,1)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
          b.fillStyle = gr; b.fillRect(px - r, py - r, r * 2, r * 2);
        });
      });
      const img = b.getImageData(0, 0, W, VH), px = img.data;
      for (let i = 3; i < px.length; i += 4) {
        const a = px[i];
        if (!a) continue;
        px[i - 3] = palette[a * 4]; px[i - 2] = palette[a * 4 + 1]; px[i - 1] = palette[a * 4 + 2];
        px[i] = Math.min(215, 60 + a);
      }
      x.putImageData(img, 0, 0);
    }
    if (H.hi && H.hi.el) {
      const q = H.hi.el.getBoundingClientRect();
      x.strokeStyle = '#1c1f1c'; x.lineWidth = 3; x.strokeRect(q.left, q.top, q.width, q.height);
      x.strokeStyle = '#fff'; x.lineWidth = 1; x.strokeRect(q.left + 2, q.top + 2, q.width - 4, q.height - 4);
    }
  }

  // Scrolling the page copy: wheel, the slider, and arrow keys.
  cv.addEventListener('wheel', (e) => { if (H.win) { e.preventDefault(); H.win.scrollBy(0, e.deltaY / (H.k || 1)); } }, { passive: false });
  $('#scrub').addEventListener('input', (e) => { if (H.win) H.win.scrollTo(0, (e.target.value / 1000) * Math.max(1, docH() - H.VH)); });
  cv.addEventListener('mousemove', (e) => {
    if (!H.doc) return;
    let el = H.doc.elementFromPoint(e.offsetX, e.offsetY), hit = null;
    while (el && !hit) { hit = H.byEl.get(el) || null; el = el.parentElement; }
    const tip = $('#tip');
    if (H.hi !== hit) { H.hi = hit; H.lastKey = ''; }
    if (!hit || state.mode === 'scroll') { tip.style.display = 'none'; return; }
    const views = H.data.totals.views || 1;
    tip.innerHTML = '<b>' + esc(hit.txt || '<' + hit.tag + '>') + '</b><br>' + hit.n + ' taps · ' + pct(hit.pvs, views) + '% of visits' + (hit.dead ? '<br>' + hit.dead + ' did nothing' : '') + (hit.ia ? '' : '<br>Not a button or link');
    const s = $('#heatStage').getBoundingClientRect();
    tip.style.display = 'block';
    tip.style.left = Math.min(s.width - 270, e.clientX - s.left + 14) + 'px';
    tip.style.top = e.clientY - s.top + 14 + 'px';
  });
  cv.addEventListener('mouseleave', () => { $('#tip').style.display = 'none'; if (H.hi) { H.hi = null; H.lastKey = ''; } });

  $('#modes').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.mode = b.dataset.mode;
    document.querySelectorAll('#modes button').forEach((m) => m.classList.toggle('on', m === b));
    if (H.data && H.doc) panel();
    H.lastKey = '';
  });

  function sections() {
    const d = H.doc, sy = H.win.scrollY;
    let els = Array.from(d.querySelectorAll('.shopify-section'));
    if (els.length < 3) els = Array.from(d.querySelectorAll('header, section, footer, main > div'));
    els = els.filter((e) => {
      const q = e.getBoundingClientRect(), pos = H.win.getComputedStyle(e).position;
      return q.height >= 80 && q.width >= H.W * .6 && pos !== 'fixed' && pos !== 'sticky';
    });
    els = els.filter((e) => !els.some((o) => o !== e && o.contains(e)));
    return els.map((e) => {
      const q = e.getBoundingClientRect(), h = e.querySelector('h1, h2, h3');
      const name = ((h && h.textContent) || e.getAttribute('aria-label') || e.id || String(e.className || '').split(' ')[0] || e.nodeName.toLowerCase()).replace(/\s+/g, ' ').trim().slice(0, 70);
      return { el: e, name: name, top: q.top + sy, bottom: q.bottom + sy };
    }).sort((a, b) => a.top - b.top);
  }

  function panel() {
    const d = H.data, t = d.totals, views = t.views || 0;
    const stat = (v, l) => '<div class="stat"><b>' + v + '</b><span>' + l + '</span></div>';
    if (state.mode === 'scroll') {
      const dh = docH();
      const med = H.fr.length ? H.fr[Math.floor(H.fr.length / 2)] : 0;
      $('#heatStats').innerHTML = stat(views, 'page views') + stat(Math.round(med * 100) + '%', 'typical scroll depth') +
        stat(Math.round(reach(Math.min(1, (H.VH * 2) / dh)) * 100) + '%', 'went past 2 screens') + stat(Math.round(reach(.9) * 100) + '%', 'reached the bottom');
      const secsList = sections();
      $('#heatTable').innerHTML = '<table><tr><th>Section</th><th class="num">Saw it</th><th class="num">Left here</th></tr>' + secsList.map((s, i) => {
        const seen = reach(Math.min(1, (s.top + 80) / dh));
        const next = i + 1 < secsList.length ? reach(Math.min(1, (secsList[i + 1].top + 80) / dh)) : reach(Math.min(1, s.bottom / dh));
        const lost = Math.max(0, seen - next);
        return '<tr class="click" data-top="' + Math.round(s.top) + '"><td>' + esc(s.name) + '</td><td class="num">' + Math.round(seen * 100) + '%</td><td class="num' + (lost >= .15 ? ' bad' : '') + '">' + Math.round(lost * 100) + '%</td></tr>';
      }).join('') + '</table>';
      $('#heatTable').onclick = (e) => {
        const tr = e.target.closest('tr.click');
        if (tr) H.win.scrollTo(0, Math.max(0, +tr.dataset.top - 20));
      };
      return;
    }
    const taps = d.clicks.length;
    $('#heatStats').innerHTML = stat(views, 'page views') + stat(taps, 'taps') + stat(pct(t.dead, views) + '%', 'visits with a dead tap') + stat(pct(t.rage, views) + '%', 'visits with rage taps');
    const key = state.mode === 'dead' ? 'dead' : state.mode === 'rage' ? 'rage' : 'n';
    const rows = d.top.filter((r) => r[key] > 0).sort((a, b) => b[key] - a[key]);
    $('#heatTable').innerHTML = '<table><tr><th>What they tapped</th><th class="num">' + (key === 'n' ? 'Taps' : key === 'dead' ? 'Dead' : 'Rage') + '</th><th class="num">% of visits</th></tr>' + rows.map((r, i) =>
      '<tr class="click" data-sel="' + esc(r.sel) + '"><td>' + esc(r.txt || '<' + r.tag + '>') +
      (r.kind ? ' ' + kindChip(r.kind) : '') + (r.ia ? '' : ' <span class="chip grey">Not a button</span>') + (key === 'n' && r.dead ? ' <span class="chip amber">' + r.dead + ' did nothing</span>' : '') + (r.el ? '' : ' <span class="chip grey">Not on this copy</span>') +
      '</td><td class="num">' + r[key] + '</td><td class="num">' + pct(r.pvs, views) + '%</td></tr>'
    ).join('') + '</table>' + (rows.length ? '' : '<div class="empty">None in this date range.</div>');
    $('#heatTable').onclick = (e) => {
      const tr = e.target.closest('tr.click');
      if (!tr) return;
      const r = d.top.find((q) => q.sel === tr.dataset.sel);
      if (!r || !r.el) return;
      const q = r.el.getBoundingClientRect();
      H.win.scrollTo(0, Math.max(0, q.top + H.win.scrollY - H.VH / 3));
      H.hi = r; H.lastKey = '';
    };
  }

  refresh();
})();
