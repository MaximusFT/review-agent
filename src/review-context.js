'use strict';

const { parsePatch, formatPatch } = require('diff');
const crypto = require('node:crypto');

const MAX_BATCH_FILES = 20;
const MAX_BATCH_BYTES = 160000;
const MAX_BATCHES = 16;
const MAX_FILE_BYTES = 3000000;
const MAX_DOWNLOAD_BYTES = 12000000;

function safeResolved(value) {
  if (typeof value !== 'string') return value;
  try { const url = new URL(value); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; return url.toString(); }
  catch { return value; }
}

function lockPackages(document) {
  if (document.packages && typeof document.packages === 'object') return document.packages;
  const packages = {};
  const visit = (dependencies, prefix = '') => {
    for (const [name, dependency] of Object.entries(dependencies || {})) {
      const location = `${prefix}node_modules/${name}`;
      const { dependencies: children, ...fields } = dependency;
      packages[location] = fields;
      visit(children, `${location}/`);
    }
  };
  visit(document.dependencies);
  return packages;
}

function summarizeLockfile(filename, beforeText, afterText) {
  const before = beforeText ? JSON.parse(beforeText) : {};
  const after = afterText ? JSON.parse(afterText) : {};
  const previous = lockPackages(before);
  const current = lockPackages(after);
  const clean = record => record ? { ...record, ...(typeof record.resolved === 'string' ? {
    resolved: safeResolved(record.resolved), resolvedFingerprint: crypto.createHash('sha256').update(record.resolved).digest('hex'),
  } : {}) } : null;
  const changes = [];
  for (const location of [...new Set([...Object.keys(previous), ...Object.keys(current)])].sort()) {
    const oldValue = clean(previous[location]);
    const newValue = clean(current[location]);
    if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) changes.push(JSON.stringify({ package: location || '(root)', before: oldValue, after: newValue }));
  }
  const metadata = document => Object.fromEntries(Object.entries(document).filter(([key]) => !['packages', 'dependencies'].includes(key)));
  if (JSON.stringify(metadata(before)) !== JSON.stringify(metadata(after))) changes.unshift(JSON.stringify({ lockMetadata: { before: metadata(before), after: metadata(after) } }));
  const units = [];
  let rows = [];
  let bytes = 0;
  for (const change of changes) {
    if (Buffer.byteLength(change) > 50000) throw new Error('One dependency record is too large to summarize safely.');
    if (rows.length && bytes + Buffer.byteLength(change) > 50000) { units.push(rows); rows = []; bytes = 0; }
    rows.push(change); bytes += Buffer.byteLength(change);
  }
  if (rows.length) units.push(rows);
  if (!units.length) units.push(['No semantic package or root metadata changes were found; differences are formatting only.']);
  return units.map((contextEvidence, index) => ({ filename, patch: '', content: null, contextKind: 'dependency-summary',
    contextSummary: contextEvidence.join('\n'), contextEvidence, chunkIndex: index + 1, chunkCount: units.length,
    contextNote: 'Deterministic comparison of npm lockfile package records and root metadata, not a full-text code review. Resolved URL credentials/query fragments are removed. General comments only.' }));
}

function splitHunks(patch) {
  const parsed = parsePatch(`--- a/file\n+++ b/file\n${patch.endsWith('\n') ? patch : `${patch}\n`}`)[0];
  if (!parsed?.hunks?.length) throw new Error('No usable unified diff hunks were supplied.');
  const parts = [];
  for (const hunk of parsed.hunks) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    let startOld = oldLine;
    let startNew = newLine;
    let lines = [];
    let bytes = 0;
    const flush = () => {
      if (lines.some(line => line.startsWith('+') || line.startsWith('-'))) parts.push({ oldStart: startOld, oldLines: oldLine - startOld, newStart: startNew, newLines: newLine - startNew, lines });
      lines = []; bytes = 0; startOld = oldLine; startNew = newLine;
    };
    for (const line of hunk.lines) {
      if (Buffer.byteLength(line) > 40000) throw new Error('A single changed line exceeds the safe context-unit limit.');
      if (lines.length && (lines.length >= 180 || bytes + Buffer.byteLength(line) > 40000)) flush();
      lines.push(line); bytes += Buffer.byteLength(line);
      if (line.startsWith(' ') || line.startsWith('-')) oldLine += 1;
      if (line.startsWith(' ') || line.startsWith('+')) newLine += 1;
    }
    flush();
  }
  return { parsed, parts };
}

function sourceUnits(file, content) {
  if (!file.patch) throw new Error('GitHub did not supply the changed lines for this source file.');
  const { parsed, parts } = splitHunks(file.patch);
  if (!parts.length) return [];
  if (Buffer.byteLength(file.patch) + Buffer.byteLength(content || '') < 70000) return [{ ...file, content, contentStartLine: 1, contextKind: 'full-source' }];
  const source = content?.split('\n') || [];
  return parts.map((hunk, index) => {
    let start = Math.max(0, hunk.newStart - 41);
    const changeEnd = Math.max(0, hunk.newStart - 1) + hunk.newLines;
    let end = Math.min(source.length, changeEnd + 40);
    while (end > start && Buffer.byteLength(source.slice(start, end).join('\n')) > 60000) {
      if (start < hunk.newStart - 1) start += 1;
      else if (end > changeEnd) end -= 1;
      else throw new Error('Changed source cannot fit in a bounded context unit.');
    }
    return { ...file, content: content === null ? null : source.slice(start, end).join('\n'), contentStartLine: start + 1,
      patch: formatPatch({ ...parsed, hunks: [hunk] }), contextKind: 'source-fragment', chunkIndex: index + 1, chunkCount: parts.length,
      contextNote: 'This fragment preserves original diff line numbers. Source line numbering starts at contentStartLine. Other fragments are reviewed separately; do not claim cross-fragment behavior is verified.' };
  });
}

function prepareReviewContext(files, rules, read, options = {}) {
  const units = [];
  const coverage = { selectedFiles: 0, reviewedFiles: [], ignoredFiles: [], uncovered: [], requestCount: 0 };
  let downloaded = 0;
  const content = (file, ref) => {
    const source = read(file.filename, ref);
    if (source.size > MAX_FILE_BYTES) throw new Error(`File is ${source.size} bytes; the safe download limit is ${MAX_FILE_BYTES}.`);
    if (source.encoding !== 'base64' || typeof source.content !== 'string') throw new Error('Usable text source is unavailable.');
    const value = Buffer.from(source.content, 'base64').toString('utf8');
    if (Buffer.byteLength(value) > MAX_FILE_BYTES) throw new Error(`Decoded file exceeds the ${MAX_FILE_BYTES}-byte safe download limit.`);
    downloaded += Buffer.byteLength(value);
    if (downloaded > MAX_DOWNLOAD_BYTES) throw new Error('The review source download budget was reached.');
    if (value.includes('\0')) throw new Error('Binary content is not sent to the code reviewer.');
    return value;
  };
  for (const file of files) {
    if (rules.ignoreFiles.some(pattern => new RegExp(pattern, 'i').test(file.filename))) { coverage.ignoredFiles.push(file.filename); continue; }
    coverage.selectedFiles += 1;
    if (/(^|\/)(\.env(?:\..*)?|\.npmrc|id_rsa|id_ed25519)$|\.(pem|key|p12|pfx)$/i.test(file.filename)) {
      coverage.uncovered.push({ file: file.filename, reason: 'Potentially sensitive path; no content was read or sent.' }); continue;
    }
    try {
      const after = file.status === 'removed' ? null : content(file, options.headSha);
      const isLock = /(^|\/)(package-lock|npm-shrinkwrap)\.json$/.test(file.filename);
      let prepared;
      if (isLock && (Buffer.byteLength(after || '') > 70000 || !file.patch)) {
        if (!options.baseSha && file.status !== 'added') throw new Error('A base commit is required for a complete lockfile dependency comparison.');
        const before = file.status === 'added' ? null : content(file, options.baseSha);
        try { prepared = summarizeLockfile(file.filename, before, after); }
        catch (error) { throw new Error(error instanceof SyntaxError ? 'Lockfile is not valid JSON; no dependency comparison was produced.' : error.message); }
      } else prepared = sourceUnits(file, after);
      units.push(...prepared);
      coverage.reviewedFiles.push({ file: file.filename, kind: prepared[0]?.contextKind || 'no-changes', units: prepared.length });
    } catch (error) { coverage.uncovered.push({ file: file.filename, reason: error.message }); }
  }
  return { files: units, coverage };
}

function planContextBatches(files, requestBytes = entries => Buffer.byteLength(JSON.stringify(entries))) {
  const batches = [];
  const uncovered = [];
  let batch = [];
  for (const file of files) {
    if (requestBytes([file]) > MAX_BATCH_BYTES) {
      uncovered.push({ file: file.filename, reason: 'One context unit exceeds the batch budget.' });
      continue;
    }
    if (batch.length && (batch.length >= MAX_BATCH_FILES || requestBytes([...batch, file]) > MAX_BATCH_BYTES)) {
      batches.push(batch);
      batch = [];
    }
    batch.push(file);
  }
  if (batch.length) batches.push(batch);
  if (batches.length > MAX_BATCHES) {
    for (const batch of batches.splice(MAX_BATCHES)) uncovered.push(...batch.map(file => ({ file: file.filename, reason: 'The per-review batch budget was reached.' })));
  }
  return { batches, uncovered };
}

module.exports = { MAX_BATCH_BYTES, MAX_BATCH_FILES, planContextBatches, prepareReviewContext, sourceUnits, summarizeLockfile };