# sambaj-news-index

Data only: a rolling, searchable index of public news headlines used by the
[Sambaj](https://sambaj.ir) news-verification service. Rebuilt every 30 minutes
from the outlets' own public RSS feeds and news sitemaps.

Each record is a headline, a short lead (at most ~320 characters, as published in
the outlet's feed or page description), the article URL, the publication time and
the outlet. Full articles stay on the publishers' sites; all rights belong to them.

Layout: `meta.json` (index statistics, outlets, last crawl status),
`docs/b<N>.json` (records: `[id, url, title, lead, publishedAt, outlet, lang, length]`),
`terms/t<NN>.json` (BM25 postings by term hash). Window: 60 days.
History is not kept: each update replaces the previous snapshot.
