/**
 * Sambaj news index — shared format (v2). Self-contained, dependency-free.
 * The same file is vendored into the Sambaj server (server/verify/sources/indexfmt.js),
 * so query-side and crawl-side normalisation are identical. FORMAT_VERSION and
 * NORM_VERSION are written to meta.json; the reader refuses an index whose
 * NORM_VERSION differs from its own.
 *
 * Data branch layout (one orphan commit per crawl; branch `pointer` → HEAD.json = {sha}):
 *   meta.json                    index statistics + segment table (small)
 *   outlets.json                 { id: [name, nameFa, host, lang, kind] }   curated outlets
 *   health.json                  per-feed health of the last runs
 *   seg/<sid>/t<k>.json.gz       { term: postings }      k = fnv1a(term) % segment.shards
 *   seg/<sid>/info.json.gz       [packed doc info for ids lo..hi-1]   (day << 8 | lang << 4 | kind)
 *   docs/<b>.json.gz             [[id, url, title, lead, publishedAt, outlet, lang, kind], ...]  b = floor(id / BUCKET)
 *
 * postings = comma list of base-36 id deltas (ids ascending), "*tf" suffix when tf > 1.
 */

export const FORMAT_VERSION = 2;
export const NORM_VERSION = 2;
export const BUCKET = 1000;
export const DAY0 = Date.UTC(2020, 0, 1);

export const LANGS = ['other', 'fa', 'en', 'ar', 'fr', 'de', 'es', 'ru', 'tr', 'tg', 'ps', 'ur', 'ku'];
export const langCode = (l) => Math.max(0, LANGS.indexOf(l));
/** Source kinds, ordered by evidentiary weight (higher = stronger). */
export const KINDS = ['web', 'aggregator', 'outlet', 'reference', 'wire', 'primary', 'factcheck'];
export const kindCode = (k) => Math.max(0, KINDS.indexOf(k));

export const dayOf = (iso) => Math.floor((Date.parse(iso) - DAY0) / 86400000);
export const dayToIso = (d) => new Date(DAY0 + d * 86400000).toISOString().slice(0, 10);
export const packInfo = (day, lang, kind) => day * 256 + langCode(lang) * 16 + kindCode(kind);
export const unpackInfo = (v) => ({ day: Math.floor(v / 256), lang: LANGS[(v >> 4) & 15] || 'other', kind: KINDS[v & 15] || 'web' });

/** FNV-1a 32-bit hash. */
export function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
export const shardOf = (term, shards) => fnv1a(term) % shards;

// ------------------------------------------------------------------ normalisation
const FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
/**
 * Normalise Persian/Arabic/Latin text for matching:
 * ي ى ئ → ی, ك → ک, ة → ه, أ إ آ ٱ → ا, ؤ → و, harakat/tatweel/bidi marks removed,
 * Persian/Arabic digits → ASCII, ZWNJ → space, Latin diacritics folded, lower-case.
 */
export function normalize(input) {
  return String(input ?? '')
    .normalize('NFD')
    .replace(/[يىئ]/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/ة/g, 'ه')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ؤ/g, 'و')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u00AD]/g, '')
    .replace(/[۰-۹]/g, (d) => String(FA_DIGITS.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)))
    .replace(/[\u200C\u200D]/g, ' ')
    .replace(/[\u0300-\u036f]/g, '').normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const STOP = new Set((
  // fa
  'و در به از که این را با است برای آن یک تا می بر هم شد شده نیز های ها ای کرد کند خود اما یا اگر بود باشد دارد شود کرده ما او آنها ایشان وی بی پس چه هر همه چون نه ولی گفت گفته اند ام ایم اید هست نیست دیگر چند روی زیر بین پیش داد دهد دیروز امروز ' +
  // ar
  'في من على الی الى عن ان او ما لا هذا هذه ذلک التی الذی الذین کان کانت قد مع بعد قبل بین حتی ' +
  // en
  'the a an and or but of in on at to for from by with as is are was were be been being this that these those it its he she they we you i his her their our not no yes do does did has have had will would can could should may might said says than then there here about into over after before also ' +
  // fr / de / es / tr (most frequent function words only)
  'le la les un une des du de et en au aux est sont pour par sur dans qui que ne pas ' +
  'der die das und ein eine ist sind mit von zu den dem des im auf für nicht sich ' +
  'el los las y del al por con para una es se lo como ' +
  'bir ve ile bu da de icin olan'
).split(/\s+/));

/** Light, conservative stemming (applied identically to documents and queries). */
export function stem(t) {
  if (/[\u0600-\u06FF]/.test(t)) {
    if (t.length > 5 && t.endsWith('های')) return t.slice(0, -3);
    if (t.length > 4 && t.endsWith('ها')) return t.slice(0, -2);
    return t;
  }
  if (/^[a-z]+$/.test(t) && t.length > 4) {
    if (t.endsWith('ies') && t.length > 5) return `${t.slice(0, -3)}y`;
    if (/(sh|ch|x|z|ss)es$/.test(t)) return t.slice(0, -2);
    if (t.endsWith('ss') || t.endsWith('us') || t.endsWith('is')) return t;
    if (t.endsWith('s')) return t.slice(0, -1);
  }
  return t;
}

/** Index terms of a text: normalised tokens, stopwords removed, stemmed. Numbers kept. */
export function terms(text) {
  const out = [];
  for (let t of normalize(text).split(/[^\p{L}\p{N}.%]+/u)) {
    t = t.replace(/^\.+|\.+$/g, '');
    if (!t || STOP.has(t)) continue;
    if (t.length < 2 && !/\d/.test(t)) continue;
    if (t.length > 40) continue;
    out.push(stem(t));
  }
  return out;
}

/** term → tf for one document (title counted twice: a simple BM25F). */
export function docTermFreqs(title, lead) {
  const tf = new Map();
  for (const t of terms(title)) tf.set(t, (tf.get(t) || 0) + 2);
  for (const t of terms(lead)) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
}

/** Canonical URL for de-duplication. */
export function canonicalUrl(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    for (const k of [...x.searchParams.keys()]) if (/^(utm_|fbclid|gclid|ocid|cmpid|at_|ref$|rss$|from$|xtor)/i.test(k)) x.searchParams.delete(k);
    return `${x.hostname.replace(/^(www|m|amp)\./, '').toLowerCase()}${x.pathname.replace(/\/amp\/?$/, '').replace(/\/+$/, '')}${x.search}`;
  } catch {
    return String(u || '').trim().toLowerCase();
  }
}
/** Key for near-duplicate headlines. */
export const titleKey = (title) => normalize(title).replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 80);

// ------------------------------------------------------------------ postings
export function encodePostings(list, base = 0) {
  let prev = base;
  let s = '';
  for (let i = 0; i < list.length; i++) {
    const [id, tf] = list[i];
    if (i) s += ',';
    s += (id - prev).toString(36);
    if (tf > 1) s += `*${tf}`;
    prev = id;
  }
  return s;
}
export function decodePostings(s) {
  const out = [];
  let prev = 0;
  for (const part of String(s || '').split(',')) {
    if (!part) continue;
    const k = part.indexOf('*');
    prev += parseInt(k < 0 ? part : part.slice(0, k), 36);
    out.push([prev, k < 0 ? 1 : Number(part.slice(k + 1))]);
  }
  return out;
}

export const BM25 = { k1: 1.2, b: 0.75 };
export function bm25(tf, df, N, dl, avgdl, { k1, b } = BM25) {
  const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
  return idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / (avgdl || 1)))));
}

/** Language of a text by script (fa vs ar by Persian-only letters); Latin text → hint or 'en'. */
export function detectLang(text, hint = '') {
  const s = String(text || '');
  const arab = (s.match(/[\u0600-\u06FF]/g) || []).length;
  const cyr = (s.match(/[\u0400-\u04FF]/g) || []).length;
  const lat = (s.match(/[A-Za-z\u00C0-\u024F]/g) || []).length;
  const max = Math.max(arab, cyr, lat);
  if (!max) return hint || 'other';
  if (max === arab) {
    if (['fa', 'ar', 'ps', 'ur', 'ku'].includes(hint)) return hint;
    return /[پچژگ]/.test(s) || /[ی]/.test(s) && !/[ي]/.test(s) ? 'fa' : 'ar';
  }
  if (max === cyr) return ['ru', 'tg'].includes(hint) ? hint : 'ru';
  return hint && !['fa', 'ar', 'ps', 'ur', 'ku', 'ru', 'tg', 'other'].includes(hint) ? hint : 'en';
}
