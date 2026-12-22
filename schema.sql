-- Lens. One row per page view; one row per tap. Recording events live in R2.
CREATE TABLE IF NOT EXISTS pv (
  id TEXT PRIMARY KEY,
  sid TEXT NOT NULL,
  vid TEXT NOT NULL,
  n INTEGER DEFAULT 1,          -- page number within the session
  ts INTEGER NOT NULL,          -- server time the page view started (ms)
  t0 INTEGER NOT NULL,          -- the visitor's own clock at page start (ms); recording events use this clock
  day TEXT NOT NULL,            -- calendar day in the brand time zone, YYYY-MM-DD
  host TEXT, path TEXT, ref TEXT,
  src TEXT, med TEXT, camp TEXT, content TEXT, term TEXT,
  dev TEXT, w INTEGER, h INTEGER, browser TEXT, os TEXT, country TEXT, ver TEXT,
  dur INTEGER DEFAULT 0,        -- ms on page
  active INTEGER DEFAULT 0,     -- seconds actually doing something
  max_y INTEGER DEFAULT 0,      -- deepest pixel seen
  doc_h INTEGER DEFAULT 0,      -- page height
  clicks INTEGER DEFAULT 0, rage INTEGER DEFAULT 0, dead INTEGER DEFAULT 0,
  errs INTEGER DEFAULT 0, err TEXT,
  atc INTEGER DEFAULT 0,        -- added to cart on this page
  chunks INTEGER DEFAULT 0, bytes INTEGER DEFAULT 0,
  -- attention: active seconds with the middle of the screen in each tenth of the page (d0 = top tenth)
  d0 INTEGER DEFAULT 0, d1 INTEGER DEFAULT 0, d2 INTEGER DEFAULT 0, d3 INTEGER DEFAULT 0, d4 INTEGER DEFAULT 0,
  d5 INTEGER DEFAULT 0, d6 INTEGER DEFAULT 0, d7 INTEGER DEFAULT 0, d8 INTEGER DEFAULT 0, d9 INTEGER DEFAULT 0,
  -- identity links, ids only (never a name or an email)
  cid TEXT DEFAULT '',          -- Shopify customer id when the visitor was logged in
  kl INTEGER DEFAULT 0,         -- unused (the Klaviyo link lives in the ident table)
  -- customer type, set by the 10-minute sync from Shopify order history:
  --   'returning' = had an order before this visit; 'new' = first ever order came from this visit;
  --   'lead' = a known person with no order yet; '' = nobody we can recognise
  ctype TEXT DEFAULT '',
  snap INTEGER DEFAULT 0,       -- 1 = the page snapshot arrived, so the recording can be played
  ir INTEGER DEFAULT 0,         -- 1 = arrived from another page of our own site (on page 1 of a visit, that visit was split)
  att INTEGER DEFAULT 0,        -- 1 = an Add to cart button was tapped on this page view
  -- speed, ms from the start of the page load (0 = not reported by this browser)
  ttfb INTEGER DEFAULT 0, fcp INTEGER DEFAULT 0, lcp INTEGER DEFAULT 0, dcl INTEGER DEFAULT 0, loadt INTEGER DEFAULT 0, fid INTEGER DEFAULT 0,
  cot INTEGER DEFAULT 0,        -- 1 = a Checkout button was tapped on this page view
  cust TEXT DEFAULT '',         -- Shopify customer id behind ctype, whichever link it came from
  -- signals for predicting a purchase (tag envelope v2)
  tv INTEGER DEFAULT 1,         -- tag version that sent the view: 2 and up carry the columns below
  zph INTEGER DEFAULT 0, zbb INTEGER DEFAULT 0, zdt INTEGER DEFAULT 0, zhd INTEGER DEFAULT 0, -- active seconds on the photos / buy box / detail panels / title and description
  bk INTEGER DEFAULT 0,         -- times they scrolled past the buy box and came back up to it
  vsec INTEGER DEFAULT 0,       -- seconds of video watched
  rv INTEGER DEFAULT 0,         -- review swipes and taps
  tb INTEGER DEFAULT 0, away INTEGER DEFAULT 0, -- times they left the tab and came back, and seconds away
  cart0 INTEGER                 -- items already in the cart when the page opened (NULL = not known)
);
CREATE INDEX IF NOT EXISTS pv_day ON pv(day, host, path, dev);
CREATE INDEX IF NOT EXISTS pv_sid ON pv(sid);

CREATE TABLE IF NOT EXISTS click (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pv TEXT NOT NULL,
  day TEXT NOT NULL, host TEXT, path TEXT, dev TEXT,
  t INTEGER,                    -- ms after page start
  sel TEXT, tag TEXT, txt TEXT, -- the element tapped
  rx REAL, ry REAL,             -- where inside that element (0 to 1)
  px INTEGER, py INTEGER, dw INTEGER, dh INTEGER, -- fallback: position on the page
  ia INTEGER DEFAULT 0,         -- 1 = the element is meant to be tapped
  dead INTEGER DEFAULT 0, rage INTEGER DEFAULT 0,
  -- what kind of control: atc Add to cart, co Checkout, size, sub (subscribe / one-off), qty, rm (remove from cart), faq, gal (gallery)
  kind TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS click_page ON click(day, host, path, dev);
-- One row per tap: the same tap arriving twice (a retried upload or write) is ignored. Also serves lookups by page view.
CREATE UNIQUE INDEX IF NOT EXISTS click_once ON click(pv, t, px, py);

-- The newest known section layout of each page, per device: JSON [[name, top, bottom, element id], ...].
CREATE TABLE IF NOT EXISTS layout (
  host TEXT NOT NULL, path TEXT NOT NULL, dev TEXT NOT NULL,
  w INTEGER, doc_h INTEGER, secs TEXT, ts INTEGER,
  PRIMARY KEY (host, path, dev)
);

-- Small switches the Worker sets for itself (the daily abuse ceiling).
CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT, ts INTEGER);

-- Links from a session to things that identify the person, ids only: orders (from the cart attribute
-- _lens, synced from Shopify) and the Klaviyo profile once it has been looked up.
CREATE TABLE IF NOT EXISTS ident (
  sid TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL,   -- kind: 'order' | 'klaviyo'
  label TEXT, amount REAL, currency TEXT, ts INTEGER,
  cust TEXT DEFAULT '',                                        -- for orders: the Shopify customer id
  sub INTEGER,                                                 -- for orders: 1 = has a subscription line (new membership), 0 = one-off, NULL = not checked yet
  PRIMARY KEY (sid, kind, ref)
);
CREATE INDEX IF NOT EXISTS ident_kind ON ident(kind, ts);
CREATE INDEX IF NOT EXISTS pv_cid ON pv(cid);

-- A browser we have once tied to a Shopify customer stays recognised on later visits.
CREATE TABLE IF NOT EXISTS known (vid TEXT PRIMARY KEY, cust TEXT NOT NULL, ts INTEGER);
-- Klaviyo profile id -> Shopify customer id ('' = that person has no Shopify customer record). Ids only.
CREATE TABLE IF NOT EXISTS kmap (profile TEXT PRIMARY KEY, cust TEXT NOT NULL, ts INTEGER);
CREATE INDEX IF NOT EXISTS pv_ctype ON pv(day, ctype);
CREATE INDEX IF NOT EXISTS pv_vid ON pv(vid, ts);
CREATE INDEX IF NOT EXISTS pv_cust ON pv(cust) WHERE cust != '';

-- Checkout steps, reported by the Shopify customer-events pixel (shopify-pixel.js). One row per visit and step.
CREATE TABLE IF NOT EXISTS co (
  sid TEXT NOT NULL, step TEXT NOT NULL,      -- started | contact | address | shipping | payment | completed
  ts INTEGER, token TEXT,
  PRIMARY KEY (sid, step)
);
CREATE INDEX IF NOT EXISTS co_ts ON co(ts);
-- Meta ads: names, and spend (rebuilt hourly from Meta's hourly figures).
CREATE TABLE IF NOT EXISTS ad (ad_id TEXT PRIMARY KEY, name TEXT, adset TEXT, campaign TEXT, ts INTEGER);
-- Spend per ad per hour (hour = start of the hour, UTC ms), so spend can be matched to the hours Lens was recording.
CREATE TABLE IF NOT EXISTS adspend_h (ad_id TEXT NOT NULL, hour INTEGER NOT NULL, spend REAL, PRIMARY KEY (ad_id, hour));
CREATE INDEX IF NOT EXISTS adspend_h_hour ON adspend_h(hour);
CREATE INDEX IF NOT EXISTS click_kind ON click(kind, day);
