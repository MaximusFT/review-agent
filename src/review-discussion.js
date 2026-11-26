'use strict';

const { createFindingFingerprint } = require('./review-queue');

function normalizeComment(comment) {
  return { id: comment.id, author: comment.user?.login || comment.author || '', body: String(comment.body || '').slice(0, 4000),
    fingerprints: [...String(comment.body || '').matchAll(/review-agent-finding:([a-f0-9]{64})/g)].map(match => match[1]),
    file: comment.path || '', line: comment.line || null, commitId: comment.commit_id || '', url: comment.html_url || comment.url || '',
    state: comment.state || '', diffHunk: String(comment.diff_hunk || '').slice(0, 10000) };
}

function fetchReviewDiscussion(owner, repo, number, viewer, request) {
  const limitations = [];
  const read = endpoint => {
    const rows = [];
    try {
      for (let page = 1; page <= 5; page += 1) {
        const chunk = request(['api', `${endpoint}?per_page=100&page=${page}`]);
        if (!Array.isArray(chunk)) throw new Error('Invalid discussion response');
        rows.push(...chunk.map(normalizeComment));
        if (chunk.length < 100) return rows;
      }
      limitations.push(`Discussion at ${endpoint.split('/').at(-1)} was capped at 500 entries.`);
    } catch { limitations.push(`Existing ${endpoint.split('/').at(-1)} could not be read; automatic publication is blocked.`); }
    return rows;
  };
  const issueComments = read(`repos/${owner}/${repo}/issues/${number}/comments`);
  const reviews = read(`repos/${owner}/${repo}/pulls/${number}/reviews`);
  const inlineComments = read(`repos/${owner}/${repo}/pulls/${number}/comments`);
  return { issueComments, reviews, inlineComments, ownReviews: reviews.filter(review => review.author === viewer),
    ownInlineComments: inlineComments.filter(comment => comment.author === viewer), ownIssueComments: issueComments.filter(comment => comment.author === viewer), limitations, fetchedAt: new Date().toISOString() };
}

function normalizeText(text) {
  return String(text || '').replace(/<!--[^]*?-->/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function findPublishedFinding(finding, context, includeOtherReviewers = false) {
  const fingerprint = createFindingFingerprint(finding);
    const legacyFingerprint = createFindingFingerprint({ ...finding, source: undefined });
  const entries = includeOtherReviewers ? [...(context.inlineComments || []), ...(context.reviews || []), ...(context.issueComments || [])]
    : [...(context.ownInlineComments || []), ...(context.ownReviews || []), ...(context.ownIssueComments || [])];
  for (const entry of entries) {
    if ((entry.fingerprints || []).includes(fingerprint) || (entry.body || '').includes(`review-agent-finding:${fingerprint}`)) return { ...entry, match: 'marker' };
    if (finding.source === 'ai' && ((entry.fingerprints || []).includes(legacyFingerprint) || (entry.body || '').includes(`review-agent-finding:${legacyFingerprint}`))) return { ...entry, match: 'legacy-marker' };
    if (entry.file && entry.file !== finding.file) continue;
    const body = normalizeText(entry.body);
    const proposed = normalizeText(finding.comment || finding.message);
    const located = entry.file === finding.file || String(entry.body || '').includes(finding.file);
    if (located && proposed.length >= 20 && body.includes(proposed)) return { ...entry, match: 'text' };
    if (located && /contract|schema/.test(finding.message) && /remov/.test(finding.message) && /schema config contract removal/.test(body)) return { ...entry, match: 'legacy-text' };
    if (entry.file === finding.file && finding.line && entry.line === finding.line && finding.evidence && String(entry.diffHunk || '').includes(finding.evidence)) return { ...entry, match: 'same-line-risk' };
  }
  return null;
}

function applyDiscussion(findings, discussion) {
  return findings.map(finding => {
    const existing = findPublishedFinding(finding, discussion, true);
    return existing ? { ...finding, existingDiscussion: { id: existing.id, url: existing.url, author: existing.author, match: existing.match,
      reason: existing.match === 'marker' ? 'This exact finding was already published.' : 'A related review note already exists; verify whether this is the same concern before posting.' } } : finding;
  });
}

module.exports = { applyDiscussion, fetchReviewDiscussion, findPublishedFinding, normalizeComment };