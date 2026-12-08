#!/usr/bin/env node
// Turns the NDJSON chunks written by the Batch File Downloader "Harvest" tab (Downloads/hhs-harvest/)
// into the static feed under data/. Never invents records: every output row comes from a harvested line.
//
//   node scripts/build-feed.mjs [--in ~/Downloads/hhs-harvest] [--out data] [--max-mb 45]
//                               [--text] [--text-dir /workspace/hhs-text-harvest/texts] [--short-id prefix|suffix|uuid] [--force]
//   --text-dir merges {id, text[, truncated]} ndjson files (text-*.ndjson) from the full-text harvest into the records' content
//
// Output (all JSON, each file < --max-mb so GitHub accepts it):
//   data/index.json            lightweight list of every record (or {parts:[...]} if it had to be split)
//   data/shards/manifest.json  list of shard files
//   data/shards/year/<yyyy>.json (or <yyyy>-02.json ...)   records with excerpt + "HHS summary"
//   data/text/<xx>.json + data/text/manifest.json          only with --text and only if full text was harvested
//   data/meta.json             counts, harvested_at, gaps reported by the harvester
import { createReadStream, existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, basename, resolve } from 'node:path';
import { homedir } from 'node:os';

const argv = process.argv.slice(2);
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def; };
const flag = name => argv.includes('--' + name);
const IN = resolve(opt('in', join(homedir(), 'Downloads', 'hhs-harvest')));
const OUT = resolve(opt('out', 'data'));
const MAX = Math.floor(parseFloat(opt('max-mb', '45')) * 1024 * 1024);
const SHORT = opt('short-id', 'prefix');
const SOURCE = 'https://transparency.hhs.gov';

export function shortIdOf(id, mode = 'prefix') {
  const hex = String(id).replace(/-/g, '').toLowerCase();
  if (mode === 'uuid') return id;
  if (mode === 'suffix') return hex.slice(-12);
  return hex.slice(0, 12);
}
export const pdfUrlOf = (id, fullPath) => `${SOURCE}/api/pdf?key=${encodeURIComponent(fullPath || `${id}/document`)}`;
export const docUrlOf = (id, mode = 'prefix') => `${SOURCE}/doc/${shortIdOf(id, mode)}`;

const clean = o => { for (const k of Object.keys(o)) if (o[k] === null || o[k] === undefined || o[k] === '') delete o[k]; return o; };
const num = v => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? undefined : Number(v));
const dateOf = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : undefined);
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'unknown';

export function toRows(rec, mode = 'prefix') {
  const id = rec.id;
  const date = dateOf(rec.documentDate);
  const base = {
    id, shortId: shortIdOf(id, mode), title: rec.documentTitle, date,
    agency: rec.agency, subAgency: rec.subAgency, pageCount: num(rec.pageCount),
    pdfUrl: pdfUrlOf(id, rec.full_path), docUrl: docUrlOf(id, mode)
  };
  const shard = Object.assign({}, base, {
    coverageStart: dateOf(rec.coverageStartDate), coverageEnd: dateOf(rec.coverageEndDate),
    excerpt: typeof rec.chunk === 'string' ? rec.chunk.replace(/\s+/g, ' ').trim().slice(0, 500) : undefined,
    hhsSummary: typeof rec.generalSummary === 'string' ? rec.generalSummary : undefined, // text written by HHS's own system; always show as "HHS summary"
    fileName: rec.originalFileName, fileType: rec.fileType,
    hasFullText: rec.content ? true : undefined
  });
  return { index: clean(base), shard: clean(shard) };
}

// Write rows as JSON arrays in files below maxBytes. Returns [{file, count, bytes}].
function writeParts(dir, stem, rows, maxBytes, wrap, alwaysNumber = false) {
  mkdirSync(dir, { recursive: true });
  const parts = []; let cur = []; let bytes = 2;
  const flush = () => {
    if (!cur.length) return;
    const n = parts.length + 1;
    const file = n === 1 && !alwaysNumber ? `${stem}.json` : `${stem}-${String(n).padStart(2, '0')}.json`;
    const text = JSON.stringify(wrap ? wrap(cur) : cur);
    writeFileSync(join(dir, file), text);
    parts.push({ file, count: cur.length, bytes: Buffer.byteLength(text) });
    cur = []; bytes = 2;
  };
  for (const r of rows) {
    const len = Buffer.byteLength(JSON.stringify(r)) + 1;
    if (cur.length && bytes + len > maxBytes * 0.97) flush();
    cur.push(r); bytes += len;
  }
  flush();
  return parts;
}

async function readRecords(dir) {
  if (!existsSync(dir)) throw new Error(`Input folder not found: ${dir}\nRun the Harvest tab first (files land in Downloads/hhs-harvest).`);
  let manifest = null;
  const mpath = join(dir, 'manifest.json');
  if (existsSync(mpath)) manifest = JSON.parse(readFileSync(mpath, 'utf8'));
  let files;
  if (manifest && Array.isArray(manifest.files) && manifest.files.length) files = manifest.files.map(f => basename(f.name));
  else files = readdirSync(dir).filter(f => /^records-\d+\.ndjson$/.test(f)).sort();
  // gap-fill chunks (gapfill-*.ndjson) and any records-*.ndjson the manifest does not list are read too; ids are deduped below
  const listed = new Set(files);
  for (const f of readdirSync(dir).filter(f => /^(records|gapfill)-\d+\.ndjson$/.test(f)).sort()) if (!listed.has(f)) { files.push(f); listed.add(f); }
  if (!files.length) throw new Error(`No records-*.ndjson files in ${dir}`);
  const byId = new Map(); const warnings = []; let lines = 0, bad = 0, dup = 0;
  for (const f of files) {
    const p = join(dir, f);
    if (!existsSync(p)) { warnings.push(`missing chunk file ${f}`); continue; }
    let n = 0;
    const rl = createInterface({ input: createReadStream(p, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      lines++;
      let r; try { r = JSON.parse(line); } catch { bad++; continue; }
      if (!r || typeof r.id !== 'string' || !r.id) { bad++; continue; }
      n++;
      if (byId.has(r.id)) dup++;
      byId.set(r.id, r);
    }
    const want = manifest && manifest.files.find(x => basename(x.name) === f);
    if (want && want.records !== n) warnings.push(`${f}: manifest says ${want.records} records, file has ${n}`);
  }
  let gapFill = null;
  const gpath = join(dir, 'gapfill-manifest.json');
  if (existsSync(gpath)) { try { gapFill = JSON.parse(readFileSync(gpath, 'utf8')); } catch { warnings.push('gapfill-manifest.json is not valid JSON'); } }
  return { byId, manifest, gapFill, warnings, stats: { files: files.length, lines, bad, dup } };
}

async function main() {
  const { byId, manifest, gapFill, warnings, stats } = await readRecords(IN);
  const TEXT_DIR = opt('text-dir', null);
  if (TEXT_DIR) {
    let merged = 0, empty = 0, truncated = 0, unknown = 0;
    for (const f of readdirSync(TEXT_DIR).filter(f => /^text-\d+\.ndjson$/.test(f)).sort()) {
      const rl = createInterface({ input: createReadStream(join(TEXT_DIR, f), { encoding: 'utf8' }), crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line.trim()) continue;
        let t; try { t = JSON.parse(line); } catch { continue; }
        const r = byId.get(t.id);
        if (!r) { unknown++; continue; }
        if (typeof t.text === 'string' && t.text.trim()) { r.content = t.text; merged++; if (t.truncated) { r.textTruncated = true; truncated++; } }
        else empty++;
      }
    }
    console.log(`text: merged ${merged}, empty ${empty}, truncated at HHS's 50,000-char cap ${truncated}, unknown ids ${unknown}`);
  }
  const recs = [...byId.values()];
  const rows = recs.map(r => toRows(r, SHORT));
  // newest first; undated last; id as tiebreaker (deterministic output)
  rows.sort((a, b) => (b.index.date || '').localeCompare(a.index.date || '') || a.index.id.localeCompare(b.index.id));

  // safety: don't replace a complete feed with a partial harvest
  const metaPath = join(OUT, 'meta.json');
  if (existsSync(metaPath) && !flag('force')) {
    try {
      const prev = JSON.parse(readFileSync(metaPath, 'utf8'));
      if (prev.counts && prev.counts.records > 0 && rows.length < prev.counts.records * 0.9) {
        throw new Error(`New harvest has ${rows.length} records but the current feed has ${prev.counts.records}. Re-run with --force if that is expected.`);
      }
    } catch (e) { if (/New harvest/.test(e.message)) throw e; }
  }

  mkdirSync(OUT, { recursive: true });
  const TEXT_ONLY = flag('text-only');
  let indexInfo = null; const shardList = []; const byYear = new Map();
  const generatedAt = new Date().toISOString();
  if (!TEXT_ONLY) {
  for (const sub of ['shards', 'index']) rmSync(join(OUT, sub), { recursive: true, force: true });

  // index: one file if it fits, else parts
  const indexRows = rows.map(r => r.index);
  const single = JSON.stringify({ schema: 1, generatedAt, count: indexRows.length, docs: indexRows });
  if (Buffer.byteLength(single) <= MAX) {
    writeFileSync(join(OUT, 'index.json'), single);
    indexInfo = { file: 'index.json', parts: 1, bytes: Buffer.byteLength(single) };
  } else {
    const parts = writeParts(join(OUT, 'index'), 'part', indexRows, MAX, a => ({ schema: 1, docs: a }), true);
    writeFileSync(join(OUT, 'index.json'), JSON.stringify({ schema: 1, generatedAt, count: indexRows.length, parts: parts.map(p => `index/${p.file}`) }));
    indexInfo = { file: 'index.json', parts: parts.length, bytes: parts.reduce((t, p) => t + p.bytes, 0) };
  }

  // year shards with excerpts and HHS summaries
  for (const r of rows) {
    const y = r.shard.date ? r.shard.date.slice(0, 4) : 'undated';
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push(r.shard);
  }
  for (const y of [...byYear.keys()].sort()) {
    for (const p of writeParts(join(OUT, 'shards', 'year'), y, byYear.get(y), MAX, a => ({ schema: 1, year: y, docs: a }))) {
      shardList.push({ file: `shards/year/${p.file}`, year: y, count: p.count, bytes: p.bytes });
    }
  }
  writeFileSync(join(OUT, 'shards', 'manifest.json'), JSON.stringify({ schema: 1, generatedAt, shards: shardList }));

  }

  // optional full-text shards, bucketed by the first 2 hex chars of the id
  let textInfo = null;
  const withText = recs.filter(r => typeof r.content === 'string' && r.content.length);
  rmSync(join(OUT, 'text'), { recursive: true, force: true });
  if (flag('text') && withText.length) {
    const buckets = new Map();
    const onlyBuckets = opt('text-buckets', null) ? new Set(readFileSync(opt('text-buckets'), 'utf8').split(/\s+/).filter(Boolean)) : null;
    for (const r of withText) { const k = r.id.slice(0, 2).toLowerCase(); if (onlyBuckets && !onlyBuckets.has(k)) continue; if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(r); }
    const files = {}; let total = 0;
    for (const k of [...buckets.keys()].sort()) {
      const arr = buckets.get(k).sort((a, b) => a.id.localeCompare(b.id)).map(r => (r.textTruncated ? { id: r.id, text: r.content, truncated: true } : { id: r.id, text: r.content }));
      files[k] = writeParts(join(OUT, 'text'), k, arr, MAX, a => ({ schema: 1, texts: a })).map(p => { total += p.bytes; return `text/${p.file}`; });
    }
    writeFileSync(join(OUT, 'text', 'manifest.json'), JSON.stringify({ schema: 1, generatedAt, bucket: 'first 2 hex chars of id', files }));
    let docsOut = 0, truncOut = 0; for (const arr of buckets.values()) for (const r of arr) { docsOut++; if (r.textTruncated) truncOut++; }
    textInfo = { docs: docsOut, truncated: truncOut, bytes: total, files: Object.values(files).flat().length, buckets: Object.keys(files).length };
    if (total > 2500 * 1024 * 1024) warnings.push(`full text totals ${(total / 1048576).toFixed(0)} MB; GitHub repos should stay well under 1 GB. Consider --text only for selected data or store text outside git.`);
  }

  const tally = f => { const m = {}; for (const r of rows) { const k = f(r.index); if (k) m[k] = (m[k] || 0) + 1; } return Object.entries(m).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })); };
  const dates = rows.map(r => r.index.date).filter(Boolean).sort();
  const harvestedAt = (manifest && (manifest.finishedAt || manifest.updatedAt)) || recs.map(r => r.harvestedAt).filter(Boolean).sort().pop() || null;
  const meta = {
    schema: 1, source: SOURCE, generatedAt, harvested_at: harvestedAt,
    note: 'Unofficial index of public records published by HHS at transparency.hhs.gov. Not affiliated with HHS. "HHS summary" text was written by HHS; it is not ours.',
    labels: { generalSummary: 'HHS summary' },
    counts: { records: rows.length, dated: dates.length, undated: rows.length - dates.length, withFullText: textInfo ? textInfo.docs : 0, textTruncated: textInfo ? textInfo.truncated : 0, pages: rows.reduce((t, r) => t + (r.index.pageCount || 0), 0) },
    dateRange: dates.length ? { oldest: dates[0], newest: dates[dates.length - 1] } : null,
    agencies: tally(r => r.agency), subAgencies: tally(r => (r.agency && r.subAgency ? `${r.agency} / ${r.subAgency}` : null)),
    years: [...byYear.keys()].sort().map(y => ({ year: y, count: byYear.get(y).length })),
    files: { index: indexInfo, shards: shardList.length, text: textInfo },
    shortIdMode: SHORT,
    coverage: (() => { const exp = manifest && (manifest.expectedTotal || manifest.expectedFromFacets); return exp ? { expectedTotal: exp, records: rows.length, percent: Math.round(rows.length / exp * 10000) / 100 } : null; })(),
    gapFill: gapFill ? { note: gapFill.note, at: gapFill.at, files: gapFill.files, ranges: (gapFill.ranges || []).length, remaining: gapFill.remaining || [] } : null,
    harvester: manifest ? { tool: manifest.tool, status: manifest.status, expectedTotal: manifest.expectedTotal, expectedFromFacets: manifest.expectedFromFacets, uniqueSeen: manifest.uniqueSeen, fullText: manifest.fullText, gaps: manifest.gaps || [] } : null,
    input: stats, warnings
  };
  if (TEXT_ONLY) {
    // partial full-text publish: keep index and shards as they are; only text/ and the text counts in meta.json change
    const prev = JSON.parse(readFileSync(metaPath, 'utf8'));
    prev.generatedAt = generatedAt;
    prev.textUpdatedAt = generatedAt;
    prev.counts.withFullText = textInfo ? textInfo.docs : 0;
    prev.counts.textTruncated = textInfo ? textInfo.truncated : 0;
    prev.files.text = textInfo;
    prev.textHarvest = opt('text-status', null) ? JSON.parse(opt('text-status')) : prev.textHarvest || null;
    writeFileSync(metaPath, JSON.stringify(prev, null, 1));
    console.log(`text-only: withFullText ${textInfo ? textInfo.docs : 0} | text files ${textInfo ? textInfo.files : 0} | ${(textInfo ? textInfo.bytes / 1048576 : 0).toFixed(1)} MB`);
    return;
  }
  writeFileSync(metaPath, JSON.stringify(meta, null, 1));
  const size = (function sum(d) { let t = 0; for (const f of readdirSync(d, { withFileTypes: true })) t += f.isDirectory() ? sum(join(d, f.name)) : statSync(join(d, f.name)).size; return t; })(OUT);
  console.log(`records ${rows.length} | index ${indexInfo.parts} file(s) | year shards ${shardList.length} | full text ${textInfo ? textInfo.docs : 0} | output ${(size / 1048576).toFixed(1)} MB`);
  if (stats.bad || stats.dup) console.log(`skipped ${stats.bad} bad line(s), ${stats.dup} duplicate id(s)`);
  for (const w of warnings) console.warn('warning:', w);
  if (meta.coverage) console.log(`coverage ${meta.coverage.records} of ${meta.coverage.expectedTotal} (${meta.coverage.percent}%)`);
  if (meta.harvester && meta.harvester.gaps.length && !meta.gapFill) console.warn(`warning: harvester reported ${meta.harvester.gaps.length} gap(s); see data/meta.json`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exit(1); });
