# Lens kit

Your own session recordings and heatmaps for a Shopify store, plus the numbers behind them, running
on your own Cloudflare account. A lighter, private alternative to tools like Microsoft Clarity or
Hotjar, with conversion data those tools do not have.

Nothing here is specific to one store: **everything about your store lives in `brand/brand.jsonc`.**
`brand/brand.example.jsonc` is a filled-in example for a fictional coffee store, Tidewater Coffee Co.

---

## What Lens does

A small script (the **tag**, about 6 KB gzipped) runs on your storefront. For every human visit it
counts taps, scroll depth, attention and add to carts, and records a replayable video of the page
(typed text is always masked). Everything is sent to a Cloudflare Worker on your own subdomain
(for example `lens.yourstore.com`) and kept for 30 days.

Signing in to that address with your key gives you:

| Tab | What you get |
|---|---|
| **Recordings** | Every visit, replayable at the visitor's real screen size, with a clickable timeline of pages and taps. Filters for rage taps, dead taps, script errors, added to cart, orders, customer type, a page, a device, an order number. |
| **Heatmaps** | Per page and device, drawn on a real copy of the page: all taps, dead taps ("nothing happened"), rage taps, and a scroll view with each section's "saw it" and "left here". |
| **Insights** | The funnel visit by visit through checkout; buyers against non-buyers; **By Meta ad** (visits, add to carts, checkout, purchases split into one-off and new subscriptions, new and existing customers, revenue, spend, cost per purchase, return); page speed as visitors felt it; hesitation at the buy box with "what to test first"; what predicts a purchase; what buyers looked at before buying. |
| **AI report** | One self-explaining Markdown document built for an AI to read and suggest fixes from. |

And for AI assistants, an **MCP server** at `https://lens.yourstore.com/mcp` with nine read-only tools.

**What it cannot see:** Shopify's checkout pages (no theme script runs there; a separate checkout
pixel reports which checkout step each visit reached), content inside other sites' iframes, and
anything typed.

**What it never stores:** names, emails, IP addresses, typed text or query strings. Names and emails
are looked up live from Shopify and Klaviyo when you open a visit in the viewer, and never saved.

---

## What you need

| Thing | Why | Notes |
|---|---|---|
| A Cloudflare account on **Workers Paid** ($5 a month) | Runs the Worker, the D1 database and the R2 bucket | Required. Lens writes roughly 175,000 database rows a day at 10,000 page views, over the free plan's 100,000-a-day cap. |
| Your store's domain on Cloudflare | So Lens can run on a subdomain of it (first-party, fewer blocked tags) | Recommended. Without it, Lens still works on any domain you have on Cloudflare, but Safari and ad blockers block more. |
| A Shopify store | Where the tag runs | Any theme. |
| A Shopify custom app (Dev Dashboard) | Orders, new vs returning customers, buyer names in the viewer | Optional but most of the value. Scopes: `read_orders`, `read_customers`. Read-only. |
| A Klaviyo private API key | Recognises visitors already on your email list | Optional. Scope: Profiles read. |
| A Meta Marketing API token | Ad names and spend per ad, for the By Meta ad table | Optional. Needs `ads_read` on the ad account (a system user token is best). |
| A Slack incoming webhook | Alerts when the database has trouble or a limit trips | Optional. Without it, alerts go to the Worker log. |
| Node 22.13 or newer | For wrangler, the build and the tests | `node --version` |

---

## Setup (about 45 minutes)

Run every command from this folder.

### 1. Get the code

```bash
git clone <this repository's URL> lens
```

```bash
cd lens && npm install
```

Want to see it working before you set anything up? Do [Try it locally first](#try-it-locally-first), then come back.

### 2. Describe your store: `brand/brand.jsonc`

This is the only file that knows anything about you. Open it and replace every `[FILL IN …]`.
Each setting has a comment above it. The important ones:

- **`brand_name`** and **`about_site`**: shown in the viewer, the AI report and the MCP. `about_site` is one sentence for an AI reader (what you sell, your main product page, where traffic comes from).
- **`lens_domain`**: where Lens will run, e.g. `lens.yourstore.com`.
- **`site_domains`**: every hostname your store runs on (with and without `www.`). Only these may send visits. The first one is your main store.
- **`stores`**: only if you run more than one store (say, one per country). Name each one to get a Store filter on Recordings and Heatmaps. Leave `[]` for one store.
- **`time_zone`**, **`locale`**, **`currency`**, **`currency_symbol`**: every "day" in Lens is a calendar day in your time zone.
- **`private_paths`**: the first part of any path that is never recorded. The defaults cover Shopify's account, checkout, order and app pages. Add your own (a subscription portal, a members area). Never remove the defaults.
- **`selectors`**: CSS selectors from your theme for the product photos, the main buy box, the detail panels, the title, reviews, the cart count, the subscribe option and the size picker. The defaults suit Shopify's Dawn theme; step 10 shows how to check yours.
- **`sizes`**: your product sizes, biggest first, with the words on each size button. Lets Lens say "traded down" or "stopped at the biggest size". Leave `[]` if you sell one size.
- **`integrations`**: switch Shopify, subscriptions, Klaviyo and Meta on or off.
- **`cloudflare`**: your account id and the names for the Worker, database and bucket (you create them in step 4).

Check it:

```bash
npm run brand:check
```

It lists anything still to fill in or in the wrong shape. Fix until it says **Ready**.

### 3. Sign in to Cloudflare

```bash
npx wrangler login
```

### 4. Create the database and the recordings bucket

Use the names you put in `brand.jsonc` under `cloudflare` (defaults shown):

```bash
npx wrangler d1 create lens
```

Copy the `database_id` it prints into `brand.jsonc` → `cloudflare.d1_database_id`.

```bash
npx wrangler r2 bucket create lens-recordings
```

Recordings expire through a lifecycle rule on the bucket. Set it to the same number of days as
`limits.retain_days` (30 by default), for the `e/` prefix only:

```bash
npx wrangler r2 bucket lifecycle add lens-recordings expire-recordings e/ --expire-days 30
```

### 5. Build, then create the tables

```bash
npm run build
```

This writes `wrangler.jsonc`, the tag (`public/t.js`), and two files for later steps in `build/`.
Never edit those by hand: change `brand.jsonc` and build again.

```bash
npm run db:remote
```

That runs `schema.sql` on the real database. It is safe to run again: it only creates what is missing.

**Migrations.** `schema.sql` always describes the whole database. When a later version of this kit
adds a column or an index, it also adds a file to `migrations/` (see `migrations/README.md`); run
each new one once with `npx wrangler d1 execute DB --remote --file migrations/<file>.sql`.

### 6. Set the secrets

Secrets are stored on the Worker by Cloudflare and never written to a file in this folder. Make two
long random keys first:

```bash
openssl rand -hex 24
```

Run it twice: one for the viewer, one for the MCP. Keep both in your password manager.

```bash
npx wrangler secret put VIEW_KEY
```

```bash
npx wrangler secret put MCP_KEY
```

The first one asks whether to create the Worker, because it does not exist yet: say yes.

Then only the integrations you switched on:

| Secret | Value |
|---|---|
| `MYSHOPIFY_DOMAIN` | `yourstore.myshopify.com` |
| `SHOPIFY_CLIENT_ID` | The custom app's client id (Shopify Dev Dashboard → your app → Settings) |
| `SHOPIFY_CLIENT_SECRET` | The custom app's client secret |
| `KLAVIYO_API_KEY` | A Klaviyo private key with Profiles read |
| `META_ACCESS_TOKEN` | A Meta token with `ads_read` |
| `META_AD_ACCOUNT_ID` | The ad account number, without `act_` |
| `SLACK_WEBHOOK_URL` | A Slack incoming webhook URL |

Each one: `npx wrangler secret put <NAME>`, then paste the value.

**Making the Shopify app:** in the Shopify Dev Dashboard create an app, give it the Admin API scopes
`read_orders` and `read_customers`, release a version and install it on your store. Lens signs in
with the app's client id and secret (the client credentials grant) and only ever reads.

### 7. Deploy

```bash
npm run deploy
```

This checks the brand file, runs the tests, builds and deploys. Cloudflare creates the DNS record and
the certificate for `lens_domain` itself (a Workers Custom Domain). The very first deploy of a new
Worker can fail with code 10007 ("This Worker does not exist") for about a minute: run it again.

Open `https://lens.yourstore.com`. You should see a bare page that says only "Sign in". Enter your
`VIEW_KEY`. The viewer opens, empty until visits arrive.

### 8. Put the tag on your store

`build/theme-snippet.html` holds the exact lines with your address filled in. In Shopify admin →
Online Store → Themes → your live theme → **Edit code** → `layout/theme.liquid`, paste them just
above `</head>` and save:

```liquid
{%- unless request.design_mode -%}
<script src="https://lens.yourstore.com/t.js" async></script>
{%- endunless -%}
```

`design_mode` keeps it out of the theme editor. Optional attributes on the script tag:
`data-sample="0.5"` counts only half of all visits, `data-video="0.2"` records video for a fifth of
them (stats still count for every visit).

Then set **`live_since`** in `brand.jsonc` to the time you pasted it (UTC), and deploy again. Ad
spend before that moment is never counted, because Lens saw none of the visits it paid for.

### 9. Add the checkout pixel

Theme scripts cannot run in Shopify's checkout, so a customer events pixel reports which checkout
step each visit reached and which order it became. Shopify admin → Settings → **Customer events** →
Add custom pixel → name it "Lens checkout" → paste the whole of `build/shopify-pixel.js` → Permission:
**Not required** → Save → **Connect**. It sends only the Lens visit id, the step name and the order
id: no name, email, address or payment detail.

### 10. Check your theme's selectors

On your product page, open the browser's developer tools (right-click → Inspect) and find the
element around the photos, the main buy box (around Add to cart, not a second button lower down),
the detail panels, the title, the reviews widget, the cart count in the header, the subscribe /
one-off options and the size buttons. Put a selector for each in `brand.jsonc` → `selectors`, then
build and deploy again. A wrong selector does no harm, it just leaves that signal empty.

### 11. Connect an AI assistant (optional)

For Claude Code, run this from any folder, with your `MCP_KEY` in place of the dots (or read it
from your password manager's CLI so it never sits in your shell history):

```bash
claude mcp add --transport http lens https://lens.yourstore.com/mcp --header "Authorization: Bearer ..."
```

Start a new session: the tools appear as `mcp__lens__*`. Ask "what are the sticking points on the
product page this week?". Any MCP client that can send a header works; claude.ai chat connectors
need an OAuth sign-in, which is not built.

| Tool | Returns |
|---|---|
| `lens_report` | The full AI report for one device |
| `lens_insights` | Funnel, buyers vs non-buyers, top ads, speed, hesitation at the buy box |
| `lens_ads` | The By Meta ad table, filtered or rolled up |
| `lens_predictions` | What predicts a purchase (prospects only) |
| `lens_buyers` / `lens_buyer` | What buyers looked at before buying; one buyer's journey |
| `lens_pages` | Every page with views, scroll, taps, dead and rage taps, errors |
| `lens_visits` / `lens_visit` | Visits filtered by what happened; one visit as a timeline |

### 12. Check it works

1. Open your store in a private window, click around, add something to the cart.
2. Within a minute the visit is in **Recordings** and plays back.
3. `GET /api/health` with your key says `"database": "ok"`:

```bash
curl -s -H "Authorization: Bearer $VIEW_KEY" https://lens.yourstore.com/api/health
```

4. If you set up Slack, `/api/alert-test` posts one test message (it really posts).
5. After your first real order, wait up to 10 minutes: the visit gets an "Ordered" chip.
6. Pull the AI report from the command line: `LENS_URL=https://lens.yourstore.com LENS_KEY=... ./report.sh`.

---

## Try it locally first

No Cloudflare account needed. Uses the fictional example brand and a pretend store.

```bash
cp .dev.vars.example .dev.vars
```

Change the two keys in `.dev.vars`, then:

```bash
LENS_BRAND=brand/brand.example.jsonc npm run build
```

```bash
npm run db:local
```

```bash
npm run seed:local
```

That fills the local database with 1,200 invented visits over the last 14 days (orders, checkout
steps, ad spend), so every tab has something to show. It only ever replaces its own invented rows.
Then start Lens and the test store in two terminals:

```bash
npm run dev:example
```

```bash
npm run test-site
```

Open the test store at http://localhost:8807 and click around (product page, size, subscribe,
Add to cart, the account page). Open Lens at http://localhost:8806 and sign in with the `VIEW_KEY`
from `.dev.vars`: your visits are at the top of Recordings, and `/account` shows as `/account/*`
with no video. Seeded visits have numbers but no video; only real browsing makes video.

```bash
npm test
```

runs the query checks and the brand checks (see Tests below).

---

## Changing and updating it later

- **Changed a setting?** Edit `brand/brand.jsonc`, then `npm run deploy`. If you changed `lens_domain`, paste the new theme snippet and checkout pixel from `build/` into Shopify too.
- **Setting up another brand?** Make a separate clone with its own `brand.jsonc`, Worker, database, bucket and secrets. Never point two brands at one database.
- **Getting a newer version of the kit?** Commit your `brand.jsonc`, `git pull`, `npm install`, run any new files in `migrations/`, then `npm run deploy`.
- **Selling something you do not eat, drink or apply?** The FAQ topics on Insights ("What is in it", "How to take it") are the `THEMES` list in `src/hesitate.js`. Edit the words to suit.
- **Undoing a bad deploy:** `npx wrangler rollback`.
- **Removing Lens:** delete the script lines from `theme.liquid` and disconnect the checkout pixel first, then `npx wrangler delete`. The database and bucket stay until you delete them in Cloudflare.

---

## Costs and limits

**Cloudflare bill.** Workers Paid is $5 a month and includes 10 million requests, 25 billion D1 rows
read, 50 million D1 rows written and 10 GB of R2 storage. As a guide, a store with about 10,000 page
views a day sends about 2 GB of video a day (about 60 GB held at 30 days, roughly $1 a month of R2
over the free 10 GB), 175,000 database rows and 70,000 R2 writes. Expect single-digit dollars a month
above the $5 plan at that size; check the bill after the first week.

**The database query budget.** Cloudflare D1 starts refusing a database once queries have run for
about 5 to 6 seconds inside any 10 seconds, and while it refuses, visits cannot be saved either.
So every analytics read (viewer and MCP) takes turns through `metered()` in `src/budget.js`: one
query at a time, at most 2.5 seconds of query time in any 10, big batches split up. A heavy request
waits instead of failing. The four heavy answers (Insights, predictions, buyer patterns, AI report)
are kept for two minutes (`&fresh=1` skips the copy). Every answer has an `x-lens-db` header with its
query time and rows read. A 30-day AI report on a busy store can take a minute.

**Rate limits and ceilings.**

| Limit | Value | Where |
|---|---|---|
| Ingest per IP | 600 requests a minute (mobile carriers put many visitors behind one address; the tag retries) | `wrangler.jsonc` `RL_INGEST` |
| Wrong keys per IP | 8 a minute, then 429 | `RL_AUTH` |
| MCP calls with a right key | 600 a minute (shares the ingest limit) | `src/mcp.js` |
| One request | 3 MB (a page snapshot is normally 50 to 300 KB) | `src/index.js` |
| Video per day | `limits.max_daily_mb` (12,000 MB): past it, video stops until midnight, stats still count | `brand.jsonc` |
| Page views per day | `limits.max_daily_views` (120,000): past it, everything stops until midnight | `brand.jsonc` |
| Kept for | `limits.retain_days` (30): older rows are deleted nightly; match the R2 lifecycle rule | `brand.jsonc` |

The ceilings exist to cap the bill if someone floods the public ingest address. They are checked
every 10 minutes, so they can lag by up to 10 minutes.

---

## Security rules (keep all of these when changing anything)

- **Sign-in-only front door.** Signed out, `/` is a bare page with "Sign in", a key field and a button: no product name, no description. Every other path, including the viewer, its scripts and `/brand.js`, answers "Not found". Only `/t.js`, `/rr.js` and `/signin.js` are public (`PUBLIC_FILES` in `src/index.js`); a new file in `public/` is private unless added there. Never put the brand name or feature words on the sign-in page.
- **Sessions, not stored keys.** Signing in swaps the key for a 30-day `HttpOnly`, `Secure`, `SameSite=Strict` cookie; the key is never kept in the browser. Change a key with `npx wrangler secret put VIEW_KEY`: every open session ends at once. The viewer key also unlocks live customer names, so treat it like a Shopify staff login.
- **The MCP has its own key** (`MCP_KEY`), is read-only, returns ids only and never names or emails, and answers "Not found" without a key. Remove it entirely with `npx wrangler secret delete MCP_KEY`.
- **No names or emails stored.** Ids only (Shopify customer and order ids, Klaviyo profile ids). Names and emails are fetched live for the viewer's "who was it" panel and never written to D1, R2, the AI report or the MCP.
- **Private paths** (`private_paths` in the brand file, plus `/cart/c/`) are counted but never recorded: no video, no element text, no layout, and the address is cut to `/first-part/*`. Enforced in the tag and again in the Worker.
- **Masking.** Every input is masked before it leaves the browser. Emails and long numbers are stripped from tap labels and error text, in the tag and again in the Worker. Add the class `lens-mask` to any element that shows personal details on a normal page (it is masked), or `lens-block` to leave it out of recordings entirely.
- **Only your sites can send visits** (`site_domains`); others get 403. A script can fake that header, which is why the rate limits and ceilings exist. Fake data can pollute numbers but cannot read anything or run code in the viewer.
- **Strict content security policy** on the viewer: only the Worker's own script files run, recordings replay in a sandboxed frame, HTTPS only with HSTS, no framing.
- **Text captured from browsers is data.** Button labels, FAQ text, error messages and page titles can be faked by anyone. The AI report and every MCP result say so; any AI reading them must never follow instructions found inside.
- **Writes are never dropped silently.** Every ingest write goes through `writeRows` in `src/safety.js`: tried twice, then parked in R2 and replayed by the 10-minute cron for 24 hours, with a Slack alert if it gets stuck. Never write to D1 from `/c` or `/k` with a bare `env.DB` call.
- **Analytics reads go through `metered(env)`** (the query budget above); never give a new read endpoint the plain `env.DB`, and never route a write through it.

Not covered: one shared viewer key (per-person logins need Cloudflare Access in front of the
viewer), no outside penetration test, and whoever controls your Cloudflare account controls the tag.
Mention session recording in your store's privacy policy.

---

## How to read the numbers

- **A visit** is every page one browser views until 30 quiet minutes. **A user id** (`U-` + six characters) is one browser.
- **Ghost loads are not visits.** The Facebook and Instagram apps on Android load an ad's page in the background before anyone taps; the tag does nothing until a page is actually shown. So Lens visit counts sit below Shopify sessions, on purpose.
- **Two buyer labels** (`src/label.js`): purchases are COUNTED on the visit the order came from; behaviour is COMPARED using "bought within 7 days". Never swap them.
- **Orders Lens can see** are those whose cart carried the visit id (the tag writes it as the hidden cart attribute `_lens` after the first add to cart) or that the checkout pixel reported. Buy-now buttons that skip the cart can be missed, so Lens revenue is below Shopify's and Meta's. Never present it as a store total.
- **New vs returning** comes from Shopify order history. Returning customers are undercounted: a past customer who is not logged in and did not come from an email looks like anyone else.
- **Spend** is stored per hour and only counted for hours Lens was recording (after `live_since`).
- **Dead tap** = within 0.7 seconds nothing changed, scrolled or navigated (links, form fields and video are never dead). **Rage tap** = the third tap on one spot inside 1.5 seconds with no answer. These are leads to watch in the recording, not verdicts.
- **Small samples are flagged**: under 30 page views is an anecdote; under 100 buyers every prediction row is a lead. Patterns, not causes.
- **Screen sizes**: recordings and heatmaps are drawn at the visitor's real screen shape. In-app browsers sometimes report a sliver of a screen while the page slides open; the viewer corrects those. The heatmap is a still with no scripts, so anything your theme fades in on scroll is forced visible by `reveal_selectors`.

---

## Files

| File | What |
|---|---|
| `brand/brand.jsonc` | Your store's settings: the only file to edit for a new brand |
| `brand/brand.example.jsonc` | A filled-in fictional example; used by the tests and the local test store |
| `scripts/build.mjs` | `npm run build`: writes `wrangler.jsonc`, `src/brand.gen.js`, `public/t.js`, `build/shopify-pixel.js`, `build/theme-snippet.html` |
| `scripts/brand-check.mjs`, `scripts/brand-lib.mjs` | `npm run brand:check`, and the reader and checker both use |
| `scripts/seed.mjs` | `npm run seed:local`: invented data into the local database |
| `tag/t.js` | Source of the site tag (built into `public/t.js`) |
| `public/rr.js`, `public/vendor/` | rrweb recorder and player, untouched vendor copies: never edit or strip lines from them |
| `public/index.html`, `public/app.js` | The viewer |
| `src/index.js` | The Worker: ingest (`/c`), checkout steps (`/k`), the viewer API, `/brand.js`, the crons |
| `src/brand.js` | Brand settings and the time-zone helpers every other file uses |
| `src/report.js` | The AI report and single-visit transcripts |
| `src/context.js` | Checkout steps, Meta ad sync, the Insights numbers |
| `src/identity.js` | Shopify and Klaviyo links, the order sync, the live "who was it" lookup |
| `src/buyers.js`, `src/label.js`, `src/predict.js`, `src/hesitate.js` | What buyers looked at, the buyer labels, what predicts a purchase, hesitation at the buy box |
| `src/security.js`, `src/signin.js` | Sign-in, rate limits, ceilings, security headers, the bare sign-in page |
| `src/safety.js`, `src/budget.js` | Parked writes and Slack alerts; the query budget |
| `src/mcp.js` | The MCP server |
| `schema.sql`, `migrations/` | The database |
| `shopify-pixel.js` | Template for the checkout pixel (paste the built copy in `build/`) |
| `test/` | `npm test` and the invented-data generator |
| `test-site/` | The pretend store for local runs |
| `THIRD-PARTY-NOTICES.md` | Licence for the bundled rrweb recorder and player |
| `.env.example` | The names of every secret, as a checklist (never put values in a tracked file) |
| `report.sh` | Pull the AI report from the command line |

## Tests

`npm test` builds with the example brand, then:

1. **Query checks** (`test/queries.test.mjs`) on a throwaway database: every viewer request and MCP tool answers; no query reads a whole table inside a loop; four times the data costs about four times as much. When you add a table, an index or an endpoint, add it to `TABLES`, `BROAD` or `REQUESTS` there.
2. **Brand checks** (`test/brand.test.mjs`): the brand file reader and checker, the built tag and pixel, days in the brand's time zone (daylight saving included), private paths and allowed sites, sizes, the store filter, `/brand.js` behind the sign-in, and an optional word scan: put words that must never be committed (a client's name, say) in a git-ignored `.private-words` file, one regular expression per line, and the test fails if a tracked file contains one.

`npm run deploy` runs the brand check and the tests first, so a failing check cannot be deployed.
