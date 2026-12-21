/**
 * Polite HTTP for the crawler: per-host concurrency and spacing, timeouts,
 * one retry on 429/5xx/network errors, size caps, charset decoding and a
 * robots.txt check for every HTML page fetch (feeds are fetched as a feed
 * reader does; article pages only where robots.txt allows SambajBot / *).
 */
export const UA = 'Mozilla/5.0 (compatible; SambajBot/4.0; +https://github.com/Sambaj-sctfn/sambaj-news-index)';

const busy = new Map();
const last = new Map();
const SLOW_HOSTS = { 'news.google.com': [1, 1500], 'storage.googleapis.com': [4, 0], 'data.gdeltproject.org': [4, 0] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function slot(host) {
  const [limit, gap] = SLOW_HOSTS[host] || [2, 250];
  while ((busy.get(host) || 0) >= limit) await sleep(40);
  busy.set(host, (busy.get(host) || 0) + 1);
  const wait = (last.get(host) || 0) + gap - Date.now();
  last.set(host, Math.max(Date.now(), (last.get(host) || 0) + gap));
  if (wait > 0) await sleep(wait);
  let done = false;
  return () => { if (!done) { done = true; busy.set(host, busy.get(host) - 1); } };
}

/** Fetch a URL → {text|buf, status, finalUrl, type}. Throws on HTTP errors. */
export async function get(url, { timeout = 12000, maxBytes = 4 * 1024 * 1024, binary = false, accept, retries = 1, deadline = Infinity } = {}) {
  const host = new URL(url).host;
  for (let attempt = 0; ; attempt++) {
    const release = await slot(host);
    try {
      const t = Math.min(timeout, deadline - Date.now());
      if (t < 500) throw new Error('time budget');
      const res = await fetch(url, {
        headers: { 'user-agent': UA, accept: accept || 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.8, */*;q=0.5', 'accept-language': 'fa,en;q=0.8,*;q=0.5' },
        signal: AbortSignal.timeout(t),
        redirect: 'follow'
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        try { await res.body?.cancel(); } catch { /* ignore */ }
        throw err;
      }
      const buf = await readCapped(res, maxBytes);
      if (binary) return { buf, status: res.status, finalUrl: res.url, type: res.headers.get('content-type') || '' };
      return { text: decode(buf, res.headers.get('content-type') || ''), status: res.status, finalUrl: res.url, type: res.headers.get('content-type') || '' };
    } catch (e) {
      const retryable = (e.status === 429 || e.status >= 500 || !e.status) && !/time budget/.test(e.message);
      if (attempt < retries && retryable && Date.now() + 4000 < deadline) {
        release();
        await sleep(e.status === 429 ? 4000 : 1200);
        continue;
      }
      throw e;
    } finally {
      release();
    }
  }
}

async function readCapped(res, maxBytes) {
  const chunks = [];
  let n = 0;
  for await (const c of res.body) {
    chunks.push(c);
    n += c.length;
    if (n >= maxBytes) { try { await res.body.cancel(); } catch { /* ignore */ } break; }
  }
  return Buffer.concat(chunks).subarray(0, maxBytes);
}

function decode(buf, ctype) {
  const head = buf.subarray(0, 1024).toString('latin1');
  const cs = /charset=["']?([\w-]+)/i.exec(ctype)?.[1] || /encoding=["']([\w-]+)["']/i.exec(head)?.[1] || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] || 'utf-8';
  try { return new TextDecoder(cs.toLowerCase(), { fatal: false }).decode(buf); } catch { return buf.toString('utf8'); }
}

// ------------------------------------------------------------------ robots.txt
const robots = new Map();
/** Parse robots.txt into the rules that apply to SambajBot (or *). */
export function parseRobots(txt) {
  const groups = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of String(txt || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const v = m[2].trim();
    if (k === 'user-agent') {
      if (!lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (cur && (k === 'allow' || k === 'disallow')) cur.rules.push([k === 'allow', v]);
    }
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== '*' && 'sambajbot'.includes(a)));
  const star = groups.filter((g) => g.agents.includes('*'));
  return (mine.length ? mine : star).flatMap((g) => g.rules);
}
function ruleMatches(pattern, path) {
  if (!pattern) return false;
  const rx = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$')}`);
  return rx.test(path);
}
/** Longest-match robots decision for a path. */
export function robotsAllows(rules, path) {
  let best = null;
  for (const [allow, pat] of rules) {
    if (!pat) continue;
    if (ruleMatches(pat, path) && (!best || pat.length > best[1].length || (pat.length === best[1].length && allow))) best = [allow, pat];
  }
  return best ? best[0] : true;
}
/** Whether robots.txt allows SambajBot to fetch this page (cached per origin per run). */
export async function allowed(url, deadline) {
  const u = new URL(url);
  let p = robots.get(u.origin);
  if (!p) {
    p = get(`${u.origin}/robots.txt`, { timeout: 6000, maxBytes: 512 * 1024, retries: 0, deadline, accept: 'text/plain' })
      .then((r) => parseRobots(r.text))
      .catch((e) => (e.status >= 400 && e.status < 500 ? [] : null)); // 4xx → no robots → allowed; network error → unknown → skip
    robots.set(u.origin, p);
  }
  const rules = await p;
  if (rules === null) return false;
  return robotsAllows(rules, u.pathname + u.search);
}

/** Bounded-concurrency map. */
export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}
