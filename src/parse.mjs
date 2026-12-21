/** Feed / page parsing helpers (regex-based, dependency-free, tolerant of broken XML). */

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', zwnj: '\u200c', rlm: '', lrm: '', hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
export function decodeEntities(s) {
  let out = String(s || '');
  for (let i = 0; i < 2 && /&[#a-z0-9]+;/i.test(out); i++) {
    out = out
      .replace(/&#x([0-9a-f]+);/gi, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return m; } })
      .replace(/&#(\d+);/g, (m, d) => { try { return String.fromCodePoint(Number(d)); } catch { return m; } })
      .replace(/&([a-z]+);/gi, (m, n) => (n.toLowerCase() in ENT ? ENT[n.toLowerCase()] : m));
  }
  return out;
}
const cdata = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
export function stripTags(s) {
  let t = cdata(s);
  if (/&lt;[a-z/!]/i.test(t)) t = decodeEntities(t); // escaped HTML inside the feed
  return decodeEntities(t.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function tag(block, names) {
  for (const n of names) {
    const rx = new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${n}>`, 'i');
    const m = rx.exec(block);
    if (m && m[1].trim()) return m[1];
  }
  return '';
}
function attr(block, tagName, attrName, where = null) {
  const rx = new RegExp(`<${tagName}\\b([^>]*)\\/?>`, 'gi');
  for (const m of block.matchAll(rx)) {
    if (where && !where.test(m[1])) continue;
    const a = new RegExp(`${attrName}\\s*=\\s*["']([^"']+)["']`, 'i').exec(m[1]);
    if (a) return decodeEntities(a[1]);
  }
  return '';
}
export const iso = (v) => {
  if (!v) return null;
  let s = String(v).trim();
  // Persian/Arabic digits in dates
  s = s.replace(/[۰-۹]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString();
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(s);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])).toISOString();
  return null;
};

/**
 * Parse RSS 2.0 / RSS 1.0 (RDF) / Atom / sitemap (incl. Google News sitemaps) XML.
 * @returns {{title:string,url:string,lead:string,publishedAt:string|null,sourceUrl:string,sourceName:string}[]}
 */
export function parseFeed(xml) {
  const out = [];
  const blocks = [...String(xml).matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)].map((m) => m[0]);
  for (const b of blocks) {
    const title = stripTags(tag(b, ['title']));
    let url = stripTags(tag(b, ['link']));
    if (!/^https?:/.test(url)) url = attr(b, 'link', 'href', /rel\s*=\s*["']alternate/i) || attr(b, 'link', 'href', /^(?![\s\S]*rel\s*=)/i) || attr(b, 'link', 'href') || '';
    if (!/^https?:/.test(url)) { const g = stripTags(tag(b, ['guid', 'id'])); if (/^https?:/.test(g)) url = g; }
    if (!/^https?:/.test(url)) { const a = attr(b, 'item', 'rdf:about'); if (/^https?:/.test(a)) url = a; }
    const lead = stripTags(tag(b, ['description', 'summary', 'content:encoded', 'content', 'dc:description', 'media:description']));
    const publishedAt = iso(stripTags(tag(b, ['pubDate', 'dc:date', 'published', 'updated', 'a10:updated', 'prism:publicationDate'])));
    const sourceUrl = attr(b, 'source', 'url');
    const sourceName = stripTags(tag(b, ['source']));
    if (title && url) out.push({ title, url: url.trim(), lead, publishedAt, sourceUrl, sourceName });
  }
  if (!blocks.length && /<urlset/i.test(xml)) {
    for (const m of String(xml).matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
      const b = m[1];
      const url = stripTags(tag(b, ['loc']));
      const title = stripTags(tag(b, ['news:title', 'image:title']));
      const publishedAt = iso(stripTags(tag(b, ['news:publication_date', 'lastmod'])));
      if (url && title) out.push({ title, url, lead: '', publishedAt, sourceUrl: '', sourceName: '' });
    }
  }
  return out;
}

/** og:description / description / twitter:description of an HTML page. */
export function metaDescription(html) {
  const h = String(html).slice(0, 300000);
  for (const name of ['og:description', 'description', 'twitter:description']) {
    const n = name.replace(':', '\\:');
    const m = new RegExp(`<meta[^>]+(?:property|name)=["']${n}["'][^>]*content=["']([^"']{20,})["']`, 'i').exec(h) ||
      new RegExp(`<meta[^>]+content=["']([^"']{20,})["'][^>]*(?:property|name)=["']${n}["']`, 'i').exec(h);
    if (m) return stripTags(m[1]);
  }
  return '';
}

/** Feed links advertised by an HTML page (<link rel=alternate type=rss/atom>). */
export function feedLinks(html, base) {
  const out = [];
  for (const m of String(html).slice(0, 400000).matchAll(/<link\b[^>]*>/gi)) {
    const t = m[0];
    if (!/rel=["'][^"']*alternate/i.test(t) || !/type=["']application\/(rss|atom|rdf)\+xml/i.test(t)) continue;
    const h = /href=["']([^"']+)["']/i.exec(t)?.[1];
    if (!h) continue;
    try { out.push(new URL(decodeEntities(h), base).href); } catch { /* ignore */ }
  }
  return [...new Set(out)].filter((u) => !/comments|\/comment|wp-json|oembed/i.test(u));
}

/** Clean a lead: no HTML, not a repeat of the title, capped at `max` chars on a word boundary. */
export function cleanLead(lead, title, max = 400) {
  let l = String(lead || '').replace(/\s+/g, ' ').trim();
  if (!l) return '';
  const nt = String(title || '').replace(/\s+/g, ' ').trim();
  if (nt && l.startsWith(nt)) l = l.slice(nt.length).replace(/^[\s\-–—:|.]+/, '');
  l = l.replace(/\s*(The post .* appeared first on .*|Continue reading.*|Read more.*|ادامه (مطلب|خبر).*)$/i, '').trim();
  if (l.length < 25) return '';
  return l.length > max ? `${l.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : l;
}

/** Strip a trailing " - Outlet" / " | Outlet" suffix (short, at most 6 words). */
export function stripSiteSuffix(title) {
  const t = String(title || '').trim();
  const m = /^(.{15,}?)\s+[-–—|]\s+([^-–—|]{2,50})$/.exec(t);
  if (m && m[2].split(/\s+/).length <= 6) return m[1].trim();
  return t;
}

/** Minimal ZIP reader: first file of an archive (GDELT exports are single-file zips). */
export async function unzipFirst(buf) {
  const { inflateRawSync } = await import('node:zlib');
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('zip: no end of central directory');
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(cdOff) !== 0x02014b50) throw new Error('zip: bad central directory');
  const method = buf.readUInt16LE(cdOff + 10);
  const csize = buf.readUInt32LE(cdOff + 20);
  const lho = buf.readUInt32LE(cdOff + 42);
  if (buf.readUInt32LE(lho) !== 0x04034b50) throw new Error('zip: bad local header');
  const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
  const data = buf.subarray(start, start + csize);
  return method === 0 ? data : inflateRawSync(data);
}
