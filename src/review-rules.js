'use strict';

const crypto = require('node:crypto');
const safeRegex = require('safe-regex2');

const TYPES = ['added', 'removed', 'removed-symbol', 'removed-without-replacement', 'large-diff'];

function expression(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > 500) throw new Error(`${field} must be a nonempty regex of at most 500 characters`);
  const regex = new RegExp(value, 'i');
  if (!safeRegex(regex)) throw new Error(`${field} contains unsafe repetition`);
  return regex;
}

function validateRules(document) {
  if (document && document.personalInstructions !== undefined &&
    (typeof document.personalInstructions !== 'string' || document.personalInstructions.length > 12000)) {
    throw new Error('Personal review instructions must be text of at most 12000 characters');
  }
  if (!document || document.version !== 1 || !Array.isArray(document.rules) || document.rules.length > 100) {
    throw new Error('Rules require version 1 and an array of at most 100 rules');
  }
  if (!Array.isArray(document.ignoreFiles) || document.ignoreFiles.length > 30) throw new Error('ignoreFiles must be an array of at most 30 patterns');
  document.ignoreFiles.forEach(pattern => expression(pattern, 'ignoreFiles'));
  const ids = new Set();
  for (const rule of document.rules) {
    if (!rule || typeof rule.id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(rule.id) || ids.has(rule.id)) throw new Error('Each rule needs a unique lowercase id');
    ids.add(rule.id);
    if (typeof rule.enabled !== 'boolean' || !TYPES.includes(rule.type)) throw new Error(`${rule.id}: invalid enabled flag or type`);
    if (!['high', 'medium', 'low'].includes(rule.severity)) throw new Error(`${rule.id}: invalid severity`);
    for (const field of ['name', 'category', 'message', 'comment']) {
      if (typeof rule[field] !== 'string' || !rule[field].trim() || rule[field].length > 4000) throw new Error(`${rule.id}: ${field} must be nonempty text of at most 4000 characters`);
    }
    expression(rule.filePattern, 'filePattern');
    if (rule.excludeFiles) expression(rule.excludeFiles, 'excludeFiles');
    if (rule.ignorePattern) expression(rule.ignorePattern, 'ignorePattern');
    if (rule.type !== 'large-diff') expression(rule.pattern, 'pattern');
    else if (![rule.fileThreshold, rule.lineThreshold].every(value => Number.isInteger(value) && value > 0)) throw new Error(`${rule.id}: thresholds must be positive integers`);
  }
  return document;
}

function rulesRevision(document) {
  return crypto.createHash('sha256').update(JSON.stringify(validateRules(document))).digest('hex').slice(0, 16);
}

function patchEntries(patch, side) {
  const entries = [];
  let lineNumber = null;
  for (const line of String(patch || '').split('\n')) {
    const header = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) { lineNumber = Number(header[1]); continue; }
    if (lineNumber === null) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      if (side === 'added') entries.push({ text: line.slice(1).slice(0, 10000), line: lineNumber });
      lineNumber += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      if (side === 'removed') entries.push({ text: line.slice(1).slice(0, 10000) });
    } else if (line.startsWith(' ') || line === '') lineNumber += 1;
  }
  return entries;
}

function analyzeWithRules(files, document) {
  validateRules(document);
  const ignored = document.ignoreFiles.map(pattern => expression(pattern, 'ignoreFiles'));
  const findings = [];
  const metrics = {
    totalFiles: files.length,
    totalAdditions: files.reduce((total, file) => total + (file.additions || 0), 0),
    totalDeletions: files.reduce((total, file) => total + (file.deletions || 0), 0),
  };
  for (const rule of document.rules.filter(entry => entry.enabled)) {
    if (rule.type === 'large-diff') {
      if (metrics.totalFiles >= rule.fileThreshold || metrics.totalAdditions + metrics.totalDeletions >= rule.lineThreshold) {
        findings.push({ ruleId: rule.id, file: '(multiple files)', severity: rule.severity, category: rule.category, message: rule.message, comment: rule.comment, evidence: JSON.stringify(metrics) });
      }
      continue;
    }
    const pattern = expression(rule.pattern, 'pattern');
    const scope = expression(rule.filePattern, 'filePattern');
    for (const file of files) {
      const filename = file.filename || '';
      if (!scope.test(filename) || ignored.some(regex => regex.test(filename)) || (rule.excludeFiles && expression(rule.excludeFiles, 'excludeFiles').test(filename))) continue;
      const added = patchEntries(file.patch, 'added');
      const removed = patchEntries(file.patch, 'removed');
      if (rule.type === 'removed-without-replacement' && added.some(entry => pattern.test(entry.text))) continue;
      const replacements = new Set(added.map(entry => (entry.text.match(pattern) || [])[1]).filter(Boolean));
      for (const entry of rule.type === 'added' ? added : removed) {
        const match = entry.text.match(pattern);
        if (!match || (rule.ignorePattern && expression(rule.ignorePattern, 'ignorePattern').test(entry.text))) continue;
        const symbol = rule.type === 'removed-symbol' ? match[1] : '';
        if (rule.type === 'removed-symbol' && (!symbol || replacements.has(symbol))) continue;
        findings.push({
          ruleId: rule.id, severity: rule.severity, category: rule.category, file: filename, line: entry.line,
          message: rule.message.replaceAll('{{symbol}}', symbol), comment: rule.comment.replaceAll('{{symbol}}', symbol),
          evidence: symbol ? `Removed export symbol: ${symbol}` : entry.text.trim().slice(0, 180),
        });
      }
    }
  }
  return { findings, metrics };
}

module.exports = { analyzeWithRules, patchEntries, rulesRevision, validateRules };