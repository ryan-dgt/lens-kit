// Keeps a visit when the database has a bad moment, and tells Slack when something is wrong.
//
//   writeRows      try the write, try once more, then park it in R2 (fail/...) instead of dropping it
//   replayParked   the 10-minute cron writes parked rows into the database and removes them
//   apiTrouble     Slack hears when an analytics request fails (at most hourly) or gets heavy (at most daily)
//   watch          the 10-minute cron posts to Slack: database not answering, writes stuck or lost,
//                  a burst of delayed writes, the daily ceiling tripping, and "back to normal"
//
// Rows travel as [sql, binds] pairs so a failed write can be stored as plain JSON and replayed later.
import { BRAND, TZ, localDay, localTime, zoneName } from './brand.js';

const PARK = 'fail/'; // R2 prefix: writes waiting for the cron
const STATE = 'alert/state.json'; // R2: what Slack has already been told (kept out of D1 so it works while D1 is down)
const HOUR = 3600e3;
const GIVE_UP_MS = 24 * HOUR; // a parked write that still fails after a day is dropped, and Slack is told
const REPLAY_MAX = 100; // parked writes per cron run
const BURST = 25; // this many delayed writes in one run is worth a note even though nothing was lost

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const whenText = (ms) => localTime(ms) + ' ' + zoneName(ms);
const NAME = BRAND.name + ' Lens';

const stmts = (env, rows) => rows.map(([q, b]) => env.DB.prepare(q).bind(...b));
async function run(env, rows) {
  // FAIL_WRITES exists only in a local .dev.vars, to test this file. It can never be set on the live Worker.
  if (env.LOCAL_DEV && env.FAIL_WRITES) throw new Error('forced failure (local test)');
  await env.DB.batch(stmts(env, rows));
}

// Returns 'ok', 'parked' (will be replayed) or 'lost' (database and file store both refused).
export async function writeRows(env, rows, label) {
  let err;
  for (const pause of [0, 400]) {
    if (pause) await wait(pause);
    try {
      await run(env, rows);
      return 'ok';
    } catch (e) {
      err = e;
    }
  }
  try {
    const key = `${PARK}${Date.now()}-${String(label).replace(/[^\w-]/g, '').slice(0, 60)}-${Math.random().toString(36).slice(2, 8)}.json`;
    await env.REC.put(key, JSON.stringify({ rows, err: String(err).slice(0, 300) }));
    console.error('LENS WRITE PARKED', label, String(err));
    return 'parked';
  } catch (e2) {
    console.error('LENS WRITE LOST', label, String(err), String(e2));
    return 'lost';
  }
}

// One retry for a recording upload. Same key both times, so a retry can only overwrite itself.
export async function putTwice(env, key, body) {
  try {
    await env.REC.put(key, body);
  } catch {
    await wait(300);
    await env.REC.put(key, body);
  }
}

export async function replayParked(env) {
  const out = { saved: 0, stuck: 0, dropped: 0, more: false };
  let listed;
  try {
    listed = await env.REC.list({ prefix: PARK, limit: REPLAY_MAX });
  } catch (e) {
    console.error('parked list failed', String(e));
    return out;
  }
  out.more = !!listed.truncated;
  let failsInARow = 0;
  for (const o of listed.objects) {
    if (failsInARow >= 3) {
      out.stuck++; // database still refusing: stop trying this run
      continue;
    }
    try {
      const obj = await env.REC.get(o.key);
      if (!obj) continue;
      const { rows } = await obj.json();
      await run(env, rows);
      await env.REC.delete(o.key);
      out.saved++;
      failsInARow = 0;
    } catch (e) {
      failsInARow++;
      if (Date.now() - new Date(o.uploaded).getTime() > GIVE_UP_MS) {
        await env.REC.delete(o.key).catch(() => {});
        out.dropped++;
        console.error('LENS PARKED WRITE DROPPED', o.key, String(e));
      } else {
        out.stuck++;
      }
    }
  }
  return out;
}

export async function slack(env, text) {
  if (!env.SLACK_WEBHOOK_URL) {
    console.error('LENS ALERT (no Slack webhook set):', text);
    return false;
  }
  try {
    const r = await fetch(env.SLACK_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
    if (!r.ok) console.error('slack refused', r.status);
    return r.ok;
  } catch (e) {
    console.error('slack failed', String(e));
    return false;
  }
}

// facts: { dbDown: bool, ceiling: 'ok'|'novideo'|'stop'|'', replay: {saved, stuck, dropped, more} }
// Returns the messages it sent (the test endpoint and the local tests read them).
export async function watch(env, facts) {
  const now = Date.now(), day = localDay(now), sent = [];
  let s = {};
  try {
    const o = await env.REC.get(STATE);
    if (o) s = await o.json();
  } catch {}
  const before = JSON.stringify(s);
  const say = async (text) => {
    sent.push(text);
    await slack(env, text);
  };
  const r = facts.replay || { saved: 0, stuck: 0, dropped: 0 };
  const trouble = facts.dbDown || r.stuck > 0;

  if (trouble) {
    // Once an hour while it lasts.
    if (!s.troubleAt || now - s.troubleAt >= HOUR) {
      const parts = [];
      if (facts.dbDown) parts.push('the database is not answering');
      if (r.stuck) parts.push(`${r.stuck}${r.more ? '+' : ''} visit updates are waiting to be saved`);
      await say(
        `:warning: *${NAME}:* ${parts.join(' and ')} (${whenText(now)}). Nothing is lost yet: updates are parked and retried every 10 minutes for 24 hours. If this repeats, check the Lens D1 database in Cloudflare.`
      );
      s.troubleAt = now;
    }
    if (!s.troubleSince) s.troubleSince = now;
  } else if (s.troubleSince) {
    await say(`:white_check_mark: *${NAME}:* back to normal (${whenText(now)}). The trouble started about ${whenText(s.troubleSince)}.${r.saved ? ` ${r.saved} parked updates are now saved.` : ''}`);
    delete s.troubleSince;
    delete s.troubleAt;
  } else if (r.saved >= BURST && (!s.burstAt || now - s.burstAt >= HOUR)) {
    await say(`:information_source: *${NAME}:* the database had a short hiccup. ${r.saved} visit updates were delayed and are now saved. Nothing was lost.`);
    s.burstAt = now;
  }

  if (r.dropped) {
    await say(`:x: *${NAME}:* ${r.dropped} visit updates could not be saved after 24 hours of trying and were dropped. Those visits will be missing some taps or scroll figures.`);
  }

  // The daily ceiling: tell Slack once per level per day.
  if (facts.ceiling === 'novideo' || facts.ceiling === 'stop') {
    const mark = day + '|' + facts.ceiling;
    if (s.ceiling !== mark) {
      await say(
        facts.ceiling === 'stop'
          ? `:rotating_light: *${NAME}:* today's page view ceiling (${env.MAX_DAILY_VIEWS || 120000}) is hit, so Lens has stopped recording until midnight (${TZ}). That is far above normal traffic: check for a bot flood or a runaway page.`
          : `:warning: *${NAME}:* today's video ceiling (${env.MAX_DAILY_MB || 12000} MB) is hit. Taps and scroll still count, but no more video is kept until midnight (${TZ}).`
      );
      s.ceiling = mark;
    }
  }

  if (JSON.stringify(s) !== before) {
    await env.REC.put(STATE, JSON.stringify(s)).catch((e) => console.error('alert state save failed', String(e)));
  }
  return sent;
}

// The viewer's own requests. `kind`: 'fail' = a request for analytics failed; 'heavy' = it
// worked but is close to what the database allows. Kept in its own file so it never clashes with watch().
const API_STATE = 'alert/api.json';
export async function apiTrouble(env, kind, what, detail) {
  try {
    const now = Date.now();
    let s = {};
    const o = await env.REC.get(API_STATE);
    if (o) s = await o.json();
    if (kind === 'fail') {
      if (s.failAt && now - s.failAt < HOUR) return false;
      s.failAt = now;
    } else {
      if (s.heavyDay === localDay(now)) return false;
      s.heavyDay = localDay(now);
    }
    await env.REC.put(API_STATE, JSON.stringify(s));
    const where = String(what).slice(0, 160), why = String(detail).replace(/\s+/g, ' ').slice(0, 220);
    return slack(
      env,
      kind === 'fail'
        ? `:x: *${NAME}:* the viewer asked for numbers and got an error (${whenText(now)}). Request: \`${where}\`. Error: ${why}. Visits are still being recorded. I will say so again in an hour if it is still failing.`
        : `:warning: *${NAME}:* an analytics request is getting heavy (${whenText(now)}). Request: \`${where}\`: ${why}. It still loaded. The database starts refusing at about 5 seconds in any 10, so the queries behind it need trimming before the data grows much more.`
    );
  } catch (e) {
    console.error('api alert failed', String(e));
    return false;
  }
}
