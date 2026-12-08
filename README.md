# hhs-transparency-data

Static data feed for **HHS Files**, an *unofficial* searchable index of the records HHS publishes at
https://transparency.hhs.gov/. This repo holds data and one build script only. It is not affiliated with or
endorsed by HHS. Always verify against the original record on HHS's site.

- Every row comes from HHS's own public API as returned to a normal browser tab. Nothing is invented or rewritten.
- HHS's `generalSummary` field is published here as **`hhsSummary`** and must be shown as "HHS summary".
  It was written by HHS's system, not by us.
- Redactions are HHS's. This repo does not attempt to unredact anything.
- HHS's robots.txt carries `Content-Signal: search=yes, ai-train=no`. Treat this data as an index for search and reference. Do not use it to train models.
- PDFs are **not** mirrored. Rows link to HHS (`pdfUrl`, `docUrl`).

## How the data is refreshed (important)

transparency.hhs.gov sits behind Cloudflare, which blocks scripts, curl and GitHub-hosted runners.
So **there is no GitHub Action that fetches from HHS**. Refreshes run from a real browser tab:

1. Load the **Batch File Downloader v1.2** Chrome extension (unpacked) in a browser that can open transparency.hhs.gov.
2. Open https://transparency.hhs.gov/ in a tab, open the extension, go to **Harvest**, click **Start**.
   (Start opens the tab itself if none is open.) If Cloudflare shows a challenge, finish it yourself in the tab, then click **Resume**.
3. The harvest writes `Downloads/hhs-harvest/records-00001.ndjson`, `records-00002.ndjson`, ... and `manifest.json`.
   Optional gap-fill files (`gapfill-00001.ndjson`, ... plus `gapfill-manifest.json`) in the same folder are read too; ids are deduped. `meta.json` then reports `coverage` and `gapFill.remaining`.
4. In this repo run `node scripts/build-feed.mjs` (reads `~/Downloads/hhs-harvest` by default), review `data/meta.json`, commit and push.

Options: `--in <dir>`, `--out <dir>` (default `data`), `--max-mb 45` (split any file above this size),
`--text` (also write full-text shards if the harvest included full text), `--short-id prefix|suffix|uuid`, `--force`.
The script refuses to replace a feed with a harvest that has fewer than 90% of the current records unless you pass `--force`.

## Feed layout

Base URL: `https://raw.githubusercontent.com/krennic212/hhs-transparency-data/main`

| File | What it is |
|---|---|
| `data/meta.json` | `generatedAt`, `harvested_at`, counts (records, dated, undated, withFullText, pages), date range, agencies, subAgencies, years, harvester gaps, warnings |
| `data/index.json` | `{schema, generatedAt, count, docs:[...]}`, a lightweight row per record. If it would pass `--max-mb` it is `{schema, generatedAt, count, parts:["index/part-01.json", ...]}` instead and each part is `{schema, docs:[...]}` |
| `data/shards/manifest.json` | `{shards:[{file, year, count, bytes}]}` |
| `data/shards/year/<yyyy>.json` | `{schema, year, docs:[...]}` with the extra fields below. Large years split into `<yyyy>-02.json`, ...; `undated.json` holds records with no date |
| `data/text/manifest.json`, `data/text/<xx>.json` | Only built with `--text` and only when the harvest included full text. `<xx>` = first 2 hex chars of the id; each file is `{texts:[{id, text}]}` |

Index row: `id` (uuid), `shortId`, `title`, `date` (YYYY-MM-DD), `agency`, `subAgency`, `pageCount`, `pdfUrl`, `docUrl`. Empty fields are omitted.
Shard row: the index fields plus `coverageStart`, `coverageEnd`, `excerpt` (HHS search excerpt, up to 500 chars), `hhsSummary`, `fileName`, `fileType`, `hasFullText`.

`pdfUrl` is `https://transparency.hhs.gov/api/pdf?key=<uuid>%2Fdocument` (the document's `full_path`, URL-encoded). `docUrl` is `https://transparency.hhs.gov/doc/<shortId>`.

### Unverified assumption: `shortId`

HHS's own `/doc/<id>` pages use a 12-hex short id (`/api/documents/resolve/<12hex>` maps it to the uuid). How HHS derives it is **not verified**.
`build-feed.mjs` defaults to the first 12 hex characters of the uuid (`--short-id prefix`). If that is wrong, rebuild with `--short-id suffix` or `--short-id uuid`
after checking one record at transparency.hhs.gov. `id`, `pdfUrl` and the data itself do not depend on it.

## Full text

Full text is optional (the Harvest tab's "Full text" box, one extra request per record). Whole-corpus text is likely several GB, which is too much for git.
Use it for selected agencies or keep it outside the repo. The default feed is metadata, excerpts and HHS summaries.

## Tests

`npm test` (Node 20+, no dependencies). Tests use a synthetic input generated at test time and never write to `data/`.
