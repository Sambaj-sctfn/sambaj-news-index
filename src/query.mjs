#!/usr/bin/env node
/**
 * Query the index from the command line.
 *   node src/query.mjs [--dir=<local data dir> | --remote] [--from=YYYY-MM-DD] [--to=…] [--lang=fa,en] [--min-kind=outlet] "query" ["query 2" …]
 */
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { readGz, readJson } from './store.mjs';
import { search } from './search.mjs';

export const REPO = 'Sambaj-sctfn/sambaj-news-index';
export function localLoaders(dir) {
  return {
    meta: readJson(path.join(dir, 'meta.json'), null),
    loadShard: async (s, k) => readGz(path.join(dir, 'seg', s.id, `t${k}.json.gz`), {}),
    loadInfo: async (s) => readGz(path.join(dir, 'seg', s.id, 'info.json.gz'), []),
    loadBucket: async (b) => readGz(path.join(dir, 'docs', `${b}.json.gz`), [])
  };
}
export async function remoteLoaders(repo = REPO) {
  const ptr = await (await fetch(`https://raw.githubusercontent.com/${repo}/pointer/HEAD.json`)).json();
  const base = `https://raw.githubusercontent.com/${repo}/${ptr.sha}`;
  const gz = async (p) => { const r = await fetch(`${base}/${p}`); if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`); return JSON.parse(zlib.gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8')); };
  return {
    meta: await (await fetch(`${base}/meta.json`)).json(),
    loadShard: (s, k) => gz(`seg/${s.id}/t${k}.json.gz`),
    loadInfo: (s) => gz(`seg/${s.id}/info.json.gz`),
    loadBucket: (b) => gz(`docs/${b}.json.gz`)
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = {};
  const qs = [];
  for (const a of process.argv.slice(2)) { const m = /^--([^=]+)(?:=(.*))?$/.exec(a); if (m) opts[m[1]] = m[2] ?? true; else qs.push(a); }
  const L = opts.remote ? await remoteLoaders() : localLoaders(path.resolve(opts.dir || 'data'));
  const t0 = Date.now();
  const { hits, stats } = await search(qs, { ...L, from: opts.from, to: opts.to, langs: opts.lang ? opts.lang.split(',') : undefined, minKind: opts['min-kind'], limit: Number(opts.limit) || 8 });
  console.log(JSON.stringify({ ms: Date.now() - t0, stats }));
  for (const h of hits) console.log(`${h.score.toFixed(2)}  ${h.doc[4].slice(0, 10)}  [${h.doc[5]}|${h.doc[6]}|${h.doc[7]}]  ${h.doc[2]}\n        ${h.doc[1]}`);
}
