import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalize, terms, encodePostings, decodePostings, packInfo, unpackInfo, canonicalUrl, detectLang, shardOf } from '../src/fmt.mjs';
import { parseFeed, cleanLead, stripSiteSuffix, metaDescription, feedLinks } from '../src/parse.mjs';
import { parseRobots, robotsAllows } from '../src/net.mjs';
import { parseCurrentEvents, gkgRecord } from '../src/sources.mjs';
import { Store } from '../src/store.mjs';
import { search } from '../src/search.mjs';
import { localLoaders } from '../src/query.mjs';

test('normalisation: Arabic letters, digits, ZWNJ, diacritics', () => {
  assert.equal(normalize('رئيس‌جمهور آمريكا ۱۴۰۳'), 'رییس جمهور امریکا 1403');
  assert.equal(normalize('Université  CAFÉ'), 'universite cafe');
  assert.equal(normalize('الْعَرَبِيَّة'), 'العربیه');
});

test('terms: stopwords out, light stemming on both scripts', () => {
  assert.deepEqual(terms('بالگردهای ارتش در تهران'), ['بالگرد', 'ارتش', 'تهران']);
  assert.deepEqual(terms('The crashes of countries boxes'), ['crash', 'country', 'box']);
  assert.deepEqual(terms('news status class'), ['news', 'status', 'class']);
});

test('postings round-trip, with a base for concatenation', () => {
  const l = [[3, 1], [10, 2], [500, 1]];
  assert.deepEqual(decodePostings(encodePostings(l)), l);
  const a = encodePostings([[1, 1], [5, 1]]);
  const b = encodePostings([[9, 3]], 5);
  assert.deepEqual(decodePostings(`${a},${b}`), [[1, 1], [5, 1], [9, 3]]);
});

test('packed doc info', () => {
  assert.deepEqual(unpackInfo(packInfo(2547, 'fa', 'factcheck')), { day: 2547, lang: 'fa', kind: 'factcheck' });
  assert.deepEqual(unpackInfo(packInfo(10, 'xx', 'nope')), { day: 10, lang: 'other', kind: 'web' });
});

test('canonical URLs and language detection', () => {
  assert.equal(canonicalUrl('https://www.x.com/a/b/?utm_source=t#frag'), 'x.com/a/b');
  assert.equal(canonicalUrl('https://m.x.com/a/amp/'), 'x.com/a');
  assert.equal(detectLang('سخنگوی دولت گفت'), 'fa');
  assert.equal(detectLang('قال المتحدث باسم الحكومة'), 'ar');
  assert.equal(detectLang('Le gouvernement a dit', 'fr'), 'fr');
});

test('feed parsing: RSS, Atom, Google News sitemap, escaped HTML', () => {
  const rss = '<rss><channel><item><title><![CDATA[خبر اول]]></title><link>https://a.ir/1</link><description>&lt;p&gt;متن &amp;amp; ادامه&lt;/p&gt;</description><pubDate>Mon, 21 Dec 2026 10:00:00 GMT</pubDate></item></channel></rss>';
  const [i] = parseFeed(rss);
  assert.equal(i.title, 'خبر اول');
  assert.equal(i.lead, 'متن & ادامه');
  assert.equal(i.publishedAt, '2026-12-21T10:00:00.000Z');
  const atom = '<feed><entry><title>T</title><link rel="alternate" href="https://b.com/x"/><updated>2026-12-20T01:02:03Z</updated></entry></feed>';
  assert.equal(parseFeed(atom)[0].url, 'https://b.com/x');
  const sm = '<urlset><url><loc>https://c.com/n</loc><news:news><news:publication_date>2026-12-21</news:publication_date><news:title>Headline</news:title></news:news></url></urlset>';
  assert.equal(parseFeed(sm)[0].title, 'Headline');
});

test('lead cleaning, site suffixes, page descriptions, feed links', () => {
  assert.equal(cleanLead('Title here. Body text that is long enough to keep.', 'Title here.'), 'Body text that is long enough to keep.');
  assert.equal(cleanLead('short', 'x'), '');
  assert.ok(cleanLead('a '.repeat(400), 'x', 100).length <= 100);
  assert.equal(stripSiteSuffix('Big event happens in the city - The Daily Paper'), 'Big event happens in the city');
  assert.equal(metaDescription('<meta property="og:description" content="A description of the article page.">'), 'A description of the article page.');
  assert.deepEqual(feedLinks('<link rel="alternate" type="application/rss+xml" href="/feed/">', 'https://d.com/'), ['https://d.com/feed/']);
});

test('robots.txt: longest match, agent groups', () => {
  const rules = parseRobots('User-agent: *\nDisallow: /search\nAllow: /search/news\n\nUser-agent: GPTBot\nDisallow: /');
  assert.equal(robotsAllows(rules, '/news/1'), true);
  assert.equal(robotsAllows(rules, '/search?q=x'), false);
  assert.equal(robotsAllows(rules, '/search/news/1'), true);
  assert.equal(robotsAllows(parseRobots('User-agent: SambajBot\nDisallow: /\nUser-agent: *\nAllow: /'), '/x'), false);
});

test('Wikipedia current events → items with source links and context', () => {
  const wt = "'''Armed conflicts and attacks'''\n*[[Gaza war]]\n**Five people are killed in shelling on the [[Gaza Strip|Gaza]] area today. [https://example.com/a (''Al Jazeera'')]\n*Short. [https://x.com/b (AP)]";
  const items = parseCurrentEvents(wt, '2026-12-20');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Five people are killed in shelling on the Gaza area today.');
  assert.equal(items[0].url, 'https://example.com/a');
  assert.match(items[0].lead, /Gaza war.*Armed conflicts.*Al Jazeera/);
});

test('GDELT GKG record filter', () => {
  const row = (url, loc, trans, title) => { const c = new Array(27).fill(''); c[1] = '20261221194500'; c[2] = '1'; c[3] = new URL(url).hostname; c[4] = url; c[9] = loc; c[25] = trans; c[26] = `<PAGE_TITLE>${title}</PAGE_TITLE>`; return c.join('\t'); };
  const hosts = new Set(['bbc.com']);
  assert.equal(gkgRecord(row('https://www.bbc.com/news/1', '', '', 'A headline that is long enough'), hosts).outlet, 'd:bbc.com');
  assert.equal(gkgRecord(row('https://random.example/1', '', '', 'A headline that is long enough'), hosts), null);
  assert.ok(gkgRecord(row('https://random.example/2', '1#Tehran, Iran#IR#IR26#', '', 'Something happened in Tehran today'), hosts));
  assert.equal(gkgRecord(row('https://x.af/3', '', 'srclc:fas;eng:GT', 'خبر مهمی درباره اقتصاد کشور'), hosts).lang, 'fa');
  assert.equal(gkgRecord(row('https://x.jp/4', '1#Tehran, Iran#IR#', 'srclc:jpn;eng:GT', 'Japanese headline long enough'), hosts), null);
});

function tmpStore(opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-'));
  return { dir, store: new Store(dir, opts) };
}
const mk = (i, day, extra = {}) => ({ url: `https://n.com/${i}`, title: `Story number ${i} about topic${i % 7} and river`, lead: `Lead text ${i} with flood details`, publishedAt: new Date(Date.UTC(2026, 11, day, 12)).toISOString(), outlet: 'n', lang: 'en', kind: i % 2 ? 'wire' : 'web', ...extra });

test('store: hot segment, sealing, compaction keeps every posting exactly once', async () => {
  const { dir, store } = tmpStore({ seal: 10, fanin: 2, maxLevel: 3 });
  for (let r = 0; r < 6; r++) {
    store.append(Array.from({ length: 10 }, (_, j) => mk(r * 10 + j, 1 + r)));
    store.flushDocs();
    store.rebuildHot(-Infinity);
    store.compact(-Infinity);
  }
  store.append([mk(60, 10), mk(61, 10)]);
  store.flushDocs();
  store.rebuildHot(-Infinity);
  const ids = store.meta.segments.map((s) => s.id).sort();
  assert.ok(ids.includes('hot'));
  assert.ok(ids.some((x) => x.startsWith('L2-')), ids.join(','));
  const total = store.meta.segments.reduce((s, x) => s + x.n, 0);
  assert.equal(total, 62);
  // postings for "river" across all segments: every doc exactly once
  let seen = [];
  for (const s of store.meta.segments) for (let k = 0; k < s.shards; k++) { const sh = store.loadShard(s, k); if (sh.river) seen = seen.concat(decodePostings(sh.river).map(([id]) => id)); }
  assert.deepEqual(seen.sort((a, b) => a - b), Array.from({ length: 62 }, (_, i) => i));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...store.meta, N: total, avgdl: 12, cutoffDay: -1e9, bucket: 1000 }));
  const L = localLoaders(dir);
  const { hits } = await search(['story number 42 topic0 river'], { ...L, limit: 3 });
  assert.equal(hits[0].doc[1], 'https://n.com/42');
  const f = await search(['flood river'], { ...L, from: '2026-12-10', limit: 10 });
  assert.deepEqual(f.hits.map((h) => h.doc[0]).sort(), [60, 61]);
  const k = await search(['flood river'], { ...L, minKind: 'wire', limit: 100 });
  assert.ok(k.hits.length > 0 && k.hits.every((h) => h.doc[7] === 'wire'));
});

test('store: expiry drops whole old segments and their doc buckets', () => {
  const { store } = tmpStore({ seal: 5, fanin: 4 });
  store.append(Array.from({ length: 5 }, (_, j) => mk(j, 1)));
  store.flushDocs(); store.rebuildHot(-Infinity);
  store.append(Array.from({ length: 5 }, (_, j) => mk(5 + j, 20)));
  store.flushDocs(); store.rebuildHot(-Infinity);
  const cutoff = unpackInfo(packInfo(Math.floor((Date.UTC(2026, 11, 10) - Date.UTC(2020, 0, 1)) / 86400000), 'en', 'web')).day;
  store.expire(cutoff);
  assert.deepEqual(store.meta.segments.map((s) => s.lo), [5]);
  assert.ok(shardOf('x', 4) < 4);
});
