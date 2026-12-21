/**
 * Segment store (LSM-style) for the sharded inverted index.
 *
 * - docs are append-only, bucketed by id (docs/<b>.json.gz, BUCKET ids each): only the last
 *   bucket(s) change in a run, so git keeps unchanged blobs and a push is small.
 * - postings live in segments over contiguous id ranges [lo, hi):
 *     hot          ids ≥ sealedHi, rebuilt every run (small)
 *     L0..L3       immutable once written; SEAL hot docs → one L0; FANIN same-level
 *                  neighbours → one segment of the next level (expired docs dropped)
 *   each segment is sharded by term hash into ~150 KB (raw) files, so a query reads
 *   one small file per (segment, distinct query-term shard).
 * - seg/<sid>/info.json.gz holds packed (day, lang, kind) per id for date/lang/kind
 *   filters and expiry without reading docs.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { BUCKET, encodePostings, decodePostings, docTermFreqs, shardOf, packInfo, unpackInfo, dayOf } from './fmt.mjs';

export const SEAL = 8000;
export const FANIN = 4;
export const MAX_LEVEL = 3;
const SHARD_TARGET_DOCS = 1200; // ≈ 120–180 KB raw postings per shard

export const shardsFor = (n) => { let s = 1; while (s * SHARD_TARGET_DOCS < n && s < 1024) s *= 2; return s; };

export function readGz(p, fallback) {
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(p)).toString('utf8')); } catch { return fallback; }
}
/** Write gzip'd JSON only when the content changed (deterministic gzip → identical blob). */
export function writeGz(p, obj) {
  const buf = zlib.gzipSync(Buffer.from(JSON.stringify(obj)), { level: 9 });
  try { if (fs.readFileSync(p).equals(buf)) return false; } catch { /* new */ }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, buf);
  return true;
}
export function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } }

export class Store {
  constructor(dir, { seal = SEAL, fanin = FANIN, maxLevel = MAX_LEVEL } = {}) {
    this.dir = dir;
    Object.assign(this, { seal, fanin, maxLevel });
    this.meta = readJson(path.join(dir, 'meta.json'), null);
    if (!this.meta || this.meta.v !== 2) this.meta = { v: 2, nextId: 0, sealedHi: 0, segments: [] };
    this.buckets = new Map(); // b → docs (loaded / modified)
    this.dirty = new Set();
    this.infoCache = new Map();
  }

  bucketPath(b) { return path.join(this.dir, 'docs', `${b}.json.gz`); }
  bucket(b) {
    if (!this.buckets.has(b)) this.buckets.set(b, readGz(this.bucketPath(b), []));
    return this.buckets.get(b);
  }
  /** All docs with id in [lo, hi). */
  docsIn(lo, hi) {
    const out = [];
    for (let b = Math.floor(lo / BUCKET); b * BUCKET < hi; b++) for (const d of this.bucket(b)) if (d[0] >= lo && d[0] < hi) out.push(d);
    return out;
  }
  segInfo(seg) {
    if (!this.infoCache.has(seg.id)) this.infoCache.set(seg.id, readGz(path.join(this.dir, 'seg', seg.id, 'info.json.gz'), []));
    return this.infoCache.get(seg.id);
  }
  /** day of every id (sealed segments' info + hot docs). */
  infoOf(id) {
    const seg = this.meta.segments.find((s) => id >= s.lo && id < s.hi);
    if (seg) return this.segInfo(seg)[id - seg.lo];
    return undefined;
  }

  /** Append docs (assigns ids). doc = {url,title,lead,publishedAt,outlet,lang,kind} */
  append(list) {
    for (const d of list) {
      const id = this.meta.nextId++;
      const b = Math.floor(id / BUCKET);
      this.bucket(b).push([id, d.url, d.title, d.lead || '', d.publishedAt, d.outlet, d.lang, d.kind]);
      this.dirty.add(b);
    }
  }

  /** Build postings for docs (ascending ids) → { shards: [ {term: postings} ], sumDl, info } */
  static build(docs, lo, hi, nShards, cutoffDay = -Infinity) {
    const maps = Array.from({ length: nShards }, () => new Map());
    const info = new Array(hi - lo).fill(0);
    let sumDl = 0;
    let n = 0;
    for (const d of docs) {
      const day = dayOf(d[4]);
      info[d[0] - lo] = packInfo(day, d[6], d[7]);
      if (day < cutoffDay) continue;
      n++;
      for (const [t, f] of docTermFreqs(d[2], d[3])) {
        sumDl += f;
        const m = maps[shardOf(t, nShards)];
        let l = m.get(t);
        if (!l) m.set(t, (l = []));
        l.push([d[0], f]);
      }
    }
    return { maps, info, sumDl, n };
  }

  writeSegment(seg, maps, info) {
    const dir = path.join(this.dir, 'seg', seg.id);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    maps.forEach((m, k) => {
      const obj = {};
      for (const t of [...m.keys()].sort()) { const v = m.get(t); obj[t] = typeof v[0] === 'string' ? v[0] : encodePostings(v); }
      writeGz(path.join(dir, `t${k}.json.gz`), obj);
    });
    writeGz(path.join(dir, 'info.json.gz'), info);
    this.infoCache.set(seg.id, info);
  }

  dayRange(info, cutoffDay = -Infinity) {
    let min = Infinity;
    let max = -Infinity;
    let live = 0;
    for (const v of info) {
      if (!v) continue;
      const { day } = unpackInfo(v);
      if (day < cutoffDay) continue;
      live++;
      if (day < min) min = day;
      if (day > max) max = day;
    }
    return { minDay: Number.isFinite(min) ? min : null, maxDay: Number.isFinite(max) ? max : null, live };
  }

  /** Rebuild the hot segment; seal it when large enough. */
  rebuildHot(cutoffDay) {
    const lo = this.meta.sealedHi;
    const hi = this.meta.nextId;
    this.meta.segments = this.meta.segments.filter((s) => s.id !== 'hot');
    fs.rmSync(path.join(this.dir, 'seg', 'hot'), { recursive: true, force: true });
    if (hi <= lo) return null;
    const docs = this.docsIn(lo, hi);
    const sealing = docs.length >= this.seal;
    const id = sealing ? `L0-${lo}-${hi}` : 'hot';
    const nShards = shardsFor(docs.length);
    const { maps, info, sumDl, n } = Store.build(docs, lo, hi, nShards, cutoffDay);
    const seg = { id, level: sealing ? 0 : -1, lo, hi, shards: nShards, n, sumDl, ...this.dayRange(info, cutoffDay) };
    this.writeSegment(seg, maps, info);
    this.meta.segments.push(seg);
    if (sealing) this.meta.sealedHi = hi;
    return seg;
  }

  loadShard(seg, k) { return readGz(path.join(this.dir, 'seg', seg.id, `t${k}.json.gz`), {}); }

  /** Merge FANIN neighbouring same-level segments (oldest first) until none qualify. */
  compact(cutoffDay, log = () => {}) {
    let merged = 0;
    for (;;) {
      const sealed = this.meta.segments.filter((s) => s.level >= 0).sort((a, b) => a.lo - b.lo);
      let group = null;
      for (let i = 0; i + this.fanin <= sealed.length && !group; i++) {
        const g = sealed.slice(i, i + this.fanin);
        const L = g[0].level;
        if (L < this.maxLevel && g.every((s) => s.level === L) && g.every((s, j) => !j || s.lo === g[j - 1].hi)) group = g;
      }
      if (!group) return merged;
      const lo = group[0].lo;
      const hi = group[group.length - 1].hi;
      const info = group.flatMap((s) => this.segInfo(s));
      const alive = (id) => { const v = info[id - lo]; return v && unpackInfo(v).day >= cutoffDay; };
      const n = info.filter((v, i) => alive(lo + i)).length;
      const nShards = shardsFor(n);
      const maps = Array.from({ length: nShards }, () => new Map());
      let sumDl = 0;
      for (const s of group) {
        for (let k = 0; k < s.shards; k++) {
          const sh = this.loadShard(s, k);
          for (const t of Object.keys(sh)) {
            const kept = decodePostings(sh[t]).filter(([id]) => alive(id));
            if (!kept.length) continue;
            for (const [, f] of kept) sumDl += f;
            const m = maps[shardOf(t, nShards)];
            const prev = m.get(t);
            const enc = encodePostings(kept, prev ? prev[1] : 0);
            m.set(t, [prev ? `${prev[0]},${enc}` : enc, kept[kept.length - 1][0]]);
          }
        }
      }
      const seg = { id: `L${group[0].level + 1}-${lo}-${hi}`, level: group[0].level + 1, lo, hi, shards: nShards, n, sumDl, ...this.dayRange(info, cutoffDay) };
      this.writeSegment(seg, maps, info);
      for (const s of group) { fs.rmSync(path.join(this.dir, 'seg', s.id), { recursive: true, force: true }); this.infoCache.delete(s.id); }
      this.meta.segments = [...this.meta.segments.filter((s) => !group.includes(s)), seg];
      merged++;
      log(`merged ${group.map((s) => s.id).join(' + ')} → ${seg.id} (${n} docs, ${nShards} shards)`);
    }
  }

  /** Drop segments and doc buckets entirely older than the cutoff. */
  expire(cutoffDay) {
    let dropped = 0;
    for (const s of [...this.meta.segments]) {
      if (s.level < 0) continue;
      const r = this.dayRange(this.segInfo(s), cutoffDay);
      if (r.live === 0) {
        fs.rmSync(path.join(this.dir, 'seg', s.id), { recursive: true, force: true });
        this.meta.segments = this.meta.segments.filter((x) => x !== s);
        dropped++;
      } else Object.assign(s, { n: r.live, minDay: r.minDay, maxDay: r.maxDay });
    }
    // doc buckets below the first remaining segment, or whose docs are all expired
    const docsDir = path.join(this.dir, 'docs');
    const minLo = Math.min(this.meta.sealedHi, ...this.meta.segments.map((s) => s.lo));
    for (const f of fs.existsSync(docsDir) ? fs.readdirSync(docsDir) : []) {
      const b = Number.parseInt(f, 10);
      if (!Number.isFinite(b)) continue;
      if ((b + 1) * BUCKET <= minLo) { fs.rmSync(path.join(docsDir, f)); this.buckets.delete(b); dropped++; continue; }
      if (b * BUCKET >= this.meta.sealedHi) continue; // hot docs: kept until sealed
      let any = false;
      for (let id = b * BUCKET; id < (b + 1) * BUCKET && !any; id++) { const v = this.infoOf(id); if (v && unpackInfo(v).day >= cutoffDay) any = true; }
      if (!any) { fs.rmSync(path.join(docsDir, f)); this.buckets.delete(b); dropped++; }
    }
    return dropped;
  }

  flushDocs() {
    let n = 0;
    for (const b of this.dirty) if (writeGz(this.bucketPath(b), this.bucket(b))) n++;
    this.dirty.clear();
    return n;
  }

  bytes() {
    let total = 0;
    const walk = (p) => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const q = path.join(p, e.name); if (e.isDirectory()) walk(q); else total += fs.statSync(q).size; } };
    for (const d of ['docs', 'seg']) if (fs.existsSync(path.join(this.dir, d))) walk(path.join(this.dir, d));
    return total;
  }
}
