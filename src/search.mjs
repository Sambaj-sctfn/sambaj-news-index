/**
 * Query the sharded index (pure: file loaders are injected, so the same code runs
 * in tests, in the CLI and in the Sambaj server).
 *
 * Reads only: one term shard per (segment, distinct shard of the query terms),
 * the info file of segments with candidates when a date/lang/kind filter is set,
 * and the doc buckets of the top hits.
 */
import { terms, shardOf, decodePostings, bm25, docTermFreqs, dayOf, unpackInfo, titleKey, canonicalUrl, KINDS } from './fmt.mjs';

/**
 * @param {string[]} queries  claim text and keyword queries (any language)
 * @param {object} o
 * @param {any} o.meta
 * @param {(seg:any, k:number) => Promise<Record<string,string>>} o.loadShard
 * @param {(seg:any) => Promise<number[]>} o.loadInfo
 * @param {(b:number) => Promise<any[]>} o.loadBucket
 * @param {number} [o.limit]
 * @param {number} [o.minMatch]  share of a query's distinct terms a document must contain
 * @param {string} [o.from]      ISO date (inclusive)
 * @param {string} [o.to]        ISO date (inclusive)
 * @param {string[]} [o.langs]   keep only these languages
 * @param {string} [o.minKind]   keep only sources of at least this kind (see KINDS)
 * @param {number} [o.maxTerms]  cap on distinct query terms looked up
 * @returns {Promise<{hits: {doc:any[], score:number, matched:number}[], stats: object}>}
 */
export async function search(queries, { meta, loadShard, loadInfo, loadBucket, limit = 8, minMatch = 0.6, from, to, langs, minKind, maxTerms = 20 } = {}) {
  const stats = { segments: 0, shardFiles: 0, shardErrors: 0, candidates: 0, buckets: 0 };
  const perQueryAll = queries.filter(Boolean).map((q) => [...new Set(terms(q))]).filter((ts) => ts.length);
  // at most maxTerms terms are looked up (each costs one file per segment): terms shared by
  // several queries first, then longer (rarer) ones; each query is then judged on its looked-up terms
  const freq = new Map();
  for (const ts of perQueryAll) for (const t of ts) freq.set(t, (freq.get(t) || 0) + 1);
  const qTerms = [...freq.keys()].sort((a, b) => (freq.get(b) - freq.get(a)) || (b.length - a.length)).slice(0, maxTerms);
  const keep = new Set(qTerms);
  const perQuery = perQueryAll.map((ts) => ts.filter((t) => keep.has(t))).filter((ts) => ts.length);
  if (!qTerms.length || !meta?.N) return { hits: [], stats };
  const fromDay = from ? dayOf(from) : -Infinity;
  const toDay = to ? dayOf(to) : Infinity;
  const lo = Math.max(fromDay, meta.cutoffDay ?? -Infinity);
  const segs = (meta.segments || []).filter((s) => s.n > 0 && (s.maxDay ?? Infinity) >= lo && (s.minDay ?? -Infinity) <= toDay);
  stats.segments = segs.length;

  // 1. postings of every query term in every segment
  const jobs = [];
  for (const s of segs) for (const k of new Set(qTerms.map((t) => shardOf(t, s.shards)))) jobs.push([s, k]);
  stats.shardFiles = jobs.length;
  const loaded = await Promise.all(jobs.map(([s, k]) => loadShard(s, k).catch(() => { stats.shardErrors++; return {}; })));
  const shardMap = new Map(jobs.map(([s, k], i) => [`${s.id}/${k}`, loaded[i]]));
  const postings = new Map();
  for (const t of qTerms) {
    const list = [];
    for (const s of segs) {
      const p = shardMap.get(`${s.id}/${shardOf(t, s.shards)}`)?.[t];
      if (p) for (const e of decodePostings(p)) list.push(e);
    }
    if (list.length) postings.set(t, list);
  }

  // 2. BM25 over the candidates
  const N = meta.N;
  const scores = new Map();
  const hits = new Map();
  for (const [t, list] of postings) {
    const df = list.length;
    const stopLike = df > N * 0.2 && qTerms.length > 2; // counts for matching, not for score
    for (const [id, tf] of list) {
      let h = hits.get(id);
      if (!h) hits.set(id, (h = new Set()));
      h.add(t);
      if (!stopLike) scores.set(id, (scores.get(id) || 0) + bm25(tf, df, N, meta.avgdl, meta.avgdl));
      else if (!scores.has(id)) scores.set(id, 0);
    }
  }
  const qualifies = (id) => perQuery.some((ts) => {
    const h = hits.get(id);
    const n = ts.filter((t) => h.has(t)).length;
    return n >= Math.max(2, Math.ceil(ts.length * minMatch)) || (ts.length === 1 && n === 1);
  });
  let cand = [...scores].filter(([id]) => qualifies(id));
  stats.candidates = cand.length;

  // 3. filters by packed doc info (date, language, kind)
  const minK = minKind ? KINDS.indexOf(minKind) : -1;
  if (cand.length && (from || to || langs?.length || minK > 0)) {
    const segOf = (id) => segs.find((s) => id >= s.lo && id < s.hi);
    const need = [...new Set(cand.map(([id]) => segOf(id)).filter(Boolean))];
    const infos = new Map(await Promise.all(need.map(async (s) => [s.id, await loadInfo(s).catch(() => null)])));
    cand = cand.filter(([id]) => {
      const s = segOf(id);
      const v = s && infos.get(s.id)?.[id - s.lo];
      if (!v) return false;
      const u = unpackInfo(v);
      return u.day >= fromDay && u.day <= toDay && (!langs?.length || langs.includes(u.lang)) && KINDS.indexOf(u.kind) >= minK;
    });
  }
  const kindBoost = (k) => 1 + 0.05 * Math.max(0, KINDS.indexOf(k));
  const ranked = cand.sort((a, b) => b[1] - a[1]).slice(0, limit * 4);
  if (!ranked.length) return { hits: [], stats };

  // 4. documents of the top hits; rescore with their real length, de-duplicate
  const B = meta.bucket || 1000;
  const bucketIds = [...new Set(ranked.map(([id]) => Math.floor(id / B)))];
  stats.buckets = bucketIds.length;
  const buckets = new Map(await Promise.all(bucketIds.map(async (b) => [b, await loadBucket(b).catch(() => [])])));
  const cutoffDay = meta.cutoffDay ?? -Infinity;
  const out = [];
  for (const [id, score] of ranked) {
    const doc = (buckets.get(Math.floor(id / B)) || []).find((d) => d[0] === id);
    if (!doc) continue;
    const day = dayOf(doc[4]);
    if (day < cutoffDay || day < fromDay || day > toDay) continue;
    const tf = docTermFreqs(doc[2], doc[3]);
    let dl = 0;
    for (const f of tf.values()) dl += f;
    let s2 = 0;
    for (const t of hits.get(id)) s2 += bm25(tf.get(t) || 1, postings.get(t).length, N, dl, meta.avgdl);
    out.push({ doc, score: (s2 || score) * kindBoost(doc[7]), matched: hits.get(id).size });
  }
  out.sort((a, b) => b.score - a.score);
  const seenT = new Set();
  const seenU = new Set();
  const final = [];
  for (const h of out) {
    const tk = titleKey(h.doc[2]);
    const cu = canonicalUrl(h.doc[1]);
    if (seenT.has(tk) || seenU.has(cu)) continue;
    seenT.add(tk);
    seenU.add(cu);
    final.push(h);
    if (final.length >= limit) break;
  }
  return { hits: final, stats };
}
