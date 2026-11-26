'use strict';

const crypto = require('node:crypto');

function findingKey(finding) {
  const parts = [finding.ruleId || finding.message, finding.file];
  if (finding.source === 'ai') parts.push(String(finding.message || '').toLowerCase().replace(/\s+/g, ' ').trim());
  return parts.join('|');
}

function createFindingFingerprint(finding) {
  return crypto.createHash('sha256').update(JSON.stringify([findingKey(finding), finding.evidence || ''])).digest('hex');
}

function reconcileFindings(findings, previous = []) {
  const unmatched = [...previous];
  const result = { newFindings: [], unchangedFindings: [], changedFindings: [], resolvedFindings: [] };
  for (const finding of findings) {
    const exact = unmatched.findIndex(entry => createFindingFingerprint(entry) === createFindingFingerprint(finding));
    const index = exact >= 0 ? exact : unmatched.findIndex(entry => findingKey(entry) === findingKey(finding));
    if (index < 0) result.newFindings.push(finding);
    else {
      unmatched.splice(index, 1);
      result[exact >= 0 ? 'unchangedFindings' : 'changedFindings'].push(finding);
    }
  }
  result.resolvedFindings = unmatched;
  return result;
}

function mergeReview(previous, metadata, findings, revision) {
  const now = new Date().toISOString();
  const sameContext = !!previous && previous.lastEvaluatedHeadSha === metadata.headSha && previous.rulesRevision === revision &&
    previous.requirementsContext?.revision === metadata.requirementsContext?.revision && previous.enrichmentContext?.revision === metadata.enrichmentContext?.revision && previous.aiRequested === metadata.aiRequested;
  const comments = (previous?.comments || []).map(comment => ({ ...comment }));
  comments.forEach((comment, index) => { if (!comment.sequence) comment.sequence = index + 1; });
  const active = new Set();
  for (const finding of findings) {
    const fingerprint = createFindingFingerprint(finding);
    if (active.has(fingerprint)) continue;
    active.add(fingerprint);
    const legacyFingerprint = finding.source === 'ai' ? createFindingFingerprint({ ...finding, source: undefined }) : fingerprint;
    const existing = comments.find(comment => comment.status !== 'outdated' && (comment.fingerprint === fingerprint ||
      comment.fingerprint === legacyFingerprint && comment.finding.message === finding.message));
    if (existing) {
      existing.fingerprint = fingerprint;
      const changedContext = !sameContext || existing.headSha !== metadata.headSha;
      if (!['published', 'unknown', 'publishing'].includes(existing.status)) {
        Object.assign(existing, { finding, headSha: metadata.headSha, line: finding.line || null, updatedAt: now });
        if (!existing.edited) existing.body = finding.comment || finding.message;
        if (changedContext) existing.allowDuplicate = false;
        if (existing.status === 'needs-recheck') existing.status = 'pending';
        if (changedContext && existing.status !== 'deleted') existing.reviewed = false;
      }
    } else {
      comments.push({ id: crypto.randomUUID(), fingerprint, finding, body: finding.comment || finding.message,
        sequence: Math.max(0, ...comments.map(comment => comment.sequence || 0)) + 1,
        kind: finding.line ? 'inline' : 'general', path: finding.file, line: finding.line || null,
        disposition: finding.severity === 'high' ? 'blocking' : 'suggestion', status: 'pending', reviewed: false,
        headSha: metadata.headSha, createdAt: now, updatedAt: now, edited: false });
    }
  }
  for (const comment of comments) {
    if (!active.has(comment.fingerprint) && ['pending', 'deleted', 'needs-recheck'].includes(comment.status)) {
      if (comment.finding.source === 'ai' && metadata.personalReview && metadata.personalReview.status !== 'completed') {
        if (comment.status !== 'deleted') { comment.status = 'needs-recheck'; comment.reviewed = false; }
        continue;
      }
      comment.status = 'outdated';
      comment.outdatedAt = now;
    }
  }
  return { ...previous, ...metadata, comments, rulesRevision: revision, lastEvaluatedHeadSha: metadata.headSha,
    evaluatedAt: now, state: 'open', humanReviewedAt: sameContext ? previous.humanReviewedAt : null };
}

function setReviewArchived(pr, archived) {
  if (typeof archived !== 'boolean') throw new Error('Choose whether to archive this PR');
  pr.archivedAt = archived ? pr.archivedAt || new Date().toISOString() : null;
  return pr;
}

function editComment(pr, id, update) {
  if (pr.archivedAt || pr.state !== 'open') throw new Error('This saved PR is read-only');
  const comment = pr.comments.find(entry => entry.id === id);
  if (!comment || comment.status !== 'pending') throw new Error('Only pending comments can be edited');
  if (pr.headSha !== pr.lastEvaluatedHeadSha || comment.headSha !== pr.headSha) throw new Error('PR changed; wait for a fresh review');
  if (typeof update.body !== 'string' || !update.body.trim() || update.body.length > 10000) throw new Error('Comment text must be 1–10000 characters');
  if (!['inline', 'general'].includes(update.kind) || !['blocking', 'suggestion'].includes(update.disposition)) throw new Error('Invalid comment kind or disposition');
  if (update.kind === 'inline' && (!comment.line || comment.path === '(multiple files)')) throw new Error('This finding has no inline location');
  Object.assign(comment, { body: update.body.trim(), kind: update.kind, disposition: update.disposition,
    reviewed: update.reviewed === true, edited: true, updatedAt: new Date().toISOString() });
  comment.allowDuplicate = update.allowDuplicate === true;
  return comment;
}

function buildPublication(pr, ids, event, note = '') {
  if (pr.archivedAt) throw new Error('Restore this PR to the workspace before publishing');
  if (!['COMMENT', 'APPROVE'].includes(event)) throw new Error('Invalid manual review action');
  if (typeof note !== 'string' || note.length > 10000) throw new Error('Review note is too long');
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error('Invalid comment selection');
  if (pr.state !== 'open' || pr.headSha !== pr.lastEvaluatedHeadSha) throw new Error('PR is not ready for publication');
  if ((pr.comments || []).some(comment => ['unknown', 'publishing'].includes(comment.status))) throw new Error('Resolve the previous publication result before publishing again');
  const selected = ids.map(id => pr.comments.find(comment => comment.id === id));
  if (selected.some(comment => !comment || comment.status !== 'pending' || comment.headSha !== pr.headSha || !comment.reviewed || !comment.body.trim())) throw new Error('Every selected comment must be current and checked by a human');
  if (selected.some(comment => comment.finding.existingDiscussion && !comment.allowDuplicate)) throw new Error('A related review note already exists. Confirm that the selected draft is a materially new concern before publishing.');
  if (event === 'APPROVE' && pr.comments.some(comment => comment.status === 'pending' && comment.disposition === 'blocking')) throw new Error('Delete, publish, or reclassify pending blocking comments before approval');
  if (event === 'COMMENT' && selected.length === 0 && !note.trim()) throw new Error('Select a comment or write a review note');
  const body = [note.trim(), ...selected.filter(comment => comment.kind === 'general').map(comment => comment.body)].filter(Boolean).join('\n\n');
  const comments = selected.filter(comment => comment.kind === 'inline').map(comment => ({ path: comment.path, line: comment.line, side: 'RIGHT', body: comment.body }));
  return { event, commit_id: pr.headSha, body, comments };
}

module.exports = { buildPublication, createFindingFingerprint, editComment, mergeReview, reconcileFindings, setReviewArchived };