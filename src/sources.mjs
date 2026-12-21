/**
 * Source adapters. Each returns raw items:
 *   { title, url, lead, publishedAt, outlet, lang, kind, host, feed?, gnews? }
 */
import { get, pool } from './net.mjs';
import { parseFeed, decodeEntities, stripSiteSuffix, unzipFirst } from './parse.mjs';
import { detectLang } from './fmt.mjs';

export const hostOf = (u) => { try { return new URL(u).hostname.replace(/^(www|m|amp)\./, '').toLowerCase(); } catch { return ''; } };
export const sameSite = (host, want) => !!host && !!want && (host === want || host.endsWith(`.${want}`) || want.endsWith(`.${host}`));

// ------------------------------------------------------------------ RSS / Atom / sitemaps
/**
 * Fetch every feed URL of every outlet. `health` (url → state) decides which dead
 * feeds are skipped this run; results are written back into it.
 */
export async function fetchFeeds(outlets, { health, deadline, runNo, concurrency = 32, log = () => {} }) {
  const jobs = outlets.flatMap((o) => o.urls.map((url) => ({ o, url })));
  const items = [];
  const now = Date.now();
  await pool(jobs, concurrency, async ({ o, url }) => {
    const h = health[url] || (health[url] = { fails: 0, firstSeen: new Date(now).toISOString() });
    h.outlet = o.id;
    // dead feed (≥ 12 consecutive failures): retried only every 24th run (~6 h)
    if (h.fails >= 12 && (runNo + (url.length % 24)) % 24 !== 0) { h.skipped = true; return; }
    delete h.skipped;
    if (Date.now() > deadline - 5000) { h.lastError = 'skipped: time budget'; return; }
    h.run = runNo;
    const t0 = Date.now();
    try {
      const r = await get(url, { timeout: 15000, deadline: deadline - 3000 });
      const list = parseFeed(r.text);
      if (!list.length) throw new Error('no items');
      const gnews = url.includes('news.google.com');
      let kept = 0;
      for (const it of list) {
        let { title, lead } = it;
        if (gnews) {
          const src = hostOf(it.sourceUrl);
          if (o.host && !o.anySource && !sameSite(src, o.host)) continue; // site: search → only the outlet's own stories
          title = stripSiteSuffix(title);
          lead = '';
          items.push({ title, url: it.url, lead, publishedAt: it.publishedAt, outlet: o.anySource ? (src ? `d:${src}` : o.id) : o.id, lang: o.lang, kind: o.anySource ? 'aggregator' : o.kind, host: o.anySource ? src : o.host, feed: url, gnews: true, firstFeed: !h.lastOk, sourceName: it.sourceName });
        } else {
          items.push({ title, url: it.url, lead, publishedAt: it.publishedAt, outlet: o.id, lang: o.lang, kind: o.kind, host: o.host, feed: url, firstFeed: !h.lastOk });
        }
        kept++;
      }
      Object.assign(h, { ok: true, fails: 0, lastOk: new Date().toISOString(), items: list.length, kept, ms: Date.now() - t0 });
      delete h.lastError;
    } catch (e) {
      h.ok = false;
      h.fails = (h.fails || 0) + 1;
      h.lastError = String(e?.cause?.code || e?.message || e).slice(0, 80);
      h.ms = Date.now() - t0;
    }
  });
  log(`feeds: ${jobs.length} urls, ${items.length} items`);
  return items;
}

// ------------------------------------------------------------------ Google News topics / searches
const GN = (path, hl, gl, ceid) => `https://news.google.com/rss${path}${path.includes('?') ? '&' : '?'}hl=${hl}&gl=${gl}&ceid=${ceid}`;
const FA = ['fa', 'IR', 'IR:fa'];
const EN = ['en-US', 'US', 'US:en'];
const q = (s) => `/search?q=${encodeURIComponent(s)}`;
/** Google News topic and search feeds (any publisher; outlet = the story's publisher domain). */
export function gnewsOutlets() {
  const fa = ['', q('ایران when:1d'), q('تهران when:1d'), q('افغانستان when:1d'), q('اقتصاد ایران when:1d'), q('دلار when:1d'), q('مجلس when:1d'), q('دولت when:1d'), q('سپاه when:1d'), q('اعتراض when:1d'), q('زلزله when:2d'), q('راستی‌آزمایی when:7d'), q('شایعه when:3d'), q('تکذیب when:2d')];
  const en = ['', '/headlines/section/topic/WORLD', '/headlines/section/topic/NATION', '/headlines/section/topic/BUSINESS', '/headlines/section/topic/SCIENCE', '/headlines/section/topic/HEALTH', '/headlines/section/topic/TECHNOLOGY',
    q('Iran when:1d'), q('Tehran when:1d'), q('Afghanistan when:1d'), q('Middle East when:1d'), q('fact check when:2d'), q('false claim when:2d'), q('debunked when:3d')];
  return [
    ...fa.map((p, i) => ({ id: `gnews-fa-${i}`, name: 'Google News (fa)', nameFa: 'گوگل نیوز', host: '', lang: 'fa', kind: 'aggregator', anySource: true, urls: [GN(p, ...FA)] })),
    ...en.map((p, i) => ({ id: `gnews-en-${i}`, name: 'Google News (en)', nameFa: 'گوگل نیوز', host: '', lang: 'en', kind: 'aggregator', anySource: true, urls: [GN(p, ...EN)] }))
  ];
}

// ------------------------------------------------------------------ GDELT 2.0 GKG (15-minute files)
const GDELT_BASE = 'https://storage.googleapis.com/data.gdeltproject.org/gdeltv2/';
const GD_LANG = { fas: 'fa', prs: 'fa', pes: 'fa', ara: 'ar', fra: 'fr', deu: 'de', spa: 'es', rus: 'ru', tur: 'tr', tgk: 'tg', pus: 'ps', urd: 'ur', kur: 'ku', ckb: 'ku', kmr: 'ku' };
const stamp = (d) => d.toISOString().replace(/[-:T]/g, '').slice(0, 12) + '00';
const fromStamp = (s) => new Date(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12)));

/**
 * New GKG files since the last processed one (≤ maxFiles per stream per run, newest last).
 * Keeps an article when its domain is a curated outlet / known credible domain, or it is
 * Persian-language, or it is about Iran / Afghanistan / Tajikistan (V2 locations), and its
 * language is one of the index languages.
 */
export async function fetchGdelt({ state, credibleHosts, deadline, maxFiles = 4, log = () => {} }) {
  const out = [];
  const stats = { files: 0, records: 0, kept: 0, errors: [] };
  let latest;
  try {
    const r = await get(`${GDELT_BASE}lastupdate.txt`, { timeout: 15000, deadline, accept: 'text/plain' });
    latest = /(\d{14})\.export/.exec(r.text)?.[1];
  } catch (e) { stats.errors.push(`lastupdate: ${e.message}`); }
  if (!latest) return { items: out, stats };
  const latestT = fromStamp(latest);
  for (const stream of ['gkg', 'translation.gkg']) {
    const lastDone = state[stream] ? fromStamp(state[stream]) : new Date(latestT.getTime() - 30 * 60000);
    const todo = [];
    for (let t = new Date(lastDone.getTime() + 15 * 60000); t <= latestT; t = new Date(t.getTime() + 15 * 60000)) todo.push(t);
    const pick = todo.slice(-maxFiles); // when far behind, skip to the newest files
    for (const t of pick) {
      if (Date.now() > deadline - 20000) break;
      const name = `${stamp(t)}.${stream}.csv.zip`;
      try {
        const r = await get(GDELT_BASE + name, { binary: true, timeout: 60000, maxBytes: 80 * 1024 * 1024, deadline, accept: '*/*' });
        const csv = (await unzipFirst(r.buf)).toString('utf8');
        stats.files++;
        for (const line of csv.split('\n')) {
          if (!line) continue;
          stats.records++;
          const it = gkgRecord(line, credibleHosts);
          if (it) { out.push(it); stats.kept++; }
        }
        state[stream] = stamp(t);
      } catch (e) {
        stats.errors.push(`${name}: ${String(e.message).slice(0, 60)}`);
        if (e.status === 404 && t.getTime() < latestT.getTime() - 3 * 3600000) state[stream] = stamp(t); // missing old file: skip it
      }
    }
  }
  log(`gdelt: ${stats.files} files, ${stats.records} records, ${stats.kept} kept`);
  return { items: out, stats };
}

/**
 * History backfill: walks back from the first live file one hour at a time (both GKG
 * streams of that quarter-hour), ≤ `files` downloads per run, until `days` back.
 * Hourly sampling = ¼ of GDELT's volume for the past, enough for time-aware checks.
 */
export async function fetchGdeltBackfill({ state, credibleHosts, deadline, files = 16, days = 120, log = () => {} }) {
  const out = [];
  const stats = { files: 0, kept: 0, errors: [], cursor: state.backfill || null, done: false };
  const stop = Date.now() - days * 86400000;
  let cur = state.backfill ? fromStamp(state.backfill) : new Date(Math.floor((Date.now() - 2 * 3600000) / 3600000) * 3600000);
  let n = 0;
  while (n < files && cur.getTime() > stop && Date.now() < deadline - 30000) {
    for (const stream of ['gkg', 'translation.gkg']) {
      const name = `${stamp(cur)}.${stream}.csv.zip`;
      n++;
      try {
        const r = await get(GDELT_BASE + name, { binary: true, timeout: 60000, maxBytes: 80 * 1024 * 1024, deadline, accept: '*/*' });
        const csv = (await unzipFirst(r.buf)).toString('utf8');
        stats.files++;
        for (const line of csv.split('\n')) {
          if (!line) continue;
          const it = gkgRecord(line, credibleHosts);
          if (it) { it.backfill = true; out.push(it); stats.kept++; }
        }
      } catch (e) { stats.errors.push(`${name}: ${String(e.message).slice(0, 40)}`); }
    }
    cur = new Date(cur.getTime() - 3600000);
    state.backfill = stamp(cur);
  }
  stats.done = cur.getTime() <= stop;
  stats.cursor = state.backfill;
  log(`gdelt backfill: ${stats.files} files, ${stats.kept} kept, cursor ${stats.cursor}${stats.done ? ' (done)' : ''}`);
  return { items: out, stats };
}

const REGION_RX = /#(IR|AF|TI)#/;
export function gkgRecord(line, credibleHosts) {
  const c = line.split('\t');
  if (c.length < 27 || c[2] !== '1') return null; // source type 1 = web news
  const url = c[4];
  if (!/^https?:\/\//.test(url)) return null;
  const host = hostOf(url);
  const lang = (() => { const m = /srclc:(\w+)/.exec(c[25] || ''); return m ? GD_LANG[m[1]] || null : 'en'; })();
  if (!lang) return null;
  const known = [...hostCandidates(host)].some((h) => credibleHosts.has(h));
  const region = REGION_RX.test(c[9] || '') || REGION_RX.test(c[10] || '');
  if (!known && !region && lang !== 'fa' && lang !== 'tg' && lang !== 'ps') return null;
  const m = /<PAGE_TITLE>([\s\S]*?)<\/PAGE_TITLE>/.exec(c[26] || '');
  if (!m) return null;
  const title = stripSiteSuffix(decodeEntities(m[1]).replace(/\s+/g, ' ').trim());
  if (title.length < 15 || title.length > 300) return null;
  const d = c[1];
  const publishedAt = /^\d{14}$/.test(d) ? new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(8, 10), +d.slice(10, 12))).toISOString() : null;
  return { title, url, lead: '', publishedAt, outlet: `d:${host}`, lang: detectLang(title, lang), kind: 'web', host, gdelt: true };
}
function* hostCandidates(host) {
  const parts = host.split('.');
  for (let i = 0; i < parts.length - 1; i++) yield parts.slice(i).join('.');
}

// ------------------------------------------------------------------ Wikipedia Current Events portal
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function parseCurrentEvents(wikitext, dateIso) {
  const out = [];
  const stack = [];
  let category = '';
  const clean = (s) => decodeEntities(s
    .replace(/<ref[\s\S]*?(<\/ref>|\/>)/g, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/\[https?:\/\/\S+\s+([^\]]*)\]/g, '')
    .replace(/'''?/g, '')
    .replace(/\{\{[^}]*\}\}/g, '')
    .replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ').replace(/\s+([.,;:])/g, '$1').trim();
  for (const line of String(wikitext).split('\n')) {
    const cat = /^'''([^']+)'''?\s*$/.exec(line.trim());
    if (cat) { category = cat[1].trim(); stack.length = 0; continue; }
    const m = /^(\*+)\s*(.*)$/.exec(line);
    if (!m) continue;
    const depth = m[1].length;
    const body = m[2];
    const links = [...body.matchAll(/\[(https?:\/\/\S+)\s+([^\]]*)\]/g)].map((x) => ({ url: x[1], src: clean(x[2]).replace(/[()]/g, '') }));
    const text = clean(body);
    stack.length = depth - 1;
    stack[depth - 1] = text;
    if (!links.length || text.length < 30) continue;
    const ctx = stack.slice(0, depth - 1).filter(Boolean).join(' › ');
    out.push({
      title: text.length > 300 ? `${text.slice(0, 297).replace(/\s+\S*$/, '')}…` : text,
      url: links[0].url,
      lead: `${ctx ? `${ctx}. ` : ''}${category ? `[${category}] ` : ''}Sources: ${links.map((l) => l.src).join(', ')}`.slice(0, 400),
      publishedAt: `${dateIso}T12:00:00.000Z`,
      outlet: 'wikipedia-current-events', lang: 'en', kind: 'reference', host: 'en.wikipedia.org'
    });
  }
  return out;
}
export async function fetchCurrentEvents({ state, deadline, backfillDays = 120, log = () => {} }) {
  const days = state.backfilled ? 3 : backfillDays;
  const dates = Array.from({ length: days }, (_, i) => new Date(Date.now() - i * 86400000));
  const items = [];
  let ok = 0;
  await pool(dates, 2, async (d) => {
    if (Date.now() > deadline - 10000) return;
    const page = `Portal:Current_events/${d.getUTCFullYear()}_${MONTHS[d.getUTCMonth()]}_${d.getUTCDate()}`;
    try {
      const r = await get(`https://en.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(page)}&prop=wikitext&format=json&formatversion=2&maxlag=5`, { timeout: 15000, deadline, accept: 'application/json' });
      const j = JSON.parse(r.text);
      if (j.parse?.wikitext) { items.push(...parseCurrentEvents(j.parse.wikitext, d.toISOString().slice(0, 10))); ok++; }
    } catch { /* page may not exist yet */ }
  });
  if (ok >= Math.min(days, 3) - 1) state.backfilled = true;
  log(`wikipedia current events: ${ok}/${days} days, ${items.length} items`);
  return items;
}
