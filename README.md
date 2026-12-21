# sambaj-news-index

A free, open news search index — Persian first, plus international outlets and
fact-checkers — rebuilt every 15 minutes by GitHub Actions and used by the
[Sambaj](https://sambaj.ir) fact-checking service. Anyone may query it.

**What is stored:** per article, the headline, a short lead (≤ 400 characters, as
published in the outlet's feed or page description), URL, publication time, outlet,
language and source kind. Full articles stay on the publishers' sites; all rights
belong to them.

## Sources (all free and public)
- **RSS / Atom / news sitemaps** of hundreds of outlets (`sources/feeds.json`, validated
  weekly from `sources/candidates.txt` and the live IFCN signatory list by
  `src/discover.mjs`): Iranian agencies, newspapers and provincial outlets, diaspora
  and international Persian services, Afghan (Dari) and Tajik outlets, wires,
  broadsheets and broadcasters in en/ar/fr/de/es/ru/tr, and fact-checkers.
- **Google News** topic and search feeds (fa + en).
- **GDELT 2.0 GKG** 15-minute files: page titles of articles from known outlets, in
  Persian, or about Iran / Afghanistan / Tajikistan.
- **Wikipedia Current Events** portal (with its cited sources), 120-day backfill.
- Article pages are fetched (for a missing lead) only where `robots.txt` allows.

Each run re-checks every feed; a feed failing 12 runs in a row is retried every ~6 h
until it answers again (`health.json` on the data branch).

## Layout
- branch `main`: code, workflows, source lists.
- branch `data`: the index (single orphan commit, force-pushed each run).
- branch `pointer`: `HEAD.json` = `{ sha, updatedAt, N }` of the current `data` commit.

```
meta.json                 statistics + segment table {id, level, lo, hi, shards, n, minDay, maxDay}
outlets.json              { outletId: [name, nameFa, host, lang, kind] }   (GDELT/Google News outlets are "d:<domain>")
health.json               feed health and the last runs
docs/<b>.json.gz          [[id, url, title, lead, publishedAt, outlet, lang, kind], …]   ids b*1000 … b*1000+999
seg/<sid>/t<k>.json.gz    { term: postings }  k = fnv1a(term) % shards;  postings = base-36 id deltas, "*tf" when tf > 1
seg/<sid>/info.json.gz    per id: day*256 + lang*16 + kind   (days since 2020-01-01; see src/fmt.mjs)
```
Segments are LSM-style: a small `hot` segment is rebuilt each run; at 8,000 docs it is
sealed (L0); four neighbouring segments of a level merge into the next (up to L3), so
old files never change and each push is small. A query reads one small shard per
(segment, query-term shard) plus the doc buckets of its top hits — see `src/search.mjs`.
Text normalisation (Persian/Arabic letters, digits, ZWNJ, diacritics, light stemming)
is in `src/fmt.mjs`.

## Use
```
node src/query.mjs --remote "قیمت دلار" "dollar rate Tehran"
node src/query.mjs --remote --from=2026-12-01 --lang=fa --min-kind=outlet "زلزله"
```
