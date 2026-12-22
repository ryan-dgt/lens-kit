// Who was this visit? Lens stores ids only (Shopify customer id, order id, Klaviyo profile id).
// Names and emails are fetched live from Shopify and Klaviyo when the viewer asks, and are never
// written to the Lens database or the AI report.
//
//   syncOrders(env)        cron: orders whose cart carried the hidden attribute _lens -> ident table
//   resolveKx(env,sid,kx)  ingest: Klaviyo exchange id -> Klaviyo profile id -> ident table
//   apiWho(u, env)         GET /api/who?sid=   live lookup for one visit (viewer only)

import { integration } from './brand.js';

const ID = /^[a-f0-9]{24}$/;
const SHOPIFY_API = '2026-01';
const KLAVIYO_REV = '2025-07-15';
const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

// ---------- Shopify ----------

let shopToken = { value: '', exp: 0 };
async function shopifyToken(env) {
  if (shopToken.value && Date.now() < shopToken.exp) return shopToken.value;
  const r = await fetch(`https://${env.MYSHOPIFY_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET }),
  });
  if (!r.ok) throw new Error('Shopify sign-in failed: ' + r.status);
  const d = await r.json();
  shopToken = { value: d.access_token, exp: Date.now() + Math.min(3600, (d.expires_in || 3600) - 300) * 1000 };
  return shopToken.value;
}
// On only when the brand file switches Shopify on AND the app's keys are set as secrets.
const hasShopify = (env) => integration('shopify') && !!(env.MYSHOPIFY_DOMAIN && env.SHOPIFY_CLIENT_ID && env.SHOPIFY_CLIENT_SECRET);

async function shopify(env, query, variables) {
  const r = await fetch(`https://${env.MYSHOPIFY_DOMAIN}/admin/api/${SHOPIFY_API}/graphql.json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-shopify-access-token': await shopifyToken(env) },
    body: JSON.stringify({ query, variables }),
  });
  if (!r.ok) throw new Error('Shopify API ' + r.status);
  const d = await r.json();
  if (d.errors) throw new Error('Shopify API: ' + JSON.stringify(d.errors).slice(0, 200));
  return d.data;
}
// Subscription or one-off (only when the brand file switches subscriptions on): a line bought on a
// Shopify selling plan (how Recharge, Skio, Shopify Subscriptions and similar apps sell a subscription at
// checkout) makes the whole order a subscription order. Orders from a visit are always the first order of
// that subscription: renewal orders are created in the background and never carry a visit.
const SUB_LINES = 'lineItems(first: 25) { nodes { sellingPlan { sellingPlanId } } }';
const isSub = (o) => (!integration('subscriptions') ? 0 : o.lineItems && o.lineItems.nodes.some((l) => l.sellingPlan) ? 1 : 0);
const shopAdmin = (env) => `https://admin.shopify.com/store/${String(env.MYSHOPIFY_DOMAIN || '').replace('.myshopify.com', '')}`;

// Orders touched in the last 45 minutes (the cron runs every 10) that carry _lens.
export async function syncOrders(env) {
  if (!hasShopify(env)) return 0;
  const since = new Date(Date.now() - 45 * 60000).toISOString();
  let cursor = null, found = 0;
  const stmts = [];
  for (let page = 0; page < 8; page++) {
    const d = await shopify(
      env,
      `query($q: String!, $after: String) {
         orders(first: 100, after: $after, query: $q, sortKey: UPDATED_AT) {
           pageInfo { hasNextPage endCursor }
           edges { node { id name createdAt customer { id } customAttributes { key value }
             currentTotalPriceSet { shopMoney { amount currencyCode } } ${SUB_LINES} } } } }`,
      { q: `updated_at:>='${since}'`, after: cursor }
    );
    for (const { node: o } of d.orders.edges) {
      const a = o.customAttributes.find((x) => x.key === '_lens');
      if (!a || !ID.test(a.value || '')) continue;
      found++;
      stmts.push(
        env.DB.prepare(
          `INSERT INTO ident (sid, kind, ref, label, amount, currency, ts, cust, sub) VALUES (?1, 'order', ?2, ?3, ?4, ?5, ?6, ?7, ?8)
           ON CONFLICT(sid, kind, ref) DO UPDATE SET label = excluded.label, amount = excluded.amount, currency = excluded.currency, cust = excluded.cust, sub = excluded.sub`
        ).bind(a.value, o.id.split('/').pop(), o.name, +o.currentTotalPriceSet.shopMoney.amount || 0, o.currentTotalPriceSet.shopMoney.currencyCode, Date.parse(o.createdAt), o.customer ? o.customer.id.split('/').pop() : '', isSub(o))
      );
      // An order changes the answer for a visit already filed as "known, no order yet".
      stmts.push(env.DB.prepare(`UPDATE pv SET ctype = '' WHERE sid = ?1 AND ctype = 'lead'`).bind(a.value));
    }
    if (!d.orders.pageInfo.hasNextPage) break;
    cursor = d.orders.pageInfo.endCursor;
  }
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return found;
}

// ---------- Klaviyo ----------

const hasKlaviyo = (env) => integration('klaviyo') && !!env.KLAVIYO_API_KEY;

async function klaviyo(env, path) {
  const r = await fetch('https://a.klaviyo.com/api/' + path, {
    headers: { authorization: 'Klaviyo-API-Key ' + env.KLAVIYO_API_KEY, revision: KLAVIYO_REV, accept: 'application/vnd.api+json' },
  });
  if (!r.ok) throw new Error('Klaviyo API ' + r.status);
  return r.json();
}
// The tag sends Klaviyo's anonymous exchange id once Klaviyo knows the visitor. Swap it for the
// profile id and keep only that (an id, not a name; the exchange id itself is not stored).
export async function resolveKx(env, sid, kx) {
  if (!hasKlaviyo(env) || !ID.test(sid) || !/^[\w.=-]{10,200}$/.test(kx)) return;
  const have = await env.DB.prepare(`SELECT 1 FROM ident WHERE sid = ?1 AND kind = 'klaviyo'`).bind(sid).first();
  if (have) return;
  const r = await fetch(`https://a.klaviyo.com/api/profiles?filter=equals(_kx,"${kx}")&fields[profile]=created`, {
    headers: { authorization: 'Klaviyo-API-Key ' + env.KLAVIYO_API_KEY, revision: KLAVIYO_REV, accept: 'application/vnd.api+json' },
  });
  if (!r.ok) return; // unknown or made-up exchange id
  const d = await r.json();
  const id = d.data && d.data[0] && d.data[0].id;
  if (id) await env.DB.prepare(`INSERT OR IGNORE INTO ident (sid, kind, ref, ts) VALUES (?1, 'klaviyo', ?2, ?3)`).bind(sid, String(id).slice(0, 60), Date.now()).run();
}
async function klaviyoProfile(env, id) {
  const d = await klaviyo(env, `profiles/${encodeURIComponent(id)}?fields[profile]=email,first_name,last_name`);
  const a = d.data.attributes;
  return { id, email: a.email || '', name: [a.first_name, a.last_name].filter(Boolean).join(' ') };
}

// ---------- the live lookup ----------

export async function apiWho(u, env) {
  const sid = u.searchParams.get('sid') || '';
  if (!ID.test(sid)) return json({ error: 'bad sid' }, 400);
  const [pvs, idents] = (
    await env.DB.batch([
      env.DB.prepare(`SELECT MIN(ts) t0, MAX(ts + dur) t1, MAX(cid) cid, MAX(kl) kl FROM pv WHERE sid = ?1`).bind(sid),
      env.DB.prepare(`SELECT kind, ref, label, amount, currency, ts FROM ident WHERE sid = ?1 ORDER BY ts`).bind(sid),
    ])
  ).map((r) => r.results);
  const s = pvs[0] || {};
  if (!s.t0) return json({ error: 'not found' }, 404);
  const out = { customer: null, klaviyo: null, orders: [], notes: [] };
  const jobs = [];

  if (s.cid && hasShopify(env)) {
    jobs.push(
      shopify(env, `query($id: ID!) { customer(id: $id) { displayName defaultEmailAddress { emailAddress } numberOfOrders amountSpent { amount currencyCode } } }`, { id: 'gid://shopify/Customer/' + s.cid })
        .then((d) => {
          const c = d.customer;
          if (c) out.customer = { id: s.cid, name: c.displayName, email: (c.defaultEmailAddress && c.defaultEmailAddress.emailAddress) || '', orders: +c.numberOfOrders || 0, spent: +c.amountSpent.amount || 0, currency: c.amountSpent.currencyCode, url: `${shopAdmin(env)}/customers/${s.cid}` };
        })
        .catch((e) => out.notes.push('Shopify customer lookup failed: ' + e.message))
    );
  }

  const orders = idents.filter((i) => i.kind === 'order');
  if (orders.length && hasShopify(env)) {
    jobs.push(
      shopify(env, `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { id name createdAt displayFinancialStatus currentTotalPriceSet { shopMoney { amount currencyCode } } customer { displayName defaultEmailAddress { emailAddress } } lineItems(first: 10) { edges { node { title quantity } } } } } }`,
        { ids: orders.map((o) => 'gid://shopify/Order/' + o.ref) })
        .then((d) => {
          out.orders = d.nodes.filter(Boolean).map((o) => ({
            id: o.id.split('/').pop(), name: o.name, when: o.createdAt, status: o.displayFinancialStatus,
            total: +o.currentTotalPriceSet.shopMoney.amount, currency: o.currentTotalPriceSet.shopMoney.currencyCode,
            customer: o.customer ? o.customer.displayName : '', email: (o.customer && o.customer.defaultEmailAddress && o.customer.defaultEmailAddress.emailAddress) || '',
            items: o.lineItems.edges.map((e) => e.node.quantity + ' x ' + e.node.title),
            url: `${shopAdmin(env)}/orders/${o.id.split('/').pop()}`,
          }));
        })
        .catch((e) => out.notes.push('Shopify order lookup failed: ' + e.message))
    );
  }

  const kp = idents.find((i) => i.kind === 'klaviyo');
  if (kp && hasKlaviyo(env)) {
    jobs.push(klaviyoProfile(env, kp.ref).then((p) => { out.klaviyo = p; }).catch((e) => out.notes.push('Klaviyo lookup failed: ' + e.message)));
  }
  await Promise.all(jobs);
  if (out.klaviyo) out.klaviyo.url = 'https://www.klaviyo.com/profile/' + out.klaviyo.id;
  out.known = !!(out.customer || out.klaviyo || out.orders.length);
  return json(out);
}

// ---------- new or returning customer ----------
//
// Shopify order history decides it, for every visit we can tie to a Shopify customer:
//   returning = the customer's first order was before this visit started
//   new       = the customer's first ever order came out of this visit
//   lead      = a known person (email list, account) with no order yet
// A visit nobody can be tied to stays '' (not a customer as far as we can tell).
// The customer is found through, in order: the logged-in customer id, an order from this visit,
// a browser we have tied to a customer before, or the Klaviyo profile's email matched in Shopify.
// Emails pass through here in memory only; ids are all that is stored.
export async function classifyCustomers(env, hours = 24, limit = 250) {
  if (!hasShopify(env)) return { checked: 0 };
  const D = env.DB;
  const since = Date.now() - hours * 3600e3;
  // Later page views of a visit that is already classified take the same answer.
  await D.prepare(
    `UPDATE pv SET ctype = (SELECT p.ctype FROM pv p WHERE p.sid = pv.sid AND p.ctype != '' LIMIT 1),
                   cust = (SELECT p.cust FROM pv p WHERE p.sid = pv.sid AND p.ctype != '' LIMIT 1)
     WHERE ctype = '' AND ts > ?1 AND sid IN (SELECT sid FROM pv WHERE ctype != '' AND ts > ?1)`
  ).bind(since).run();

  const rows = (
    await D.prepare(
      `SELECT sid, MIN(ts) t0, MAX(vid) vid, MAX(cid) cid FROM pv WHERE ts > ?1 AND ctype = '' GROUP BY sid
       HAVING MAX(cid) != '' OR sid IN (SELECT sid FROM ident) OR MAX(vid) IN (SELECT vid FROM known)
       ORDER BY t0 DESC LIMIT ?2`
    ).bind(since, limit).all()
  ).results;
  if (!rows.length) return { checked: 0 };
  const sids = JSON.stringify(rows.map((r) => r.sid)), vids = JSON.stringify(rows.map((r) => r.vid));
  const [ids, knowns] = (
    await D.batch([
      D.prepare(`SELECT sid, kind, ref, cust FROM ident WHERE sid IN (SELECT value FROM json_each(?1))`).bind(sids),
      D.prepare(`SELECT vid, cust FROM known WHERE vid IN (SELECT value FROM json_each(?1))`).bind(vids),
    ])
  ).map((r) => r.results);
  const knownOf = Object.fromEntries(knowns.map((k) => [k.vid, k.cust]));

  // Klaviyo profiles we have not matched to Shopify yet (a few per run, to stay inside API limits).
  const profiles = [...new Set(ids.filter((i) => i.kind === 'klaviyo').map((i) => i.ref))];
  const kmap = {};
  if (profiles.length) {
    const have = (await D.prepare(`SELECT profile, cust FROM kmap WHERE profile IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(profiles)).all()).results;
    have.forEach((h) => { kmap[h.profile] = h.cust; });
    const todo = hasKlaviyo(env) ? profiles.filter((p) => !(p in kmap)).slice(0, 15) : [];
    for (const pid of todo) {
      try {
        const email = (await klaviyoProfile(env, pid)).email;
        let cust = '';
        if (email) {
          const d = await shopify(env, `query($q: String!) { customers(first: 1, query: $q) { edges { node { id } } } }`, { q: 'email:"' + email.replace(/["\\]/g, '') + '"' });
          cust = d.customers.edges[0] ? d.customers.edges[0].node.id.split('/').pop() : '';
        }
        kmap[pid] = cust;
        await D.prepare(`INSERT INTO kmap (profile, cust, ts) VALUES (?1, ?2, ?3) ON CONFLICT(profile) DO UPDATE SET cust = excluded.cust, ts = excluded.ts`).bind(pid, cust, Date.now()).run();
      } catch (e) {
        console.error('klaviyo to shopify match failed', String(e));
      }
    }
  }

  // Which Shopify customer is behind each visit?
  const plan = rows.map((r) => {
    const mine = ids.filter((i) => i.sid === r.sid);
    const orders = mine.filter((i) => i.kind === 'order');
    const kp = mine.find((i) => i.kind === 'klaviyo');
    const pending = kp && hasKlaviyo(env) && !(kp.ref in kmap); // Klaviyo match still to do: leave this visit for the next run
    const cust = r.cid || (orders.find((o) => o.cust) || {}).cust || knownOf[r.vid] || (kp && kmap[kp.ref]) || '';
    return { ...r, cust, orders: orders.map((o) => o.ref), pending };
  });

  // Their order history, from Shopify.
  const custIds = [...new Set(plan.map((p) => p.cust).filter(Boolean))];
  const first = {};
  for (let i = 0; i < custIds.length; i += 40) {
    const d = await shopify(env,
      `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Customer { id orders(first: 1, sortKey: CREATED_AT) { edges { node { id createdAt } } } } } }`,
      { ids: custIds.slice(i, i + 40).map((c) => 'gid://shopify/Customer/' + c) });
    d.nodes.filter(Boolean).forEach((c) => {
      const o = c.orders.edges[0];
      first[c.id.split('/').pop()] = o ? { id: o.node.id.split('/').pop(), at: Date.parse(o.node.createdAt) } : null;
    });
  }

  const stmts = [], tally = { returning: 0, new: 0, lead: 0 };
  for (const p of plan) {
    if (!p.cust && p.pending) continue;
    let type = 'lead';
    const f = p.cust ? first[p.cust] : null;
    if (f && f.at < p.t0) type = 'returning';
    else if (f && p.orders.includes(f.id)) type = 'new';
    tally[type]++;
    stmts.push(D.prepare(`UPDATE pv SET ctype = ?1, cust = ?2 WHERE sid = ?3`).bind(type, p.cust, p.sid));
    if (p.cust) stmts.push(D.prepare(`INSERT INTO known (vid, cust, ts) VALUES (?1, ?2, ?3) ON CONFLICT(vid) DO UPDATE SET cust = excluded.cust, ts = excluded.ts`).bind(p.vid, p.cust, Date.now()));
  }
  for (let i = 0; i < stmts.length; i += 50) await D.batch(stmts.slice(i, i + 50));
  return { checked: plan.length, ...tally };
}

// Orders linked before the subscription flag existed (or by a path that did not ask for it): look them up
// in Shopify, 50 at a time, and mark each subscription or one-off. Runs on the 10-minute cron; cheap once
// everything is marked, since it only reads rows still NULL.
export async function markSubscriptions(env) {
  if (!hasShopify(env) || !integration('subscriptions')) return 0;
  const rows = (await env.DB.prepare(`SELECT DISTINCT ref FROM ident WHERE kind = 'order' AND sub IS NULL LIMIT 400`).all()).results;
  const stmts = [];
  for (let i = 0; i < rows.length; i += 50) {
    const ids = rows.slice(i, i + 50).map((r) => r.ref);
    const d = await shopify(env, `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { id ${SUB_LINES} } } }`, { ids: ids.map((x) => 'gid://shopify/Order/' + x) });
    const got = {};
    d.nodes.filter(Boolean).forEach((o) => { got[o.id.split('/').pop()] = isSub(o); });
    // An order Shopify no longer returns (deleted) is filed as one-off so it is not asked about forever.
    for (const ref of ids) stmts.push(env.DB.prepare(`UPDATE ident SET sub = ?1 WHERE kind = 'order' AND ref = ?2`).bind(got[ref] ?? 0, ref));
  }
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return rows.length;
}

// The checkout pixel says "this visit just completed order N". Ask Shopify before believing it:
// the order must exist and be under two hours old. Then link it like a cart-attribute order.
export async function linkOrder(env, sid, orderId) {
  if (!hasShopify(env) || !ID.test(sid) || !/^\d{5,20}$/.test(orderId)) return;
  const d = await shopify(env, `query($id: ID!) { order(id: $id) { id name createdAt customer { id } currentTotalPriceSet { shopMoney { amount currencyCode } } ${SUB_LINES} } }`, { id: 'gid://shopify/Order/' + orderId });
  const o = d.order;
  if (!o || Date.now() - Date.parse(o.createdAt) > 2 * 3600e3) return;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO ident (sid, kind, ref, label, amount, currency, ts, cust, sub) VALUES (?1, 'order', ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT(sid, kind, ref) DO UPDATE SET label = excluded.label, amount = excluded.amount, currency = excluded.currency, cust = excluded.cust, sub = excluded.sub`
    ).bind(sid, orderId, o.name, +o.currentTotalPriceSet.shopMoney.amount || 0, o.currentTotalPriceSet.shopMoney.currencyCode, Date.parse(o.createdAt), o.customer ? o.customer.id.split('/').pop() : '', isSub(o)),
    env.DB.prepare(`UPDATE pv SET ctype = '' WHERE sid = ?1 AND ctype IN ('', 'lead')`).bind(sid),
  ]);
}

// Who bought? The customers behind the purchases credited to one or more Meta ads, for the viewer's
// ad table. Lens holds the order ids; names, emails and items are fetched from Shopify right now
// and are not stored.
//   GET /api/buyers?from=&to=[&ad=<id,id,...>][&type=new|returning][&dev=]     (no ad = every linked purchase in the dates)
export async function apiBuyers(u, env, from, to) {
  const p = u.searchParams;
  const adIds = (p.get('ad') || '').split(',').filter((x) => /^\d{5,25}$/.test(x)).slice(0, 500);
  const type = ['new', 'returning', 'sub', 'oneoff', 'subnew', 'subret'].includes(p.get('type')) ? p.get('type') : '';
  const dev = ['Mobile', 'Desktop', 'Tablet'].includes(p.get('dev')) ? p.get('dev') : '';
  const rows = (
    await env.DB.prepare(
      `SELECT i.sid, i.ref, i.label, i.amount, i.currency, i.ts, i.sub, (SELECT MAX(ctype) FROM pv WHERE sid = i.sid) ctype
       FROM ident i WHERE i.kind = 'order' AND i.sid IN (
         SELECT sid FROM pv WHERE day BETWEEN ?1 AND ?2 AND (?5 = 0 OR (n = 1 AND content IN (SELECT value FROM json_each(?3)))) AND (?4 = '' OR dev = ?4))
       ORDER BY i.ts DESC LIMIT ?6`
    ).bind(from, to, JSON.stringify(adIds), dev, adIds.length ? 1 : 0, adIds.length ? 80 : 250).all()
  ).results.filter((r) => !type || (type === 'sub' ? r.sub === 1 : type === 'oneoff' ? r.sub === 0 : type === 'subnew' ? r.sub === 1 && r.ctype === 'new' : type === 'subret' ? r.sub === 1 && r.ctype === 'returning' : r.ctype === type));
  if (!rows.length) return json({ buyers: [] });
  const detail = {};
  if (hasShopify(env)) {
    try {
      // 50 orders per call keeps each lookup inside Shopify's query cost limit.
      for (let k = 0; k < rows.length; k += 50) {
        const d = await shopify(env,
          `query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { id name createdAt displayFinancialStatus
             customer { displayName numberOfOrders defaultEmailAddress { emailAddress } }
             lineItems(first: 8) { edges { node { title quantity } } } } } }`,
          { ids: rows.slice(k, k + 50).map((r) => 'gid://shopify/Order/' + r.ref) });
        d.nodes.filter(Boolean).forEach((o) => { detail[o.id.split('/').pop()] = o; });
      }
    } catch (e) {
      return json({ error: 'Shopify lookup failed: ' + e.message }, 502);
    }
  }
  return json({
    buyers: rows.map((r) => {
      const o = detail[r.ref] || {}, c = o.customer || {};
      return {
        sid: r.sid, order: r.label || o.name || r.ref, order_number: String(r.label || o.name || '').replace(/\D/g, ''), when: o.createdAt || new Date(r.ts).toISOString(),
        customer: c.displayName || '(no customer on the order)', email: (c.defaultEmailAddress && c.defaultEmailAddress.emailAddress) || '',
        orders_to_date: c.numberOfOrders == null ? null : +c.numberOfOrders, type: r.ctype === 'new' ? 'New customer' : r.ctype === 'returning' ? 'Existing customer' : 'Not labelled yet',
        purchase: r.sub === 1 ? 'New subscription' : r.sub === 0 ? 'One-off' : 'Not checked yet',
        total: r.amount, currency: r.currency, status: o.displayFinancialStatus || '',
        items: o.lineItems ? o.lineItems.edges.map((e) => e.node.quantity + ' x ' + e.node.title) : [],
        url: `${shopAdmin(env)}/orders/${r.ref}`,
      };
    }),
  });
}
