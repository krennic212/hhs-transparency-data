// Uses a tiny SYNTHETIC input generated at test time. It is never written into data/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { shortIdOf, pdfUrlOf, docUrlOf, toRows } from '../scripts/build-feed.mjs';

const rec = (n, extra = {}) => Object.assign({
  id: `${String(n).padStart(8, '0')}-1111-4222-8333-${String(n).padStart(12, '0')}`,
  documentTitle: `Test doc ${n}`, pageCount: n, agency: 'Test Agency (TA)', subAgency: n % 2 ? 'Odd' : 'Even',
  generalSummary: `summary ${n}`, documentDate: n === 3 ? null : `20${10 + n}-01-02`, chunk: ` excerpt   ${n}\n`
}, extra);

function run(records, extraArgs = [], manifest = null) {
  const dir = mkdtempSync(join(tmpdir(), 'hhs-test-')); const out = join(dir, 'out');
  writeFileSync(join(dir, 'records-00001.ndjson'), records.map(r => JSON.stringify(r)).join('\n') + '\nnot json\n');
  if (manifest) writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  const r = spawnSync('node', ['scripts/build-feed.mjs', '--in', dir, '--out', out, ...extraArgs], { encoding: 'utf8' });
  return { r, out };
}

test('url helpers', () => {
  assert.equal(shortIdOf('aaaabbbb-cccc-dddd-eeee-ffff00001111'), 'aaaabbbbcccc');
  assert.equal(shortIdOf('aaaabbbb-cccc-dddd-eeee-ffff00001111', 'suffix'), 'ffff00001111');
  assert.equal(pdfUrlOf('x', 'x/document'), 'https://transparency.hhs.gov/api/pdf?key=x%2Fdocument');
  assert.equal(docUrlOf('aaaabbbb-cccc-dddd-eeee-ffff00001111', 'uuid'), 'https://transparency.hhs.gov/doc/aaaabbbb-cccc-dddd-eeee-ffff00001111');
});

test('row shapes drop empty fields and keep the HHS summary labelled', () => {
  const { index, shard } = toRows(rec(1));
  assert.deepEqual(Object.keys(index).sort(), ['agency', 'date', 'docUrl', 'id', 'pageCount', 'pdfUrl', 'shortId', 'subAgency', 'title']);
  assert.equal(shard.hhsSummary, 'summary 1');
  assert.equal(shard.excerpt, 'excerpt 1');
  assert.equal(toRows(rec(3)).index.date, undefined);
});

test('build: counts, dedupe, bad lines, undated shard, meta', () => {
  const { r, out } = run([rec(1), rec(2), rec(3), rec(2)]);
  assert.equal(r.status, 0, r.stderr);
  const meta = JSON.parse(readFileSync(join(out, 'meta.json'), 'utf8'));
  assert.equal(meta.counts.records, 3);
  assert.equal(meta.counts.undated, 1);
  assert.equal(meta.input.bad, 1);
  assert.equal(meta.input.dup, 1);
  assert.ok(existsSync(join(out, 'shards', 'year', 'undated.json')));
  const idx = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'));
  assert.equal(idx.docs.length, 3);
  assert.equal(idx.docs[0].date >= idx.docs[1].date, true); // newest first
  assert.equal(idx.docs[2].date, undefined);                // undated last
  assert.equal(meta.labels.generalSummary, 'HHS summary');
});

test('build: splits files above --max-mb and writes text shards only with --text', () => {
  const many = Array.from({ length: 400 }, (_, i) => rec(i + 1000, { content: 'x'.repeat(2000) }));
  const a = run(many, ['--max-mb', '0.05']);
  assert.equal(a.r.status, 0, a.r.stderr);
  const idx = JSON.parse(readFileSync(join(a.out, 'index.json'), 'utf8'));
  assert.ok(idx.parts && idx.parts.length > 1);
  assert.equal(existsSync(join(a.out, 'text')), false);
  const b = run(many, ['--max-mb', '0.5', '--text']);
  assert.ok(existsSync(join(b.out, 'text', 'manifest.json')));
});

test('build: fails clearly when the input folder is missing', () => {
  const r = spawnSync('node', ['scripts/build-feed.mjs', '--in', '/nonexistent-hhs', '--out', '/tmp/x-hhs-out'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Input folder not found/);
});
