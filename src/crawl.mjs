#!/usr/bin/env node
/**
 * Sambaj news index crawler.
 *
 *   node src/crawl.mjs --out=<data dir> [--budget=600000] [--window=120] [--max-bytes=800000000]
 *
 * 1. loads the store in <data dir> (meta.json, docs/, seg/) and feed health
 * 2. fetches curated RSS/Atom/sitemap feeds, Google News topic/search feeds,
 *    GDELT 2.0 GKG 15-minute files and the Wikipedia Current Events portal
 * 3. de-duplicates (canonical URL, same-outlet headline) against the last 10 days
 * 4. fills missing leads from the article page's description (robots.txt-allowed pages only, capped)
 * 5. appends docs, rebuilds the hot segment, seals/merges segments, expires old data
 * 6. writes meta.json, outlets.json, health.json
 * Never deletes the index on a bad run: if too few sources answered it exits 2 without writing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, readJson, readGz } from './store.mjs';
import { fetchFeeds, fetchGdelt, fetchGdeltBackfill, fetchCurrentEvents, gnewsOutlets, hostOf, sameSite } from './sources.mjs';
import { get, pool, allowed } from './net.mjs';
import { metaDescription, cleanLead } from './parse.mjs';
import { FORMAT_VERSION, NORM_VERSION, BUCKET, canonicalUrl, titleKey, dayOf, dayToIso, unpackInfo, detectLang, LANGS, KINDS } from './fmt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const m = /^--([^=]+)(?:=(.*))?$/.exec(a); return m ? [m[1], m[2] ?? true] : [a, true]; }));
const OUT = path.resolve(args.out || 'data');
const BUDGET = Number(args.budget) || 600000;
const WINDOW_DAYS = Number(args.window) || 120;
const MAX_BYTES = Number(args['max-bytes']) || 800e6;
const LEAD_FETCHES = Number(args['lead-fetches'] ?? 400);
const DEDUPE_DAYS = 10;
const t0 = Date.now();
const deadline = t0 + BUDGET;
const log = (...a) => console.error(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

export async function crawl() {
  const store = new Store(OUT);
  const health = readJson(path.join(OUT, 'health.json'), { feeds: {}, gdelt: {}, wiki: {}, runs: [], runNo: 0 });
  health.runNo = (health.runNo || 0) + 1;
  const outlets = readJson(path.join(ROOT, 'sources/feeds.json'), []);
  const gn = gnewsOutlets();
  const now = Date.now();
  const today = dayOf(new Date(now).toISOString());
  let cutoffDay = today - WINDOW_DAYS;
  if (store.meta.cutoffDay > cutoffDay) cutoffDay = store.meta.cutoffDay; // a size-driven cutoff only moves forward

  // ---- dedupe state: docs of the last DEDUPE_DAYS (+ all hot docs)
  const seenUrl = new Set();
  const seenTitle = new Set();
  const recentDay = today - DEDUPE_DAYS;
  const bucketsToLoad = new Set();
  for (const s of store.meta.segments) {
    if (s.level < 0 || s.maxDay === null || s.maxDay < recentDay) continue;
    const info = store.segInfo(s);
    for (let i = 0; i < info.length; i++) if (info[i] && unpackInfo(info[i]).day >= recentDay) bucketsToLoad.add(Math.floor((s.lo + i) / BUCKET));
  }
  for (let b = Math.floor(store.meta.sealedHi / BUCKET); b * BUCKET < store.meta.nextId; b++) bucketsToLoad.add(b);
  let loaded = 0;
  for (const b of bucketsToLoad) {
    for (const d of store.bucket(b)) {
      if (dayOf(d[4]) < recentDay && d[0] < store.meta.sealedHi) continue;
      seenUrl.add(canonicalUrl(d[1]));
      seenTitle.add(`${d[5]}|${titleKey(d[2])}`);
      loaded++;
    }
    if (b < Math.floor(store.meta.sealedHi / BUCKET)) store.buckets.delete(b); // free memory: sealed buckets are not rewritten
  }
  log(`store: ${store.meta.nextId} ids, ${store.meta.segments.length} segments; dedupe set ${loaded} docs`);

  // ---- fetch all sources in parallel
  const credibleHosts = new Set(outlets.map((o) => o.host).filter(Boolean));
  const [feedItems, gnItems, gd, wiki] = await Promise.all([
    fetchFeeds(outlets, { health: health.feeds, deadline: deadline - 60000, runNo: health.runNo, log }),
    fetchFeeds(gn, { health: health.feeds, deadline: deadline - 60000, runNo: health.runNo, concurrency: 1, log }),
    fetchGdelt({ state: health.gdelt, credibleHosts, deadline: deadline - 60000, log }).catch((e) => ({ items: [], stats: { errors: [e.message] } })),
    fetchCurrentEvents({ state: health.wiki, deadline: deadline - 60000, log }).catch(() => [])
  ]);
  // history backfill with the time left (GDELT, hourly sample, back to the window start)
  const bf = !health.gdeltBackfillDone && Date.now() < deadline - 150000
    ? await fetchGdeltBackfill({ state: health.gdelt, credibleHosts, deadline: deadline - 120000, files: Number(args['backfill-files'] ?? 32), days: WINDOW_DAYS, log }).catch((e) => ({ items: [], stats: { errors: [e.message] } }))
    : { items: [], stats: {} };
  if (bf.stats.done) health.gdeltBackfillDone = true;

  // ---- one-off import of the v1 index (docs/b*.json + meta.json of the first crawler)
  const imported = [];
  if (args.import) {
    const om = readJson(path.join(args.import, 'meta.json'), {});
    for (const f of fs.existsSync(path.join(args.import, 'docs')) ? fs.readdirSync(path.join(args.import, 'docs')) : []) {
      for (const d of readJson(path.join(args.import, 'docs', f), [])) {
        const o = om.outlets?.[d[5]] || {};
        imported.push({ title: d[2], url: d[1], lead: d[3], publishedAt: d[4], outlet: d[5], lang: d[6], kind: o.kind || 'outlet', host: o.host, firstFeed: true });
      }
    }
    log(`import: ${imported.length} v1 docs`);
  }

  // ---- select new items (publisher links before aggregator copies)
  const all = [...imported, ...feedItems, ...wiki, ...gd.items, ...gnItems, ...bf.items];
  const added = [];
  const perOutlet = new Map();
  for (const it of all) {
    if (!it.title || !it.url) continue;
    const ts = it.publishedAt ? Date.parse(it.publishedAt) : now;
    if (!Number.isFinite(ts) || ts > now + 36 * 3600000) continue;
    const day = dayOf(new Date(ts).toISOString());
    if (day < cutoffDay) continue;
    // items older than the dedupe horizon were seen before — except from a feed seen for the first time
    if (day < recentDay && !it.firstFeed && !it.backfill && !(it.outlet === 'wikipedia-current-events' && !health.wiki.backfilledAt)) continue;
    const cu = canonicalUrl(it.url);
    const tk = `${it.outlet}|${titleKey(it.title)}`;
    if (titleKey(it.title).length < 8 || seenUrl.has(cu) || seenTitle.has(tk)) continue;
    seenUrl.add(cu);
    seenTitle.add(tk);
    let url = it.url;
    try { url = decodeURI(it.url) === it.url ? it.url : decodeURI(it.url); } catch { /* keep */ }
    const lead = cleanLead(it.lead, it.title);
    const doc = { url, title: it.title.replace(/\s+/g, ' ').trim().slice(0, 300), lead, publishedAt: new Date(ts).toISOString(), outlet: it.outlet, lang: detectLang(`${it.title} ${lead}`, it.lang), kind: it.kind || 'web', host: it.host, gnews: it.gnews, gdelt: it.gdelt };
    added.push(doc);
    perOutlet.set(it.outlet, (perOutlet.get(it.outlet) || 0) + 1);
  }
  if (health.wiki.backfilled && !health.wiki.backfilledAt) health.wiki.backfilledAt = new Date().toISOString();
  log(`new docs: ${added.length} (feeds ${feedItems.length}, gnews ${gnItems.length}, gdelt ${gd.items.length}, wiki ${wiki.length} fetched)`);

  // ---- safety: refuse to publish if the crawl clearly failed
  const feedStates = Object.values(health.feeds).filter((h) => h.run === health.runNo && h.outlet && !String(h.outlet).startsWith('gnews-'));
  const okFeeds = feedStates.filter((h) => h.ok).length;
  if (feedStates.length >= 10 && okFeeds < feedStates.length * 0.3) {
    log(`only ${okFeeds}/${feedStates.length} feeds answered — not publishing`);
    return { failed: true };
  }

  // ---- leads for publisher links without one (robots-allowed pages only)
  const needLead = added.filter((a) => !a.lead && !a.gnews && a.outlet !== 'wikipedia-current-events')
    .sort((a, b) => (KINDS.indexOf(b.kind) - KINDS.indexOf(a.kind)) || ((b.lang === 'fa') - (a.lang === 'fa')))
    .slice(0, LEAD_FETCHES);
  let leadsFetched = 0;
  await pool(needLead, 16, async (a) => {
    if (Date.now() > deadline - 45000) return;
    try {
      if (!(await allowed(a.url, deadline - 40000))) return;
      const r = await get(a.url, { timeout: 8000, maxBytes: 400000, retries: 0, deadline: deadline - 40000, accept: 'text/html' });
      const d = cleanLead(metaDescription(r.text), a.title);
      if (d) { a.lead = d; leadsFetched++; }
    } catch (e) { if (args.debug) log("lead", a.url, e.message); }
  });
  log(`leads fetched: ${leadsFetched}/${needLead.length}`);

  // ---- outlets registry (curated + domain outlets keep their display data)
  const registry = readJson(path.join(OUT, 'outlets.json'), {});
  for (const o of outlets) registry[o.id] = [o.name, o.nameFa, o.host, o.lang, o.kind];
  registry['wikipedia-current-events'] = ['Wikipedia Current Events', 'ویکی‌پدیا: رویدادهای جاری', 'en.wikipedia.org', 'en', 'reference'];

  // ---- append + segments
  added.sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt));
  store.append(added);
  const docsWritten = store.flushDocs();
  const hot = store.rebuildHot(cutoffDay);
  const merged = store.compact(cutoffDay, log);
  let bytes = store.bytes();
  // size cap: move the cutoff forward a day at a time (oldest data first)
  let guard = 0;
  while (bytes > MAX_BYTES && guard++ < 60) {
    const oldest = Math.min(...store.meta.segments.filter((s) => s.minDay !== null).map((s) => s.minDay));
    cutoffDay = Math.max(cutoffDay + 1, oldest + 1);
    store.expire(cutoffDay);
    bytes = store.bytes();
  }
  const expired = store.expire(cutoffDay);
  bytes = store.bytes();

  // ---- stats
  let N = 0;
  let sumDl = 0;
  const byLang = {};
  const byKind = {};
  let oldestDay = null;
  for (const s of store.meta.segments) {
    N += s.n;
    sumDl += s.sumDl || 0;
    if (s.minDay !== null && (oldestDay === null || s.minDay < oldestDay)) oldestDay = s.minDay;
  }
  for (const s of store.meta.segments) {
    for (const v of store.segInfo(s)) {
      if (!v) continue;
      const u = unpackInfo(v);
      if (u.day < cutoffDay) continue;
      byLang[u.lang] = (byLang[u.lang] || 0) + 1;
      byKind[u.kind] = (byKind[u.kind] || 0) + 1;
    }
  }
  const feedsAll = Object.entries(health.feeds).filter(([, h]) => h.outlet);
  const alive24h = feedsAll.filter(([, h]) => h.lastOk && Date.now() - Date.parse(h.lastOk) < 86400000);
  const langOf = new Map([...outlets, ...gn].map((o) => [o.id, o.lang]));
  const feedsByLang = {};
  for (const [, h] of alive24h) { const l = langOf.get(h.outlet) || 'other'; feedsByLang[l] = (feedsByLang[l] || 0) + 1; }
  const run = {
    at: new Date().toISOString(), ms: Date.now() - t0, added: added.length, leadsFetched, docsWritten, merged, expired,
    feedsOk: feedsAll.filter(([, h]) => h.ok).length, feeds: feedsAll.length,
    gdelt: { files: gd.stats?.files || 0, kept: gd.stats?.kept || 0, errors: (gd.stats?.errors || []).slice(0, 5), backfillFiles: bf.stats?.files || 0, backfillKept: bf.stats?.kept || 0, backfillCursor: bf.stats?.cursor || health.gdelt.backfill || null, backfillDone: Boolean(health.gdeltBackfillDone) },
    wiki: wiki.length, gnews: gnItems.length
  };
  health.runs = [run, ...(health.runs || [])].slice(0, 48);

  store.meta = {
    ...store.meta,
    v: FORMAT_VERSION,
    norm: NORM_VERSION,
    updatedAt: new Date().toISOString(),
    windowDays: WINDOW_DAYS,
    cutoffDay,
    cutoff: dayToIso(cutoffDay),
    oldest: oldestDay !== null ? dayToIso(oldestDay) : null,
    N,
    avgdl: N ? Math.round((sumDl / N) * 100) / 100 : 0,
    bucket: BUCKET,
    bytes,
    byLang,
    byKind,
    langs: LANGS,
    kinds: KINDS,
    sources: { outlets: outlets.length, feedUrls: outlets.reduce((s, o) => s + o.urls.length, 0), gnewsFeeds: gn.length, feedsAlive24h: alive24h.length, feedsByLang, gdelt: true, wikipediaCurrentEvents: true },
    run
  };
  store.meta.segments.sort((a, b) => a.lo - b.lo);
  fs.writeFileSync(path.join(OUT, 'meta.json'), `${JSON.stringify(store.meta, null, 1)}\n`);
  fs.writeFileSync(path.join(OUT, 'outlets.json'), `${JSON.stringify(registry)}\n`);
  fs.writeFileSync(path.join(OUT, 'health.json'), `${JSON.stringify(health, null, 1)}\n`);
  return { meta: store.meta, run, hot };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = await crawl();
  if (r.failed) process.exit(2);
  const { meta, run } = r;
  console.log(JSON.stringify({ updatedAt: meta.updatedAt, N: meta.N, segments: meta.segments.length, oldest: meta.oldest, bytes: meta.bytes, ...run, byLang: meta.byLang, feedsByLang: meta.sources.feedsByLang }));
  // eslint-disable-next-line no-unused-vars
  void readGz; void hostOf; void sameSite;
}
