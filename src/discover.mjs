#!/usr/bin/env node
/**
 * Feed discovery and validation → sources/feeds.json
 *
 *   node src/discover.mjs [--ifcn] [--budget=900000]
 *
 * Inputs: sources/candidates.txt (curated outlets, optional feed URLs),
 *         sources/legacy.tsv (outlets of the first index), and with --ifcn the
 *         live IFCN signatory list (fact-checkers' websites).
 * For each outlet: the given feed URLs are tried; when none works, the homepage
 * (only where robots.txt allows) is read for <link rel=alternate> feeds, then
 * common feed paths. A feed is kept when it parses into ≥ 2 items with a title
 * and a link. Outlets with no working feed are listed in sources/discovery-report.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { get, pool, allowed } from './net.mjs';
import { parseFeed, feedLinks } from './parse.mjs';
import { LANGS } from './fmt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const m = /^--([^=]+)(?:=(.*))?$/.exec(a); return m ? [m[1], m[2] ?? true] : [a, true]; }));
const deadline = Date.now() + (Number(args.budget) || 900000);

const slug = (s) => s.toLowerCase().replace(/^www\./, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };

function readCandidates() {
  const out = [];
  for (const line of fs.readFileSync(path.join(ROOT, 'sources/candidates.txt'), 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [lang, kind, hostPath, name, nameFa, urls = ''] = line.split('|');
    const host = hostPath.split('/')[0];
    out.push({ id: slug(hostPath), lang, kind, host, home: `https://${/\./.test(host) ? hostPath : `${host}.com`}`, name, nameFa, urls: urls.trim().split(/\s+/).filter(Boolean) });
  }
  return out;
}
function readLegacy() {
  const p = path.join(ROOT, 'sources/legacy.tsv');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => {
    const [id, lang, kind, host, name, nameFa, urls = ''] = l.split('\t');
    return { id, lang, kind, host, home: `https://${host}`, name, nameFa, urls: urls.split(' ').filter(Boolean), legacy: true };
  });
}
async function readIfcn() {
  try {
    const r = await get('https://ifcn-cop-prod-server-8q9x7.ondigitalocean.app/api/organization/signatories', { timeout: 30000, maxBytes: 20 * 1024 * 1024, accept: 'application/json' });
    const orgs = JSON.parse(r.text).organizations || [];
    return orgs.filter((o) => !o.expired && o.organization_owner?.website).map((o) => {
      let w = o.organization_owner.website.trim();
      if (!/^https?:/i.test(w)) w = `https://${w}`;
      const host = hostOf(w);
      return { id: `ifcn-${slug(host + new URL(w).pathname).slice(0, 50)}`, lang: '', kind: 'factcheck', host, home: w, name: o.name.trim(), nameFa: o.name.trim(), urls: [], ifcn: true };
    }).filter((o) => o.host);
  } catch (e) {
    console.error('IFCN list unavailable:', e.message);
    return [];
  }
}

const COMMON = ['/feed/', '/rss', '/rss.xml', '/feed.xml', '/atom.xml', '/index.xml', '/feeds/posts/default', '/sitemap-news.xml', '/news-sitemap.xml'];

function feedLang(xml) {
  const l = /<language>\s*([a-z]{2})/i.exec(xml)?.[1] || /xml:lang=["']([a-z]{2})/i.exec(xml)?.[1] || /<html[^>]+lang=["']([a-z]{2})/i.exec(xml)?.[1];
  return l ? l.toLowerCase() : '';
}

async function tryFeed(url) {
  try {
    const r = await get(url, { timeout: 15000, deadline, retries: 1 });
    const items = parseFeed(r.text);
    if (items.length < 2) return null;
    const dates = items.map((i) => Date.parse(i.publishedAt || '')).filter(Number.isFinite);
    const newest = dates.length ? Math.max(...dates) : null;
    return { url, items: items.length, newest: newest ? new Date(newest).toISOString() : null, lang: feedLang(r.text) };
  } catch (e) {
    return { url, error: String(e?.cause?.code || e.message).slice(0, 60) };
  }
}

async function discover(o) {
  const tried = [];
  const ok = [];
  for (const u of o.urls) { const r = await tryFeed(u); tried.push(r || { url: u, error: 'no items' }); if (r && !r.error) ok.push(r); }
  if (!ok.length && !o.urls.some((u) => u.includes('news.google.com'))) {
    let found = [];
    try {
      if (await allowed(o.home, deadline)) {
        const page = await get(o.home, { timeout: 15000, deadline, accept: 'text/html' });
        found = feedLinks(page.text, page.finalUrl).slice(0, 4);
        if (!o.lang) o.lang = feedLang(page.text);
      }
    } catch (e) { tried.push({ url: o.home, error: String(e?.cause?.code || e.message).slice(0, 60) }); }
    const origin = (() => { try { return new URL(o.home).origin; } catch { return `https://${o.host}`; } })();
    const base = o.home.replace(/\/+$/, '');
    const cands = [...found, ...(base !== origin ? COMMON.slice(0, 3).map((p) => base + p) : []), ...COMMON.map((p) => origin + p)];
    for (const u of [...new Set(cands)]) {
      if (ok.length >= 1 || Date.now() > deadline) break;
      const r = await tryFeed(u);
      tried.push(r || { url: u, error: 'no items' });
      if (r && !r.error) ok.push(r);
    }
  }
  if (!o.lang) o.lang = ok.find((r) => r.lang)?.lang || 'en';
  if (!LANGS.includes(o.lang)) o.lang = o.lang || 'other';
  return { o, ok, tried };
}

const cands = readCandidates();
const legacy = readLegacy();
const ifcn = args.ifcn ? await readIfcn() : [];
const seenHosts = new Set([...legacy, ...cands].map((o) => `${o.host}|${o.kind}`));
const all = [...legacy, ...cands, ...ifcn.filter((o) => !seenHosts.has(`${o.host}|factcheck`) && !seenHosts.has(`${o.host}|outlet`))];
const ids = new Set();
for (const o of all) { let id = o.id; let k = 2; while (ids.has(id)) id = `${o.id}-${k++}`; o.id = id; ids.add(id); }
console.log(`checking ${all.length} outlets (${legacy.length} legacy, ${cands.length} curated, ${ifcn.length} IFCN)`);

const pick = args.limit ? all.filter((_, i) => i % Math.ceil(all.length / Number(args.limit)) === 0) : all;
const results = await pool(pick, 24, discover);
const usedUrls = new Set();
// (dead) only counts outlets that ended with no URL at all
for (const r of results) r.ok = r.ok.filter((f) => !usedUrls.has(f.url) && usedUrls.add(f.url));
const feeds = [];
const dead = [];
for (const { o, ok, tried } of results) {
  if (!ok.length && o.urls.length) {
    // explicitly listed feeds are kept even when this check failed (a site may block one
    // probe or be briefly down); every crawl re-checks them and backs off from dead ones
    ok.push(...o.urls.map((url) => ({ url, unverified: true })));
  }
  if (ok.length) {
    const stale = ok.every((r) => r.newest && Date.now() - Date.parse(r.newest) > 120 * 86400000);
    feeds.push({ id: o.id, name: o.name, nameFa: o.nameFa, host: o.host, lang: o.lang, kind: o.kind, urls: ok.map((r) => r.url), ...(o.ifcn ? { ifcn: true } : {}), ...(stale ? { stale: true } : {}), ...(ok.every((r) => r.unverified) ? { unverified: true } : {}) });
  } else dead.push({ id: o.id, host: o.host, tried: tried.map((t) => `${t.url} → ${t.error || 'ok'}`) });
}
const OUTF = args.out || 'sources/feeds.json';
fs.writeFileSync(path.resolve(ROOT, OUTF), `${JSON.stringify(feeds, null, 1)}\n`);
fs.writeFileSync(path.join(ROOT, 'sources/discovery-report.json'), `${JSON.stringify({ checkedAt: new Date().toISOString(), outlets: all.length, withFeeds: feeds.length, dead }, null, 1)}\n`);
const byLang = feeds.reduce((m, f) => ({ ...m, [f.lang]: (m[f.lang] || 0) + 1 }), {});
console.log(JSON.stringify({ outlets: all.length, withFeeds: feeds.length, feedUrls: feeds.reduce((s, f) => s + f.urls.length, 0), dead: dead.length, byLang }));
