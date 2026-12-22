/* Lens: session recordings + heatmaps. SOURCE FILE: edit this, then `npm run build`
   (writes the minified public/t.js that the site loads). LENS_TAG is filled in at build time from
   brand/brand.jsonc: private paths, the theme's selectors, the size words and the Klaviyo switch.

   Two tiers, so the tag stays light and still counts nearly every visit:
     1. Stats, for every human visit (data-sample, default 1 = all): taps, scroll depth, attention,
        errors, add to cart. A few tiny beacons, no extra script. Feeds the heatmaps and the AI report.
     2. Video (data-video, default 1 = every visit): pulls in
        the recorder (rr.js) as soon as the page is shown. Inputs are always masked. Stats never wait on it,
        so a visit still counts if the recorder is slow, blocked or fails. */
(function () {
  'use strict';
  var w = window, d = document, n = navigator;
  if (w.__lens) return;
  w.__lens = 1;
  var B = LENS_TAG;
  var tag = d.currentScript || d.querySelector('script[src*="/t.js"]');
  if (!tag || !w.crypto || !w.URLSearchParams || !w.PointerEvent) return;
  var base = new URL(tag.src).origin;
  var test = tag.hasAttribute('data-test');
  var rate = parseFloat(tag.getAttribute('data-sample') || '1');
  var videoRate = parseFloat(tag.getAttribute('data-video') || '1');
  var ua = n.userAgent || '';
  if (!test && (n.webdriver || /bot|crawl|spider|headless|lighthouse|pagespeed|gtmetrix|pingdom|prerender|facebookexternalhit/i.test(ua))) return;
  if (w.Shopify && w.Shopify.designMode) return;

  function store(k, v) {
    try {
      if (v === undefined) return localStorage.getItem(k);
      localStorage.setItem(k, v);
    } catch (e) {}
    return null;
  }
  function id() {
    var a = new Uint8Array(12), s = '';
    crypto.getRandomValues(a);
    for (var i = 0; i < 12; i++) s += ('0' + a[i].toString(16)).slice(-2);
    return s;
  }

  // Pages opened in the background are not visits: the Facebook and Instagram apps on Android load an
  // ad's page before anyone taps it, and most are never looked at. Nothing is counted, recorded or
  // sent until the page is first actually shown.
  if (d.visibilityState === 'visible') main();
  else d.addEventListener('visibilitychange', function seen() {
    if (d.visibilityState !== 'visible') return;
    d.removeEventListener('visibilitychange', seen);
    main();
  });

  function main() {
  // Visitor (long lived) and session (30 minutes of quiet ends it). Sampling is per session.
  var now = Date.now();
  var vid = store('lens_v');
  if (!vid) { vid = id(); store('lens_v', vid); }
  var ses = null;
  try { ses = JSON.parse(store('lens_s') || 'null'); } catch (e) {}
  if (!ses || !ses.id || now - ses.t > 18e5) ses = { id: id(), on: Math.random() < rate ? 1 : 0, rec: Math.random() < videoRate ? 1 : 0, n: 0 };
  ses.t = now;
  ses.n++;
  store('lens_s', JSON.stringify(ses));
  if (!ses.on) return;

  var q = new URLSearchParams(location.search);
  var ref = '';
  try { if (d.referrer) ref = new URL(d.referrer).hostname; } catch (e) {}
  // Arriving from another page of our own site is not a source. It is noted, though: a visit whose
  // FIRST page arrived that way lost its link to the earlier pages (a split visit).
  var own = ref.replace(/^www\./, '') === location.hostname.replace(/^www\./, '') ? 1 : 0;
  if (own) ref = '';
  // Private pages (customer account, subscription portal, app pages, anything that can carry a
  // token or personal details in the address): count the view, but no video, no element text,
  // no page layout, and the address is cut back to its first part.
  var priv = new RegExp(B.priv, 'i').test(location.pathname) || /^\/cart\/c\//i.test(location.pathname);
  var path = priv ? '/' + location.pathname.split('/')[1] + '/*' : location.pathname;
  var pv = id(), t0 = now, seq = 0;
  var meta = {
    vid: vid, n: ses.n, ir: own, host: location.hostname, path: path, ref: ref,
    src: q.get('utm_source') || (q.get('fbclid') ? 'facebook' : q.get('gclid') ? 'google' : ''),
    med: q.get('utm_medium') || '', camp: q.get('utm_campaign') || '',
    content: q.get('utm_content') || '', term: q.get('utm_term') || '',
    w: w.innerWidth, h: w.innerHeight, ua: ua,
    ver: (w.Shopify && w.Shopify.theme && String(w.Shopify.theme.id)) || ''
  };
  // z = active seconds with the photos / buy box / detail panels / title and description in the middle of the screen; bk = times they
  // scrolled back up to the buy box; vs = seconds of video watched; rv = review swipes and taps;
  // tb = times they left the tab and came back; aw = seconds away.
  var st = { maxY: 0, docH: 0, clicks: 0, rage: 0, dead: 0, errs: 0, err: '', active: 0, atc: 0, dw: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], z: [0, 0, 0, 0], bk: 0, vs: 0, rv: 0, tb: 0, aw: 0 };
  var buf = [], clicks = [], bytes = 0, stopRec = null, recording = false, lastSig = '';
  if (test) w.__lensSt = st; // test pages (data-test) can read the counters

  function measure() {
    var de = d.documentElement;
    var y = Math.round((w.scrollY || de.scrollTop || 0) + w.innerHeight);
    if (y > st.maxY) st.maxY = y;
    st.docH = Math.max(de.scrollHeight, d.body ? d.body.scrollHeight : 0);
  }

  // Active time: seconds where the tab is visible and the person did something in the last 5s.
  var lastAct = now, lastScroll = 0, mx = -1, mt = 0, gone = 0, lastRv = 0;
  function act(e) { lastAct = Date.now(); if (e && e.type === 'mousemove') { mx = e.clientX; mt = lastAct; } }
  // The parts of the top of a product page: photos, the main buy box (not a second Add to cart further
  // down), the detail panels under it, and the title and description. From the brand file's selectors.
  var ZONES = B.zones;
  var REVIEWS = B.reviews;
  ['pointerdown', 'keydown', 'touchstart', 'mousemove'].forEach(function (e) {
    w.addEventListener(e, act, { passive: true, capture: true });
  });
  w.addEventListener('scroll', function (e) {
    lastAct = lastScroll = Date.now();
    measure();
    // A sideways swipe through the reviews scrolls an element, not the page. One count per swipe.
    try {
      var el = e.target;
      if (el && el.nodeType === 1 && el.closest(REVIEWS) && lastScroll - lastRv > 800) { st.rv++; lastRv = lastScroll; }
    } catch (x) {}
  }, { passive: true, capture: true });
  setInterval(function () {
    if (d.visibilityState === 'visible' && Date.now() - lastAct < 5000) {
      st.active++;
      // Attention: which tenth of the page the middle of the screen is on, one count per active second.
      if (st.docH) st.dw[Math.min(9, Math.floor((((w.scrollY || 0) + w.innerHeight / 2) / st.docH) * 10))]++;
      // Which part of the top of the page is in the middle of the screen. With a mouse, the column the
      // pointer is over (photos and buy box sit side by side on a wide screen).
      try {
        var at = d.elementFromPoint(mx >= 0 && Date.now() - mt < 5000 ? mx : w.innerWidth / 2, w.innerHeight / 2);
        for (var zi = 0; at && zi < 4; zi++) if (at.closest(ZONES[zi])) { st.z[zi]++; break; }
      } catch (e) {}
    }
    if (d.visibilityState === 'visible') {
      try {
        // Went past the buy box, then came back up to it.
        var bb = d.querySelector(ZONES[1]), br = bb && bb.getBoundingClientRect();
        if (br && br.height) {
          if (br.bottom < 0) gone = 1;
          else if (gone && br.top < w.innerHeight * 0.7 && br.bottom > w.innerHeight * 0.3) { gone = 0; st.bk++; }
        }
        // Watching a video: a player with sound on, or a video pop-up that is open (Vimeo and YouTube players are frames we cannot see into).
        var vids = d.querySelectorAll('video'), on = 0;
        for (var vi = 0; vi < vids.length && !on; vi++) on = !vids[vi].paused && !vids[vi].ended && !vids[vi].muted && vids[vi].currentTime > 0;
        if (!on) {
          var fr = d.querySelector('[class*="modal"] iframe[src*="vimeo"],[class*="modal"] iframe[src*="youtu"]');
          on = fr && fr.getBoundingClientRect().height > 100;
        }
        if (on) st.vs++;
      } catch (e) {}
    }
    tick();
  }, 1000);

  // Speed as the visitor felt it, in ms from the start of the page load: first paint of content,
  // largest paint (not on iPhones, Safari does not report it), page ready, everything loaded, and
  // how long the first tap waited before the page reacted.
  var pf = { fcp: 0, lcp: 0, dcl: 0, load: 0, fid: 0, ttfb: 0 };
  function speed() {
    try {
      var nav = performance.getEntriesByType('navigation')[0];
      if (nav) { pf.ttfb = Math.round(nav.responseStart); pf.dcl = Math.round(nav.domContentLoadedEventEnd); pf.load = Math.round(nav.loadEventEnd); }
      var paint = performance.getEntriesByName('first-contentful-paint')[0];
      if (paint) pf.fcp = Math.round(paint.startTime);
    } catch (e) {}
    return pf;
  }
  try {
    new PerformanceObserver(function (l) { var e = l.getEntries(); if (e.length) pf.lcp = Math.round(e[e.length - 1].startTime); }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch (e) {}
  try {
    new PerformanceObserver(function (l) { var e = l.getEntries()[0]; if (e && !pf.fid) pf.fid = Math.max(1, Math.round(e.processingStart - e.startTime)); }).observe({ type: 'first-input', buffered: true });
  } catch (e) {}

  // Errors and add-to-cart (seen passively in the browser's own request log, nothing is patched).
  w.addEventListener('error', function (e) {
    if (!e || !e.message) return;
    st.errs++;
    if (!st.err) st.err = String(e.message).slice(0, 120) + (e.filename ? ' @' + e.filename.split('/').pop().split('?')[0] + ':' + e.lineno : '');
  });
  w.addEventListener('unhandledrejection', function (e) {
    st.errs++;
    if (!st.err) st.err = ('Promise: ' + (e.reason && (e.reason.message || e.reason))).slice(0, 120);
  });
  try {
    new PerformanceObserver(function (l) {
      l.getEntries().forEach(function (r) { if (/\/cart\/add/.test(r.name)) { st.atc = 1; linkCart(); } });
    }).observe({ type: 'resource', buffered: false });
  } catch (e) {}

  // Who is this? Lens never sends a name or an email. It sends three links that the viewer can
  // follow later, on demand, through Shopify and Klaviyo:
  //   1. the Shopify customer id, when the visitor is logged in (read fresh at every send);
  //   2. Klaviyo's anonymous exchange id, when Klaviyo already knows them;
  //   3. this session id as the hidden cart attribute _lens, so it lands on the order.
  function save() { ses.t = Date.now(); store('lens_s', JSON.stringify(ses)); }
  function customerId() {
    var a = w.__st && w.__st.cid, b = w.ShopifyAnalytics && w.ShopifyAnalytics.meta && w.ShopifyAnalytics.meta.page && w.ShopifyAnalytics.meta.page.customerId;
    var c = String(a || b || '');
    return /^\d{1,20}$/.test(c) ? c : '';
  }
  // Klaviyo keeps an anonymous exchange id in its cookie once it knows the visitor (no email in it).
  // Lens passes it on at most twice a session; the Worker swaps it for a Klaviyo profile id and
  // does not keep the exchange id.
  function klaviyoKx() {
    if (!B.klaviyo) return '';
    try {
      var m = d.cookie.match(/(?:^|;\s*)__kla_id=([^;]+)/);
      var x = m && JSON.parse(atob(decodeURIComponent(m[1]))).$exchange_id;
      return typeof x === 'string' && /^[\w.=-]{10,200}$/.test(x) ? x : '';
    } catch (e) { return ''; }
  }
  function linkCart() {
    if (ses.c) return;
    ses.c = 1;
    save();
    // A moment after the add, so it never races the theme's own cart request.
    setTimeout(function () {
      try {
        fetch(((w.Shopify && w.Shopify.routes && w.Shopify.routes.root) || '/') + 'cart/update.js', {
          method: 'POST', credentials: 'same-origin', keepalive: true,
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ attributes: { _lens: ses.id } })
        }).catch(function () {});
      } catch (e) {}
    }, 1500);
  }

  // Taps. Pointer events fire on every element (a plain click listener misses taps on
  // non-tappable things on iPhones), so a tap = down and up within 10px and 800ms.
  var seen = new WeakMap(), waiting = [], recent = [], unloading = false, lastTap = 0;
  try {
    new MutationObserver(function (list) {
      var t = Date.now();
      for (var i = 0; i < list.length; i++) {
        var el = list[i].target;
        if (el.nodeType !== 1) el = el.parentElement;
        if (!el) continue;
        // A change counts as the page answering a tap, unless that element was already changing by
        // itself in the last 2.5s with nobody touching anything (a countdown, a ticker). Changes that
        // follow a tap are never held against the next tap, so tapping "next" on a gallery over and
        // over is a gallery that works, not a row of dead taps.
        var own = seen.get(el);
        if (waiting.length && !(own && t - own < 2500)) for (var j = 0; j < waiting.length; j++) waiting[j].resp = 1;
        if (t - lastTap > 1000) seen.set(el, t);
      }
    }).observe(d.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  } catch (e) {}

  function sel(el) {
    var p = [];
    while (el && el.nodeType === 1 && el !== d.body && el !== d.documentElement && p.length < 30) {
      if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && d.querySelectorAll('#' + el.id).length === 1) {
        p.unshift('#' + el.id);
        return p.join('>');
      }
      var i = 1, s = el;
      while ((s = s.previousElementSibling)) if (s.nodeName === el.nodeName) i++;
      p.unshift(el.nodeName.toLowerCase() + ':nth-of-type(' + i + ')');
      el = el.parentElement;
    }
    return 'body>' + p.join('>');
  }
  function label(el) {
    if (priv) return '';
    var g = el.nodeName;
    if (g === 'INPUT' || g === 'TEXTAREA' || g === 'SELECT') return el.getAttribute('placeholder') || el.getAttribute('name') || '';
    var t = el.getAttribute('aria-label') || el.getAttribute('alt') || '';
    if (!t && el.textContent && el.textContent.length < 300) t = el.textContent;
    // Anything that looks like an email address or a long number (phone, card, order) is never sent.
    return t.replace(/\s+/g, ' ').trim().slice(0, 60).replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[email]').replace(/\d[\d\s().-]{6,}\d/g, '[number]');
  }
  // The page's sections, top to bottom, sent once so reports can say which section people reached and left.
  var lay = null, layDone = false;
  function layout() {
    layDone = true;
    try {
      var els = [].slice.call(d.querySelectorAll('.shopify-section'));
      if (els.length < 3) els = [].slice.call(d.querySelectorAll('header,section,footer,main>div'));
      var sy = w.scrollY || 0, out = [];
      els = els.slice(0, 150).filter(function (e) {
        var r = e.getBoundingClientRect(), pos = getComputedStyle(e).position;
        return r.height >= 80 && r.width >= w.innerWidth * 0.6 && pos !== 'fixed' && pos !== 'sticky';
      });
      var big = w.innerHeight * 3, parts = [];
      els.filter(function (e) { return !els.some(function (o) { return o !== e && o.contains(e); }); }).forEach(function (e) {
        // A very tall section made of several blocks (a list of reasons, say) is reported block by block.
        var kids = e.getBoundingClientRect().height > big
          ? [].slice.call(e.querySelectorAll(':scope>article,:scope>section,:scope>div>article,:scope>div>section')).filter(function (k) { return k.getBoundingClientRect().height >= 80; })
          : [];
        if (kids.length >= 2) parts = parts.concat(kids); else parts.push(e);
      });
      parts.forEach(function (e) {
        var r = e.getBoundingClientRect(), h = e.querySelector('h1,h2,h3');
        var name = ((h && h.textContent) || e.getAttribute('aria-label') || e.nodeName.toLowerCase()).replace(/\s+/g, ' ').trim().slice(0, 70);
        out.push([name, Math.round(r.top + sy), Math.round(r.bottom + sy), (e.id || (e.closest('[id]') || {}).id || '').slice(0, 90)]);
      });
      out.sort(function (a, b) { return a[1] - b[1]; });
      measure();
      lay = { h: st.docH, s: out.slice(0, 40) };
    } catch (e) {}
  }
  // Every visitor sees the same sections, so only 1 visit in 10 sends them.
  // Items already in the cart when the page opened (the theme prints the count in the header).
  // A cart from an earlier visit also gets this visit's id, so its order can be tied to it.
  try {
    var cc = d.querySelector(B.cart);
    var ci = cc ? parseInt(cc.textContent, 10) : NaN;
    if (ci >= 0) { meta.ci = Math.min(ci, 99); if (ci > 0) linkCart(); }
  } catch (e) {}
  var sendLayout = !priv && (test || Math.random() < 0.1);
  if (sendLayout) setTimeout(layout, 3000); else layDone = true;

  var down = null;
  w.addEventListener('pointerdown', function (e) {
    down = e.isPrimary ? { x: e.clientX, y: e.clientY, t: Date.now(), el: e.target, id: e.pointerId } : null;
  }, { passive: true, capture: true });
  w.addEventListener('pointerup', function (e) {
    var a = down;
    down = null;
    if (!a || a.id !== e.pointerId || !a.el || a.el.nodeType !== 1) return;
    var t = Date.now();
    if (t - a.t > 800 || Math.abs(e.clientX - a.x) > 10 || Math.abs(e.clientY - a.y) > 10) return;
    lastTap = t;
    var el = a.el, r = el.getBoundingClientRect(), de = d.documentElement;
    measure();
    var ia = el.closest('a[href],button,input,select,textarea,label,summary,video,audio,[role=button],[role=tab],[role=link],[onclick]');
    var c = {
      t: t - t0, s: sel(el), g: el.nodeName.toLowerCase(), x: label(ia || el),
      rx: r.width ? +((a.x - r.left) / r.width).toFixed(3) : 0.5,
      ry: r.height ? +((a.y - r.top) / r.height).toFixed(3) : 0.5,
      px: Math.round(a.x + (w.scrollX || 0)), py: Math.round(a.y + (w.scrollY || 0)),
      dw: de.scrollWidth, dh: st.docH, ia: ia ? 1 : 0, d: 0, r: 0
    };
    st.clicks++;
    // Buy buttons get their own label: a tap on Add to cart, or on Checkout (including the express
    // pay buttons). Matched by how the button is built, then by what it says.
    var says = (c.x || '').toLowerCase(), kind = '';
    try {
      if (el.closest('[name="checkout"],a[href*="/checkout"],shopify-accelerated-checkout,shopify-accelerated-checkout-cart,.shopify-payment-button') || (ia && /\bcheck\s?out\b/.test(says))) kind = 'co';
      else if (el.closest('[name="add"],[data-add-to-cart],.product-form__submit') || (ia && /\badd to (cart|bag|basket)\b/.test(says))) kind = 'atc';
    } catch (e) {}
    if (kind) st[kind === 'co' ? 'cot' : 'att'] = 1;
    // Hesitation at the buy box, and objections: size, subscribe or one-off, quantity, removing
    // from the cart, opening an FAQ or info panel, flicking through the gallery.
    if (!kind) {
      try {
        if (el.closest('cart-remove-button,[href*="/cart/change"]') || /^remove\b/.test(says)) kind = 'rm';
        else if (el.closest('quantity-input,.quantity__button,[name="plus"],[name="minus"],[class*="qty-btn"]') || /(increase|decrease) quantity/.test(says)) kind = 'qty';
        else if (el.closest(B.sub) || (ia && /\bsubscribe\b|one-off|one time/.test(says))) kind = 'sub';
        else if (el.closest(B.size) || (ia && new RegExp(B.sizeText, 'i').test(says) && /[$£€¥₹]|\d[.,]\d\d\b/.test(says))) kind = 'size';
        else if (el.closest('[class*="video"][class*="play"],[class*="video"][class*="thumb"],[class*="video"][class*="card"],[data-video-id]') || (ia && /^play\b|watch (the )?video/.test(says))) kind = 'vid';
        else if (ia && el.closest(REVIEWS)) { kind = 'rev'; st.rv++; }
        else if (ia && /^(next|previous) image|^image \d+$|^load image \d+/.test(says)) kind = 'gal';
        else if (ia && !el.closest('header,nav,[class*="menu"],[class*="search"]') && (el.closest('summary,[aria-controls]') || /\?\s*$/.test(says)) && says.length > 3) kind = 'faq';
      } catch (e) {}
    }
    if (kind) c.k = kind;
    // Rage: the third or later tap on one spot (40px) inside 1.5s THAT ALSO GOT NO ANSWER. Fast taps
    // on something that responds each time (a gallery arrow, a quantity stepper) are not rage.
    recent = recent.filter(function (p) { return t - p.t < 1500 && Math.abs(p.x - a.x) < 40 && Math.abs(p.y - a.y) < 40; });
    recent.push({ x: a.x, y: a.y, t: t });
    var burst = recent.length;
    // Dead: nothing answered within 700ms. Skip things that answer without touching the page.
    var quiet = ia && /^(INPUT|SELECT|TEXTAREA|LABEL|VIDEO|AUDIO)$/.test(ia.nodeName);
    var link = ia && ia.nodeName === 'A' && !/^#?$/.test(ia.getAttribute('href') || '');
    if (quiet || link) { clicks.push(c); return; }
    var wait = { resp: 0, c: c };
    waiting.push(wait);
    setTimeout(function () {
      var i = waiting.indexOf(wait);
      if (i < 0) return; // already sent because the page was closing
      waiting.splice(i, 1);
      if (!wait.resp && !unloading && lastScroll < t && d.visibilityState === 'visible') {
        c.d = 1;
        st.dead++;
        if (burst >= 3) { c.r = 1; if (burst === 3) st.rage++; }
      }
      clicks.push(c);
    }, 700);
  }, { passive: true, capture: true });

  // Sending. Small header line, then the recording events (gzipped when the browser can).
  function head(z, fin, snap) {
    measure();
    var l = lay;
    lay = null;
    // In-app browsers report a sliver of a screen while the page slides open, so keep the tallest reading.
    if (w.innerHeight > meta.h) meta.h = w.innerHeight;
    meta.cid = customerId();
    var kx = (ses.k || 0) < 2 ? klaviyoKx() : '';
    if (kx) { ses.k = (ses.k || 0) + 1; save(); }
    return JSON.stringify({ pf: speed(), sn: snap ? 1 : 0, kx: kx, v: 2, pv: pv, sid: ses.id, seq: seq++, t0: t0, dur: Date.now() - t0, z: z, f: fin, m: meta, st: st, c: clicks.splice(0, 40), lay: l }) + '\n';
  }
  function sig() { return [st.maxY, st.active, st.clicks, st.errs, st.atc, st.att || 0, st.cot || 0, st.vs, st.bk, st.rv, st.tb, pf.load, pf.lcp, pf.fid, (ses.k || 0) < 2 && klaviyoKx() ? 1 : 0, customerId()].join('|'); }
  // statsToo: also send when only the numbers moved (used at the stats marks, not on every video flush).
  function flush(statsToo) {
    var s = sig();
    if (!buf.length && !clicks.length && !lay && (!statsToo || s === lastSig)) return;
    lastSig = s;
    var ev = buf.splice(0), body = JSON.stringify(ev);
    var z = w.CompressionStream && body.length > 2000 ? 1 : 0;
    var snap = ev.some(function (e) { return e.type === 2; }); // this chunk carries the page snapshot
    var h = head(z, 0, snap);
    var ready = z
      ? new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).blob()
      : Promise.resolve(body);
    ready.then(function (part) { post(new Blob([h, part], { type: 'text/plain' }), 0, snap); }).catch(function () {});
  }
  // Uploads are retried, so a dropped connection does not cost a recording its first page. If the
  // chunk holding the page snapshot still cannot be sent, a fresh snapshot is taken so the rest replays.
  function post(blob, tries, snap) {
    fetch(base + '/c', { method: 'POST', body: blob, credentials: 'omit', keepalive: blob.size < 60000 }).then(function (r) {
      if (r.status === 429 || r.status >= 500) throw 0;
    }).catch(function () {
      if (unloading) return;
      if (tries < 4) setTimeout(function () { post(blob, tries + 1, snap); }, [1500, 4000, 10000, 20000][tries]);
      else if (snap && recording) { try { w.rrwebRecord.record.takeFullSnapshot(true); } catch (e) {} }
    });
  }
  function last() {
    // Page is going away: no time to compress, so send what is left as a beacon.
    while (waiting.length) clicks.push(waiting.shift().c); // taps still being judged go out as they are
    if (!layDone) layout();
    var s = sig();
    if (!buf.length && !clicks.length && !lay && s === lastSig) return;
    lastSig = s;
    var ev = buf.splice(0);
    var blob = new Blob([head(0, 1, ev.some(function (e) { return e.type === 2; })), JSON.stringify(ev)], { type: 'text/plain' });
    if (!(n.sendBeacon && n.sendBeacon(base + '/c', blob))) {
      fetch(base + '/c', { method: 'POST', body: blob, credentials: 'omit', keepalive: blob.size < 60000 }).catch(function () {});
    }
  }
  var awayAt = 0;
  d.addEventListener('visibilitychange', function () {
    if (d.visibilityState === 'hidden') { awayAt = Date.now(); last(); }
    else if (awayAt) { st.tb++; st.aw += Math.min(3600, Math.round((Date.now() - awayAt) / 1000)); awayAt = 0; } // left the tab and came back
  });
  w.addEventListener('pagehide', function () { unloading = true; last(); });
  // Called once a second. Stats go out at 1s (so a bounce, or an in-app browser that is closed
  // without warning, still counts), then 5s, 15s, 30s, 60s and every minute, only if something moved.
  // Video visits also flush their events every 5s for the first 30s, then every 10s.
  var secs = 0;
  function tick() {
    secs++;
    if (secs % 10 === 0) save();
    if (secs === 1 || secs === 5 || secs === 15 || secs === 30 || secs % 60 === 0) flush(true);
    else if (recording && secs % (secs <= 30 ? 5 : 10) === 0) flush(false);
  }

  function run() {
    if (!w.rrwebRecord || recording) return;
    recording = true;
    try {
      stopRec = w.rrwebRecord.record({
        emit: function (e) {
          // The recorded page address never carries the query string (ad click ids, tokens, emails).
          if (e.type === 4 && e.data && e.data.href) e.data.href = location.origin + location.pathname;
          buf.push(e);
          if (e.type === 2) setTimeout(flush, 300); // get the page itself out early so short visits still replay
          // Stop recording (taps and scroll keep counting) after 30 minutes or roughly 8MB.
          if (buf.length % 50 === 0) {
            bytes += 50 * 400;
            if ((bytes > 8e6 || Date.now() - t0 > 18e5) && stopRec) { stopRec(); stopRec = null; }
          }
        },
        recordAfter: 'DOMContentLoaded', // do not wait for every image before recording starts
        maskAllInputs: true,
        blockClass: 'lens-block',
        maskTextClass: 'lens-mask',
        slimDOMOptions: 'all',
        // No pointer trail on touch screens (there is no pointer); taps are still recorded.
        sampling: { mousemove: n.maxTouchPoints > 0 ? false : 100, scroll: 150, media: 800, input: 'last' },
        recordCanvas: false,
        collectFonts: false,
        inlineImages: false
      });
    } catch (e) {}
  }
  function load() {
    measure();
    var s = d.createElement('script');
    s.src = base + '/rr.js?v=2.2.2';
    s.async = true;
    s.onload = run;
    d.head.appendChild(s);
  }
  // Video: fetch the recorder straight away, so a short visit
  // is still caught. It is an async script, so it never blocks the page.
  if (ses.rec && !priv) load();
  } // end of main()
})();
