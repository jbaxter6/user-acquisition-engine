import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import { runAndSave } from '../../lib/gracefulExit.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const KEYWORDS_FILE = path.join(DIR, 'keywords.txt');
const STATE_FILE = path.join(DIR, '.state.json');

// The search bar returns at most 50 users per query and ignores queries
// shorter than 3 characters. A query that comes back full is "saturated", so
// we split it into query+a, query+b, ... to reach the users it cut off.
const RESULT_CAP = 50;
const MIN_QUERY_LEN = 3;
const CHILD_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789_.'.split('');

const MAX_PROFILES = Number(process.env.STRAT2_MAX_PROFILES || 200);
const MAX_QUERIES = Number(process.env.STRAT2_MAX_QUERIES || 300);
const MAX_QUERY_LEN = Number(process.env.STRAT2_MAX_QUERY_LEN || 6);
const RERUN = process.env.STRAT2_RERUN === '1';
const TRIGRAMS = process.env.STRAT2_TRIGRAMS === '1';
// Variations of one keyword in a row that find no new users before giving up on it.
const GIVE_UP_AFTER = Number(process.env.STRAT2_GIVE_UP_AFTER || 10);
// Variations (beat -> beata, beatb, ...) are off by default: the search is
// fuzzy, so they mostly return the same people. More keywords work better.
const SPLIT = process.env.STRAT2_SPLIT === '1';
// Runs a profile may fail to load on before it's skipped for good.
const MAX_PROFILE_ATTEMPTS = 3;
// Searches failing in a row before the run stops (site down or blocking).
const MAX_SEARCH_FAILURES = 5;

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => sleep(min + Math.random() * (max - min));

function assertTargetUrl() {
  const value = (process.env.OPP1_URL || '').trim();
  if (!value) throw new Error('Missing OPP1_URL env var.');
  return value;
}

// Local memory, so reruns skip queries and profiles already done and never
// lose profiles that were read but not exported (e.g. after a crash).
//   queries: { "<query>": <number of results it returned> }
//   users:   { "<username>": { record, exported } }
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { queries: {}, users: {} };
  }
}
const saveState = (state) => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));

function loadKeywords() {
  const seeds = fs
    .readFileSync(KEYWORDS_FILE, 'utf8')
    .split('\n')
    .map((line) => line.replace(/#.*/, '').trim().toLowerCase())
    .filter((q) => q.length >= MIN_QUERY_LEN);
  if (TRIGRAMS) {
    const az = 'abcdefghijklmnopqrstuvwxyz'.split('');
    for (const a of az) for (const b of az) for (const c of az) seeds.push(a + b + c);
  }
  return [...new Set(seeds)];
}

const children = (q) => (q.length >= MAX_QUERY_LEN ? [] : CHILD_CHARS.map((c) => q + c));

// The results dropdown (the search button's aria-controls target). With an
// empty box it shows a default "top hosts" list, not search results.
const RESULTS = '#navbar-search-results';
const resultsText = (page) =>
  page.evaluate((sel) => document.querySelector(sel)?.innerText ?? '', RESULTS);

async function runQuery(page, query) {
  const input = page.locator('input[placeholder="Search users..."]');
  // The box is always on screen but stays collapsed (and its dropdown is
  // never rendered) until the button is clicked; aria-expanded says which.
  const button = page.locator('button[aria-label="Search users"]').first();
  if ((await button.getAttribute('aria-expanded')) !== 'true') {
    await button.click();
    await sleep(500);
  }
  const items = page.locator(`${RESULTS} button span.truncate`);
  await input.fill('');
  await sleep(500);
  const before = await resultsText(page);
  await input.pressSequentially(query, { delay: 60 });

  // Results take ~1.5s to arrive. Until then the dropdown still shows what
  // it showed before typing (the "top hosts" list), so first wait for it to
  // change, then for it to settle (same text on two checks in a row).
  let last = before;
  let changed = false;
  let stable = 0;
  for (let i = 0; i < 24 && stable < 2; i++) {
    await sleep(500);
    const text = await resultsText(page);
    if (!changed) {
      changed = text !== before;
      continue;
    }
    stable = text === last ? stable + 1 : 0;
    last = text;
  }
  if (!changed) return []; // nothing came back for this query
  return (await items.allInnerTexts()).map((t) => t.trim()).filter(Boolean);
}

async function readProfile(page, origin, username) {
  const profileUrl = `${origin}/${encodeURIComponent(username)}`;
  // Load the profile by URL (same page the click goes to). Clicking inside
  // the app would carry other creators' links over from the previous page.
  // networkidle never settles here: the page keeps connections open.
  // The shell paints the heading and a home link at once, then shows
  // "Loading <name>'s profile" for ~6-10s before the social links render.
  // Wait until a social link shows up or that loading text is gone (a
  // profile with no socials), and don't hang if neither happens.
  await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page
    .waitForFunction(
      () =>
        [...document.querySelectorAll('a[href]')].some((a) => /instagram\.com|tiktok\.com|youtube\.com|twitch\.tv/i.test(a.href)) ||
        !/Loading .*profile/i.test(document.body?.innerText || 'Loading profile'),
      { timeout: 25000, polling: 500 },
    )
    .catch(() => {});
  await sleep(500); // let the rest of the links finish rendering

  const data = await page.evaluate(() => {
    const socials = { instagram: '', tiktok: '', youtube: '', twitch: '' };
    for (const a of document.querySelectorAll('a[href]')) {
      try {
        const url = new URL(a.getAttribute('href') || '', window.location.href);
        const host = url.hostname.toLowerCase();
        if (host.includes('instagram.com')) socials.instagram = url.href;
        if (host.includes('tiktok.com')) socials.tiktok = url.href;
        if (host.includes('youtube.com')) socials.youtube = url.href;
        if (host.includes('twitch.tv')) socials.twitch = url.href;
      } catch {
        // skip malformed link
      }
    }
    const heading = [...document.querySelectorAll('h1')]
      .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .pop();
    return { socials, name: heading || '' };
  });

  if (/creator not found/i.test(data.name)) return null;
  return { username, name: data.name || username, profileUrl, ...data.socials };
}

// Everything read but not yet exported (includes leftovers from a crashed
// run). Marks them exported and persists that, so they're not re-exported.
function takePending(state) {
  const pending = Object.values(state.users).filter((u) => u.record && !u.exported);
  pending.forEach((u) => (u.exported = true));
  saveState(state);
  return pending.map((u) => u.record);
}

export async function runStrategy({ onPartial } = {}) {
  const targetUrl = assertTargetUrl();
  const origin = new URL(targetUrl).origin;
  const state = loadState();
  // If interrupted, export from the in-memory state — includes profiles read
  // since the last saveState.
  onPartial?.(() => takePending(state));

  // Two queues: fresh keywords always run before any variation (split) of a
  // keyword, so new keywords are never stuck behind thousands of splits.
  // Each variation belongs to its root keyword (beat7a -> "beat"). After
  // GIVE_UP_AFTER variations of a root in a row find no new users, that root
  // is marked exhausted (remembered across runs) and its variations dropped.
  const keywords = loadKeywords();
  const seedSet = new Set(keywords);
  const rootOf = (q) => {
    for (let len = q.length; len >= MIN_QUERY_LEN; len--) if (seedSet.has(q.slice(0, len))) return q.slice(0, len);
    return q.slice(0, MIN_QUERY_LEN);
  };
  state.exhaustedRoots ??= {};
  state.rootStreaks ??= {};

  const seedQueue = [];
  let splitQueue = [];
  const queued = new Set();
  const enqueue = (q, list) => {
    if (queued.has(q) || (!RERUN && q in state.queries)) return;
    queued.add(q);
    list.push(q);
  };
  const enqueueSplits = (q) => {
    if (!SPLIT || state.exhaustedRoots[rootOf(q)]) return;
    children(q).forEach((c) => enqueue(c, splitQueue));
  };
  keywords.forEach((q) => enqueue(q, seedQueue));
  for (const [q, n] of Object.entries(state.queries)) {
    if (n >= RESULT_CAP) enqueueSplits(q);
  }
  const queueLength = () => seedQueue.length + splitQueue.length;
  console.log(
    `${seedQueue.length} keywords + ${splitQueue.length} variations queued (up to ${MAX_QUERIES} this run, ${MAX_PROFILES} new profiles).`,
  );

  const browser = await chromium.launch({ headless: true });
  try {
    const searchPage = await browser.newPage({ userAgent: USER_AGENT });
    // networkidle never settles here: the page keeps connections open.
    await searchPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // runQuery opens the search box itself when it's collapsed.
    await searchPage.locator('button[aria-label="Search users"]').first().waitFor({ state: 'visible', timeout: 30000 });
    const profilePage = await browser.newPage({ userAgent: USER_AGENT });

    let profilesRead = 0;
    let queriesRun = 0;
    let searchFailures = 0;

    // Read one profile. A profile that won't load (timeout, network) is kept
    // in state.failed and retried at the start of later runs, up to
    // MAX_PROFILE_ATTEMPTS times; it never stops the run.
    state.failed ??= {};
    const readOne = async (username) => {
      await jitter(600, 1200);
      try {
        const record = await readProfile(profilePage, origin, username);
        const hasSocial = record && (record.instagram || record.tiktok || record.youtube || record.twitch);
        // Remember every profile we looked at, but only export ones with a social.
        state.users[username] = { record: hasSocial ? { ...record, sourcePage: targetUrl } : null, exported: !hasSocial };
        delete state.failed[username];
        profilesRead++;
      } catch (error) {
        const attempts = (state.failed[username] || 0) + 1;
        const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0];
        if (attempts >= MAX_PROFILE_ATTEMPTS) {
          delete state.failed[username];
          state.users[username] = { record: null, exported: true, gaveUp: true };
          console.log(`  ${username}: failed to load ${attempts} times (${reason}), skipping for good`);
        } else {
          state.failed[username] = attempts;
          console.log(`  ${username}: failed to load (${reason}), skipping for now, will retry next run`);
        }
      }
    };

    // Profiles that failed on earlier runs go first.
    const retries = Object.keys(state.failed).filter((u) => !(u in state.users));
    if (retries.length) console.log(`Retrying ${retries.length} profiles that failed to load last time.`);
    for (const username of retries) {
      if (profilesRead >= MAX_PROFILES) break;
      await readOne(username);
      saveState(state);
    }

    while (queueLength() && queriesRun < MAX_QUERIES && profilesRead < MAX_PROFILES) {
      const isVariation = !seedQueue.length;
      const query = isVariation ? splitQueue.shift() : seedQueue.shift();
      const root = rootOf(query);
      if (isVariation && state.exhaustedRoots[root]) continue;
      let usernames;
      try {
        usernames = await runQuery(searchPage, query);
        searchFailures = 0;
      } catch (error) {
        // Not marked done, so the next run tries this search again. Several
        // failures in a row means the site is down or blocking: stop politely.
        const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0];
        console.log(`"${query}": search failed (${reason}), skipping for now`);
        if (++searchFailures >= MAX_SEARCH_FAILURES) {
          console.log(`${searchFailures} searches failed in a row, stopping this run. Try again later.`);
          break;
        }
        await searchPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        await jitter(3000, 6000);
        continue;
      }
      queriesRun++;
      state.queries[query] = usernames.length;

      const fresh = usernames.filter((u) => !(u in state.users) && !(u in state.failed));
      console.log(`"${query}": ${usernames.length} users, ${fresh.length} new`);
      // Full list means there may be more behind it: split the query (if STRAT2_SPLIT=1).
      if (usernames.length >= RESULT_CAP) enqueueSplits(query);

      if (isVariation) {
        state.rootStreaks[root] = fresh.length ? 0 : (state.rootStreaks[root] || 0) + 1;
        if (state.rootStreaks[root] >= GIVE_UP_AFTER) {
          state.exhaustedRoots[root] = new Date().toISOString();
          const before = splitQueue.length;
          splitQueue = splitQueue.filter((q) => rootOf(q) !== root);
          console.log(
            `  "${root}": ${GIVE_UP_AFTER} variations in a row found no one new, moving on (${before - splitQueue.length} variations dropped).`,
          );
        }
      }

      for (const username of fresh) {
        if (profilesRead >= MAX_PROFILES) break;
        await readOne(username);
      }
      saveState(state);
      await jitter(800, 1500);
    }
    console.log(`Done: ${queriesRun} queries, ${profilesRead} profiles read, ${queueLength()} queries left for next run.`);
  } finally {
    await browser.close();
    saveState(state);
  }

  const prospects = takePending(state);
  return { source: targetUrl, count: prospects.length, prospects };
}

// `npm run opp1strat2` runs this file directly: scrape, then save to war/recruits.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runAndSave('OPP1/strat-2', runStrategy).catch(() => process.exit(1));
}
