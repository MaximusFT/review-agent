'use strict';

const state = { prs: [], activeKey: null, prFilter: 'workspace', notes: {}, rules: null, provider: { configured: false, message: 'AI is not connected. Personal instructions can be saved but are not being applied.' }, rulesRevision: '', currentRevision: '', activeRule: 0, rulesDirty: false, busy: false, view: 'reviews', prSection: 'comments', viewInitialized: false,
  scheduledOptions: { skipDrafts: true, requirePassingChecks: true, requireResolvedThreads: false, autoApprove: true } };
const byId = id => document.getElementById(id);
const escapeHtml = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const icon = name => `<i data-lucide="${name}" aria-hidden="true"></i>`;
const time = value => value ? new Date(value).toLocaleString('en-GB') : 'Not yet';
function tabStops() {
  document.querySelectorAll('[role=tablist]').forEach(list => {
    const tabs = [...list.querySelectorAll('[role=tab]')];
    const selected = tabs.find(tab => tab.getAttribute('aria-selected') === 'true') || tabs[0];
    tabs.forEach(tab => { tab.tabIndex = tab === selected ? 0 : -1; });
  });
}
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const anchor = (prefix, value) => `${prefix}-${String(value).replace(/[^A-Za-z0-9_-]/g, '-')}`;
const safeLink = (url, label) => /^https:\/\//.test(url || '') ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>` : '';

function dayGroup(value) {
  if (!value) return 'Earlier';
  const date = new Date(value);
  const today = new Date();
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(date.getFullYear(), date.getMonth(), date.getDate())) / 86400000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return 'Previous 7 days';
  return 'Earlier';
}

function shortTime(value) {
  if (!value) return '';
  const date = new Date(value);
  return dayGroup(value) === 'Today' ? date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function contextSection(pr) {
  const context = pr.enrichmentContext;
  const discussion = pr.discussionContext;
  if (!context && !discussion) return '';
  const issues = (context?.issues || []).map(issue => `<article class="context-card" id="${anchor('context-issue', issue.key)}"><div class="context-card-heading">${icon('ticket')}<h3>${escapeHtml(issue.key)} · ${escapeHtml(issue.title)}</h3></div><p class="context-text">${escapeHtml(issue.description)}</p><details><summary>Recent ticket comments (${issue.comments?.length || 0})</summary>${(issue.comments || []).map(comment => `<p>${escapeHtml(comment)}</p>`).join('')}</details><p class="muted">Related context: ${escapeHtml((issue.related || []).map(related => related.key).join(', ') || 'None fetched')}</p></article>`).join('');
  const documents = (context?.documents || []).map(document => `<article class="context-card" id="${anchor('context-doc', document.id)}"><div class="context-card-heading">${icon('book-open')}<h3>${escapeHtml(document.title)}</h3></div><p class="muted">Confluence · page ${escapeHtml(document.id)} · ${document.version ? `version ${escapeHtml(document.version)}` : 'version unavailable'}${document.truncated ? ' · shortened excerpt' : ''} ${safeLink(document.url, 'Open page')}</p><p class="context-text">${escapeHtml(document.excerpt)}</p></article>`).join('');
  const limitations = [...(context?.limitations || []), ...(discussion?.limitations || [])].map(reason => `<div class="banner">${escapeHtml(reason)}</div>`).join('');
  return `<div class="context-section">${limitations}<article class="context-card" id="context-discussion"><div class="context-card-heading">${icon('messages-square')}<h3>PR discussion</h3></div><p class="muted">Fetched ${escapeHtml(time(context?.fetchedAt || discussion?.fetchedAt))} · ${discussion?.comments || 0} PR comments · ${discussion?.inlineComments || 0} inline notes · ${discussion?.reviews || 0} reviews</p></article>${issues}${documents}</div>`;
}

function duplicateWarning(comment) {
  const existing = comment.finding.existingDiscussion;
  if (!existing) return '';
  const url = /^https:\/\//.test(existing.url || '') ? `<a href="${escapeHtml(existing.url)}" target="_blank" rel="noopener noreferrer">Open existing note</a>` : '';
  return `<div class="banner">${escapeHtml(existing.reason)} ${url}<p>${escapeHtml(existing.author)}</p><label class="check"><input type="checkbox" data-duplicate ${comment.allowDuplicate ? 'checked' : ''}/>This draft raises a materially new concern</label></div>`;
}
const icons = () => { window.lucide?.createIcons(); tabStops(); };
const currentPr = () => state.prs.find(pr => pr.key === state.activeKey);

function notice(message, error = false) {
  byId('notice').textContent = message;
  byId('notice').classList.toggle('error', error);
  byId('notice').hidden = false;
}

async function api(url, input) {
  const response = await fetch(url, input ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Review-Agent': 'local' }, body: JSON.stringify(input) } : {});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function confirmAction(title, text, label) {
  byId('confirmTitle').textContent = title;
  byId('confirmText').textContent = text;
  byId('confirmAction').textContent = label;
  const dialog = byId('confirmDialog');
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
}

async function action(callback) {
  if (state.busy) return;
  state.busy = true;
  const disabled = [...document.querySelectorAll('button:not(dialog button)')].map(button => [button, button.disabled]);
  disabled.forEach(([button]) => { button.disabled = true; });
  try { await callback(); }
  catch (error) { notice(error.message, true); }
  finally { state.busy = false; disabled.forEach(([button, wasDisabled]) => { if (button.isConnected) button.disabled = wasDisabled; }); if (typeof updateJobControls === 'function') updateJobControls(); }
}

function approvalState(pr) {
  const autoApproved = (pr.publications || []).some(entry => entry.origin === 'automatic' && entry.event === 'APPROVE' && entry.status === 'published' && entry.headSha === pr.headSha);
  const suggested = !!pr.approvalSuggestion && pr.approvalSuggestion.headSha === pr.headSha && pr.approvalSuggestion.rulesRevision === state.currentRevision;
  return { autoApproved, suggested };
}

function prLabel(pr) {
  if (pr.archivedAt) return 'Archived';
  if (pr.state !== 'open') return pr.mergedAt ? 'Merged' : 'Closed';
  if (pr.headSha !== pr.lastEvaluatedHeadSha || pr.rulesRevision !== state.currentRevision) return 'Needs recheck';
  if (pr.personalReview && !['not-requested', 'completed'].includes(pr.personalReview.status)) return `AI ${pr.personalReview.status}`;
  if ((pr.publications || []).some(publication => ['unknown', 'publishing'].includes(publication.status))) return 'Verify delivery';
  if (pr.humanReviewedAt) return 'Human approved';
  const approval = approvalState(pr);
  if (approval.autoApproved) return 'Auto-approved';
  const pending = pr.comments.filter(comment => comment.status === 'pending').length;
  if (pending) return `${pending} drafts`;
  return approval.suggested ? 'Approval suggested' : 'Awaiting human';
}

const labelHelp = {
  'Needs recheck': 'The commit or rules changed since this review. Use Review again.',
  'Verify delivery': 'A previous send to GitHub has an unknown result. Check it before sending again.',
  'Human approved': 'You approved this commit on GitHub through Review Agent.',
  'Auto-approved': 'The scheduled reviewer approved this commit automatically. This is not a human review.',
  'Approval suggested': 'Nothing to comment on and every check passed. Your approval is suggested; the decision is yours.',
  'Awaiting human': 'Reviewed and waiting for your decision.',
  Archived: 'Removed from your list. Restore it to work on it again.',
  Merged: 'Merged on GitHub. The saved review is read-only.',
  Closed: 'Closed on GitHub. The saved review is read-only.',
};
const labelTitle = label => labelHelp[label] || (label.endsWith('drafts') ? 'Draft comments are waiting for you to check and send.' : label.startsWith('AI ') ? 'The AI part of the review did not complete. Approval is blocked.' : '');

function labelTone(label) {
  if (['Needs recheck', 'Verify delivery'].includes(label) || label.startsWith('AI ')) return 'warning';
  if (['Human approved', 'Auto-approved', 'Approval suggested'].includes(label)) return 'running';
  if (label.endsWith('drafts')) return 'accent';
  return '';
}

function renderTabs() {
  const query = byId('prSearch').value.toLowerCase();
  const saved = state.prs.filter(pr => !pr.archivedAt);
  const listed = state.prs.filter(pr => state.prFilter === 'archived' ? !!pr.archivedAt : !pr.archivedAt &&
    (state.prFilter === 'workspace' || (state.prFilter === 'open' ? pr.state === 'open' : pr.state !== 'open')));
  const visible = listed.filter(pr => `${pr.title} ${pr.repo} ${pr.number}`.toLowerCase().includes(query));
  if (!visible.some(pr => pr.key === state.activeKey)) state.activeKey = visible[0]?.key || null;
  byId('prCount').textContent = saved.length;
  byId('reviewSummary').textContent = `${listed.length} ${state.prFilter === 'archived' ? 'archived' : 'saved'} · ${listed.filter(pr => pr.state === 'open').length} open · ${listed.reduce((total, pr) => total + pr.comments.filter(comment => comment.status === 'pending').length, 0)} pending drafts`;
  let group = null;
  byId('prTabs').innerHTML = visible.map(pr => {
    const current = dayGroup(pr.evaluatedAt);
    const heading = current !== group ? `<div class="pr-group-label" role="presentation" aria-hidden="true">${current}</div>` : '';
    group = current;
    const label = prLabel(pr);
    const action = pr.archivedAt ? 'Restore' : 'Remove';
    const actionLabel = `${action} ${escapeHtml(pr.repo)} #${pr.number}${pr.archivedAt ? '' : ' from list'}`;
    return `${heading}<div class="pr-tab-item" role="presentation"><button role="tab" aria-selected="${pr.key === state.activeKey}" aria-controls="prContent" id="pr-tab-${escapeHtml(pr.number)}-${escapeHtml(pr.repo)}" data-key="${escapeHtml(pr.key)}" title="${escapeHtml(pr.title)}"><span class="pr-tab-title">${escapeHtml(pr.title)}</span><span class="pr-tab-meta"><span class="muted">${escapeHtml(pr.repo)} #${pr.number} · ${escapeHtml(shortTime(pr.evaluatedAt))}</span><span class="count ${labelTone(label)}" title="${escapeHtml(labelTitle(label))}">${escapeHtml(label)}</span></span></button><button class="pr-tab-dismiss" data-archive-key="${escapeHtml(pr.key)}" title="${actionLabel}" aria-label="${actionLabel}">${icon(pr.archivedAt ? 'archive-restore' : 'x')}</button></div>`;
  }).join('') || '<p class="muted pr-list-empty">Nothing in this list.</p>';
  const selected = byId('prTabs').querySelector('[aria-selected=true]');
  if (selected) byId('prContent').setAttribute('aria-labelledby', selected.id);
  else byId('prContent').removeAttribute('aria-labelledby');
  renderPr();
}

function showView(view) {
  state.view = view;
  state.viewInitialized = true;
  byId('appShell').dataset.view = view;
  document.querySelectorAll('.sidebar-nav [data-view]').forEach(tab => tab.setAttribute('aria-selected', String(tab.dataset.view === view)));
  byId('newReviewButton').setAttribute('aria-current', view === 'new' ? 'page' : 'false');
  for (const name of ['new', 'reviews', 'settings', 'connections', 'sandbox']) byId(`${name}Panel`).hidden = name !== view;
  tabStops();
}

function launchSummary() {
  const skips = [['reviewRequireChecks', 'failing CI'], ['reviewRequireThreads', 'unresolved threads'], ['reviewSkipDrafts', 'draft PRs']]
    .filter(([id]) => byId(id).checked).map(([, label]) => label);
  return `${byId('reviewIncludeAI').checked ? 'AI on' : 'AI off'} · ${skips.length ? `skips ${skips.join(', ')}` : 'no skip conditions'}`;
}

function findingExplanation(finding) {
  const explanation = finding.explanation;
  if (!explanation) return '';
  return `<details class="finding-explanation"><summary>Why this finding?</summary><dl><dt>Source</dt><dd>${escapeHtml(explanation.source)}</dd><dt>Rule</dt><dd>${escapeHtml(explanation.ruleName)} (${escapeHtml(explanation.ruleId)})</dd><dt>Reason</dt><dd>${escapeHtml(explanation.reason)}</dd>${explanation.pattern ? `<dt>Pattern</dt><dd><code>${escapeHtml(explanation.pattern)}</code></dd>` : ''}<dt>Evidence</dt><dd><code>${escapeHtml(explanation.evidence)}</code></dd><dt>Limitations</dt><dd>${escapeHtml(explanation.limitations.join(' '))}</dd></dl></details>`;
}

function requirementsSection(pr) {
  const context = pr.requirementsContext;
  if (!context) return '';
  if (!context.criteria?.length) return `<div class="requirements-evidence"><h3>Task context · ${escapeHtml(context.key)}</h3><p>Task context is available; no dedicated acceptance criteria were supplied.</p><p class="context-text">${escapeHtml(context.description)}</p></div>`;
  const assessment = pr.personalReview?.assessment;
  return `<div class="requirements-evidence"><h3>Requirement evidence · ${escapeHtml(context.key)}</h3><p class="muted">${context.source === 'jira-mcp' ? 'Read from Jira MCP' : 'Operator-provided criteria; not verified against Jira'} · ${escapeHtml(time(context.fetchedAt))}. Static code assessment, not an acceptance-test result.</p>${context.limitations?.length ? `<div class="banner">${escapeHtml(context.limitations.join(' '))}</div>` : ''}${assessment ? `<div class="criteria-list">${assessment.criteria.map(row => `<article class="criterion"><span class="status ${row.status !== 'supported' ? 'warning' : ''}">${escapeHtml(row.status)}</span><h3>${escapeHtml(context.criteria.find(criterion => criterion.id === row.id)?.text || row.id)}</h3><p>${escapeHtml(row.explanation)}</p>${row.evidence.map(evidence => `<pre>${escapeHtml(evidence.file)}:${evidence.line}\n${escapeHtml(evidence.quote)}</pre>`).join('')}</article>`).join('')}</div><div class="scope-assessment"><h3>Scope · ${escapeHtml(assessment.scope.status)}</h3><p>${escapeHtml(assessment.scope.explanation)}</p>${assessment.scope.evidence.map(evidence => `<pre>${escapeHtml(evidence.file)}:${evidence.line}\n${escapeHtml(evidence.quote)}</pre>`).join('')}</div>` : '<p class="muted">The criteria have not been compared by AI yet.</p>'}</div>`;
}

function reviewCoverage(pr) {
  const coverage = pr.personalReview?.coverage;
  if (!coverage) return '';
  const uncoveredFiles = new Set((coverage.uncovered || []).map(entry => entry.file)).size;
  const complete = pr.personalReview.status === 'completed' && coverage.totalBatches > 0 && coverage.completedBatches === coverage.totalBatches && uncoveredFiles === 0;
  const kinds = { 'full-source': 'Full source and diff', 'source-fragment': 'Changed hunks with source context', 'dependency-summary': 'Structured dependency comparison', 'no-changes': 'No changed lines' };
  const legacy = coverage.coveredBatches === undefined;
  return `<section class="review-coverage" aria-label="AI review coverage"><div class="coverage-heading"><h3>AI review coverage</h3><span class="status ${complete ? 'running' : 'warning'}">${coverage.completedBatches || 0}/${coverage.totalBatches || 0} batches complete</span></div><p class="muted">${coverage.selectedFiles} selected files · ${coverage.ignoredFiles?.length || 0} ignored by your rules · ${uncoveredFiles} ${legacy ? 'flagged by legacy completion logic' : 'uncovered'}. Separate batches review the supplied changes; they do not prove whole-repository behavior.</p>${legacy ? '<div class="banner">This saved result predates separate coverage and verification notes. Its flagged-file count does not prove that files were omitted; a new explicit review is required for the updated result format.</div>' : `<p class="muted">${coverage.coveredBatches || 0}/${coverage.totalBatches || 0} batches with confirmed file coverage${coverage.unconfirmedBatches?.length ? ` · coverage not confirmed for batches ${escapeHtml(coverage.unconfirmedBatches.join(', '))}` : ''}</p>`}<details><summary>File coverage and batch results</summary><div class="coverage-files">${(coverage.reviewedFiles || []).map(file => `<div><span class="comment-location">${escapeHtml(file.file)}</span><span class="muted">${escapeHtml(kinds[file.kind] || file.kind)} · ${file.units} context units</span></div>`).join('')}${(coverage.uncovered || []).map(file => `<div class="banner">${escapeHtml(file.file)}: ${escapeHtml(file.reason)}</div>`).join('')}</div>${(coverage.batches || []).map(batch => `<div class="coverage-batch"><span class="status ${batch.status === 'completed' ? '' : 'warning'}">Batch ${batch.index}: ${escapeHtml(batch.status)}</span><span class="muted">${batch.files.length} files${batch.coverageComplete === true ? ' · file coverage confirmed' : ''}</span>${batch.limitations?.length ? `<p>${escapeHtml(batch.limitations.join(' '))}</p>` : ''}</div>`).join('')}</details></section>`;
}

function verificationNotes(pr) {
  const notes = pr.personalReview?.verificationNotes || [];
  if (!notes.length) return '';
  return `<details class="analysis-details"><summary>Verification notes (${notes.length})</summary>${notes.map(note => `<p>${escapeHtml(note)}</p>`).join('')}</details>`;
}

function validationDiagnostics(pr) {
  const batches = (pr.personalReview?.coverage?.batches || []).filter(batch => batch.validation?.repaired?.length || batch.validation?.rejected?.length);
  if (!batches.length) return '';
  return `<details class="analysis-details"><summary>AI finding validation</summary>${batches.map(batch => `<h3>Batch ${batch.index}</h3>${(batch.validation.repaired || []).map(entry => `<p>Repaired: ${escapeHtml(entry.file)} · ${escapeHtml(entry.reason)}</p>`).join('')}${(batch.validation.rejected || []).map(entry => `<div class="banner">Excluded: ${escapeHtml(entry.file)} · ${escapeHtml(entry.message)} · ${escapeHtml(entry.reason)}</div>`).join('')}`).join('')}</details>`;
}

function analysisSection(pr) {
  const limitations = pr.personalReview?.limitations || [];
  return [reviewCoverage(pr), verificationNotes(pr), validationDiagnostics(pr),
    limitations.length ? `<details class="analysis-details"><summary>All AI limitations</summary>${limitations.map(reason => `<p>${escapeHtml(reason)}</p>`).join('')}</details>` : ''].join('');
}

function outcomeCard(pr, info) {
  const { readOnly, fresh, pending, history, personalIncomplete, uncertain, needsRecheck, approvalBlocked } = info;
  const approval = approvalState(pr);
  const blocking = pending.filter(comment => comment.disposition === 'blocking').length;
  const published = history.filter(comment => comment.status === 'published').length;
  const files = pr.files?.length || 0;
  const checkers = pr.personalReview?.status === 'completed' ? 'Structured rules and AI' : 'Structured rules';
  let tone = 'success', iconName = 'circle-check', title, text;
  if (readOnly) {
    tone = 'neutral'; iconName = pr.archivedAt ? 'archive' : pr.mergedAt ? 'git-merge' : 'circle-slash';
    title = pr.archivedAt ? 'Archived' : pr.mergedAt ? 'Merged' : 'Closed';
    text = `${pr.archivedAt ? 'Archived locally' : pr.mergedAt ? 'Merged on GitHub' : 'Closed on GitHub'} · saved review is read-only.`;
  } else if (!fresh) {
    tone = 'warning'; iconName = 'refresh-ccw'; title = 'Needs a new review';
    text = 'This result belongs to an older commit or rule version. Use Review again to refresh it.';
  } else if (personalIncomplete) {
    tone = 'warning'; iconName = 'circle-alert'; title = 'Review incomplete';
    text = `${plural(pending.length, 'draft comment')} so far. A partial result cannot support an approval.`;
  } else if (pr.humanReviewedAt) {
    iconName = 'badge-check'; title = 'Approved by you';
    text = `Your approval was sent to GitHub on ${time(pr.humanReviewedAt)}.`;
  } else if (approval.autoApproved) {
    iconName = 'bot'; title = 'Approved automatically';
    text = 'The scheduled reviewer approved this commit on GitHub. It was an automated approval, not a human review.';
  } else if (pending.length) {
    tone = 'info'; iconName = 'message-square-text'; title = `${plural(pending.length, 'draft comment')} to check`;
    text = `${blocking} blocking · ${pending.length - blocking} ${pending.length - blocking === 1 ? 'suggestion' : 'suggestions'}. Edit each comment, mark it as checked, then send or approve below.`;
  } else if (approval.suggested && !approvalBlocked) {
    iconName = 'thumbs-up'; title = 'Approval suggested';
    text = `${checkers} found nothing to comment on in ${plural(files, 'changed file')}, CI checks passed and no review threads are open. Approving is your decision; this is not proof that the PR is correct or safe to merge.`;
  } else {
    title = published ? 'No pending comments' : 'No comments from this review';
    text = `${checkers} found nothing new to comment on in ${plural(files, 'changed file')}${published ? `; ${plural(published, 'comment')} already sent to GitHub` : ''}. This is not proof that the PR is correct or safe to merge.`;
  }
  const banners = [
    !fresh && !readOnly ? '<div class="banner">The commit or rules changed. Publishing is blocked until the next completed review.</div>' : '',
    pr.isDraft && !readOnly ? '<div class="banner">Draft PR · local analysis only. Mark it ready on GitHub and recheck before publishing.</div>' : '',
    personalIncomplete ? `<div class="banner">AI review ${escapeHtml(pr.personalReview.status)}. ${escapeHtml(String(pr.personalReview.limitations?.[0] || '').slice(0, 180))} Approval and automatic publication are blocked.</div>` : '',
    pr.externalContextIncomplete ? '<div class="banner">Task, Wiki or review discussion could not be fully fetched. Approval and automatic publication are blocked; see the Context section.</div>' : '',
    needsRecheck ? `<div class="banner">${needsRecheck} previous concerns still need rechecking. They remain in history, not resolved.</div>` : '',
    pr.incompleteDiff ? '<div class="banner">Some file patches were unavailable. Approval is blocked.</div>' : '',
    !readOnly && pr.checksStatus === 'failing' ? '<div class="banner">CI checks were failing when this review ran. Sending to GitHub is checked again and stays blocked until they pass.</div>' : '',
    !readOnly && pr.checksStatus === 'pending' ? '<div class="banner">CI checks were still running at review time. Sending waits until they pass.</div>' : '',
    !readOnly && pr.checksStatus === 'unknown' ? '<div class="banner">CI status could not be checked. It is verified again before anything is sent.</div>' : '',
    pr.openThreads > 0 && !readOnly ? `<div class="banner">${plural(pr.openThreads, 'unresolved review thread')} on GitHub. Approval is blocked until they are resolved.</div>` : '',
    uncertain ? '<div class="banner">A previous delivery is unconfirmed. Check GitHub before sending again. <button data-action="recover">Verify delivery</button></div>' : '',
  ].join('');
  return `<section class="outcome outcome-${tone}" aria-label="Review result"><div class="outcome-heading">${icon(iconName)}<div><h3>${escapeHtml(title)}</h3><p>${escapeHtml(text)}</p></div>${helpControl('reviewResult')}</div>${banners}</section>`;
}

function usedInReview(pr, sections) {
  const row = (iconName, label, detail, section, target) => {
    const content = `${icon(iconName)}<span class="source-text"><span class="source-label">${label}</span><span class="muted">${detail}</span></span>`;
    return `<li>${section ? `<button class="source-link" data-open-section="${section}"${target ? ` data-open-target="${escapeHtml(target)}"` : ''}>${content}${icon('chevron-right')}</button>` : `<div class="source-link">${content}</div>`}</li>`;
  };
  const ai = pr.personalReview;
  const aiStatus = !ai || ai.status === 'not-requested' ? 'Not used' : ai.status === 'completed' ? 'Completed' : ai.status;
  const coverage = ai?.coverage ? ` · ${ai.coverage.completedBatches || 0}/${ai.coverage.totalBatches || 0} batches` : '';
  const requirements = pr.requirementsContext;
  const context = pr.enrichmentContext;
  const discussion = pr.discussionContext;
  const external = [
    ...(context?.issues || []).map(issue => row('ticket', `Jira ${escapeHtml(issue.key)}`, escapeHtml(issue.title), 'context', anchor('context-issue', issue.key))),
    ...(context?.documents || []).map(document => row('book-open', 'Confluence', escapeHtml(document.title), 'context', anchor('context-doc', document.id))),
    discussion ? row('messages-square', 'PR discussion', `${discussion.comments || 0} comments · ${discussion.inlineComments || 0} inline · ${discussion.reviews || 0} reviews`, 'context', 'context-discussion') : '',
  ].join('');
  return `<section class="used-in-review" aria-labelledby="usedHeading"><h3 id="usedHeading">Used in this review</h3><ul>
    ${row('list-checks', 'Structured rules', `Rule version ${escapeHtml(pr.rulesRevision)}`)}
    ${row('bot', 'AI reviewer', `${escapeHtml(aiStatus)}${coverage}`, sections.analysis ? 'analysis' : null)}
    ${requirements ? row('list-todo', `Requirements · ${escapeHtml(requirements.key)}`, `${plural(requirements.criteria?.length || 0, 'criterion')} · ${requirements.source === 'jira-mcp' ? 'from Jira' : 'entered manually'}`, 'requirements') : ''}
    ${external || '<li class="muted source-none">No Jira, Wiki or PR discussion context was used.</li>'}
  </ul></section>`;
}

function selectSection(name, targetId) {
  const content = byId('prContent');
  const tab = content.querySelector(`[role=tab][data-section="${name}"]`);
  if (!tab) return;
  state.prSection = name;
  content.querySelectorAll('[role=tab][data-section]').forEach(button => button.setAttribute('aria-selected', String(button === tab)));
  content.querySelectorAll('[data-section-panel]').forEach(panel => { panel.hidden = panel.dataset.sectionPanel !== name; });
  tabStops();
  const target = targetId && document.getElementById(targetId);
  if (target) {
    target.scrollIntoView({ block: 'nearest' });
    target.classList.add('highlight');
    setTimeout(() => target.classList.remove('highlight'), 1600);
  }
}

function renderPr() {
  const pr = currentPr();
  if (!pr) {
    const label = { workspace: 'saved', open: 'open', closed: 'closed or merged', archived: 'archived' }[state.prFilter];
    byId('prContent').innerHTML = `<div class="empty-state">${icon('inbox')}<h2>No ${label} pull requests${byId('prSearch').value ? ' match this filter' : ''}</h2><p class="muted">Review a pull request to see its result here.</p><button class="primary" data-open-new>${icon('plus')}Start a new review</button></div>`;
    icons();
    return;
  }
  const readOnly = !!pr.archivedAt || pr.state !== 'open';
  const fresh = !readOnly && pr.headSha === pr.lastEvaluatedHeadSha && pr.rulesRevision === state.currentRevision;
  const pending = pr.comments.filter(comment => comment.status === 'pending');
  const history = pr.comments.filter(comment => comment.status !== 'pending');
  const uncertain = (pr.publications || []).some(publication => ['unknown', 'publishing'].includes(publication.status));
  const eligible = pending.every(comment => comment.reviewed && comment.headSha === pr.headSha && (!comment.finding.existingDiscussion || comment.allowDuplicate));
  const personalIncomplete = pr.personalReview && !['not-requested', 'completed'].includes(pr.personalReview.status);
  const needsRecheck = pr.comments.filter(comment => comment.status === 'needs-recheck').length;
  const approvalBlocked = !fresh || uncertain || pr.isDraft || personalIncomplete || pr.externalContextIncomplete || needsRecheck || pr.incompleteDiff || pr.openThreads > 0 || pending.some(comment => comment.disposition === 'blocking');
  const hasNote = !!state.notes[pr.key]?.trim();
  const approveAction = `<button data-action="approve" class="${!pending.length && !hasNote && !pr.humanReviewedAt ? 'primary' : ''}" ${approvalBlocked || pr.humanReviewedAt ? 'disabled' : ''}>${icon('check')}Approve PR</button>`;
  const comments = pending.map((comment, index) => `
      <article class="comment" data-comment-id="${escapeHtml(comment.id)}"><div class="comment-header"><span class="comment-location">${comment.sequence || index + 1}. ${escapeHtml(comment.path)}${comment.line ? `:${comment.line}` : ''}</span><span class="status ${comment.disposition === 'blocking' ? 'danger' : ''}">${comment.finding.source === 'ai' ? 'AI · ' : ''}${escapeHtml(comment.finding.severity)} · ${escapeHtml(comment.disposition)}</span></div><div class="comment-content">
      <textarea aria-label="Comment ${index + 1}" ${!fresh ? 'disabled' : ''}>${escapeHtml(comment.body)}</textarea><div class="comment-evidence">${escapeHtml(comment.finding.evidence)}</div>${findingExplanation(comment.finding)}${duplicateWarning(comment)}
      <div class="comment-controls"><div class="comment-options"><select aria-label="Comment location" ${!fresh ? 'disabled' : ''}><option value="inline" ${comment.kind === 'inline' ? 'selected' : ''} ${!comment.line ? 'disabled' : ''}>Inline</option><option value="general" ${comment.kind === 'general' ? 'selected' : ''}>General</option></select><select aria-label="Comment disposition" ${!fresh ? 'disabled' : ''}><option value="blocking" ${comment.disposition === 'blocking' ? 'selected' : ''}>Blocking</option><option value="suggestion" ${comment.disposition === 'suggestion' ? 'selected' : ''}>Suggestion</option></select><label class="check"><input type="checkbox" data-reviewed ${comment.reviewed ? 'checked' : ''} ${!fresh ? 'disabled' : ''}/>Checked by me</label></div>
      <div class="actions"><span class="draft-state muted" data-draft-state aria-live="polite">Saved locally</span><button class="icon-button" data-action="save" title="Save draft locally" aria-label="Save draft locally" ${!fresh ? 'disabled' : ''}>${icon('save')}</button><button class="icon-button" data-action="publish-one" title="Send comment to GitHub" aria-label="Send comment to GitHub" ${!fresh || uncertain || pr.isDraft || !comment.reviewed || comment.finding.existingDiscussion && !comment.allowDuplicate ? 'disabled' : ''}>${icon('send')}</button><button class="icon-button" data-action="delete" title="Delete draft" aria-label="Delete draft" ${readOnly ? 'disabled' : ''}>${icon('trash-2')}</button></div></div></div></article>`).join('');
  const historyEntries = history.map(comment => `<div class="history-entry"><span class="status">${escapeHtml(comment.status)}</span> ${escapeHtml(comment.path)} · ${escapeHtml(comment.headSha.slice(0, 8))}<p>${escapeHtml(comment.body)}</p>${comment.reviewUrl ? `<a href="${escapeHtml(comment.reviewUrl)}" target="_blank" rel="noopener noreferrer">Open published review</a>` : ''}</div>`).join('');
  const sections = {
    comments: { label: `Comments (${pending.length})`, html: `<div class="comment-list">${comments || `<div class="empty-state compact">${icon('clipboard-check')}<h2>No pending comments</h2></div>`}</div>` },
    requirements: { label: 'Requirements', html: requirementsSection(pr) },
    context: { label: 'Context', html: contextSection(pr) },
    analysis: { label: 'AI analysis', html: analysisSection(pr) },
    history: { label: `History (${history.length})`, html: `<div class="history">${historyEntries || '<p class="muted">No archived or published comments.</p>'}</div>` },
  };
  const available = Object.keys(sections).filter(name => ['comments', 'history'].includes(name) || sections[name].html);
  const active = available.includes(state.prSection) ? state.prSection : 'comments';
  const availableSections = Object.fromEntries(available.map(name => [name, true]));
  byId('prContent').innerHTML = `
    <header class="pr-heading"><div><span class="muted">${escapeHtml(pr.owner)}/${escapeHtml(pr.repo)} #${pr.number}</span><h2>${escapeHtml(pr.title)}</h2><div class="pr-meta"><span>Head ${escapeHtml(pr.headSha.slice(0, 8))}</span><span>Updated ${time(pr.updatedAt)}</span><span>Checked ${time(pr.evaluatedAt)}</span><span>${pr.openThreads || 0} unresolved threads</span></div></div><span class="status ${!fresh && !readOnly ? 'warning' : ''}">${escapeHtml(prLabel(pr))}</span></header>
    <div class="pr-links"><a href="${escapeHtml(pr.prUrl)}" target="_blank" rel="noopener noreferrer">${icon('external-link')}Open PR</a>${pr.branchUrl ? `<a href="${escapeHtml(pr.branchUrl)}" target="_blank" rel="noopener noreferrer">${icon('git-branch')}${escapeHtml(pr.branch)}</a>` : ''}<a href="${escapeHtml(pr.prUrl)}/files" target="_blank" rel="noopener noreferrer">${icon('files')}Changed files</a>${pr.state === 'open' ? `<span class="relaunch"><button data-retry-review="${escapeHtml(pr.key)}" title="Run a fresh private review with the options from New review">${icon('rotate-cw')}Review again</button><span id="relaunchOptions" class="muted">${escapeHtml(launchSummary())}</span></span>` : ''}</div>
    ${outcomeCard(pr, { readOnly, fresh, pending, history, personalIncomplete, uncertain, needsRecheck, approvalBlocked })}
    <div class="review-layout"><div class="review-main">
      <div class="section-tabs" role="tablist" aria-label="Review sections">${available.map(name => `<button role="tab" id="section-tab-${name}" data-section="${name}" aria-controls="section-${name}" aria-selected="${name === active}">${escapeHtml(sections[name].label)}</button>`).join('')}</div>
      ${available.map(name => `<div class="section-panel" id="section-${name}" role="tabpanel" aria-labelledby="section-tab-${name}" data-section-panel="${name}" ${name === active ? '' : 'hidden'}>${sections[name].html}</div>`).join('')}
      ${readOnly && !state.notes[pr.key] ? '' : `<section class="submit-review" aria-label="Submit review">${`<label class="field">Review note<textarea id="reviewNote" aria-label="Review note" rows="3" placeholder="Optional general comment for the whole PR" ${readOnly ? 'disabled' : ''}>${escapeHtml(state.notes[pr.key] || '')}</textarea></label>`}${readOnly ? '' : `<div class="review-actions"><button data-action="publish-all" class="${pending.length ? 'primary' : ''}" ${pending.length ? '' : 'hidden'} ${!fresh || uncertain || pr.isDraft || !pending.length || !eligible ? 'disabled' : ''}>${icon('send')}Send comments to GitHub (${pending.length})</button><button data-action="publish-note" class="${!pending.length && hasNote ? 'primary' : ''}" ${hasNote ? '' : 'hidden'} ${!fresh || uncertain || pr.isDraft || !hasNote ? 'disabled' : ''}>${icon('message-square')}Send note to GitHub</button>${pending.length ? `<details class="approval-options"><summary>${icon('ellipsis')}Approval options</summary><div class="actions">${approveAction}<button data-action="approve-comments" ${approvalBlocked || !eligible ? 'disabled' : ''}>${icon('check-check')}Approve with comments</button></div></details>` : approveAction}</div>`}</section>`}
    </div>
    <aside class="review-side">${usedInReview(pr, availableSections)}<section class="changed-files" aria-labelledby="filesHeading"><h3 id="filesHeading">Changed files (${pr.files?.length || 0})</h3><div class="file-list">${(pr.files || []).map(file => `<div><a href="${escapeHtml(file.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(file.path)}</a><div class="file-stats">+${file.additions || 0} / −${file.deletions || 0}</div></div>`).join('')}</div></section></aside></div>`;
  icons();
  if (typeof updateJobControls === 'function') updateJobControls();
}

function draftInput(article) {
  const pr = currentPr();
  const selects = article.querySelectorAll('select');
  return { key: pr.key, id: article.dataset.commentId, headSha: pr.headSha, rulesRevision: pr.rulesRevision,
    body: article.querySelector('textarea').value, kind: selects[0].value, disposition: selects[1].value, reviewed: article.querySelector('[data-reviewed]').checked,
    allowDuplicate: article.querySelector('[data-duplicate]')?.checked === true };
}

async function saveDraft(article) {
  const input = draftInput(article);
  await api('/api/comments/edit', input);
  Object.assign(currentPr().comments.find(comment => comment.id === input.id), input);
  delete article.dataset.dirty;
  article.querySelector('[data-draft-state]').textContent = 'Saved locally';
}

async function flushDrafts(excludeId) {
  for (const article of document.querySelectorAll('[data-comment-id][data-dirty]')) {
    if (article.dataset.commentId !== excludeId) await saveDraft(article);
  }
}

async function changePrVisibility(key) {
  const pr = state.prs.find(entry => entry.key === key);
  if (!pr) throw new Error('Refresh the PR list before changing it');
  const archived = !pr.archivedAt;
  const drafts = pr.comments.filter(comment => ['pending', 'needs-recheck'].includes(comment.status)).length;
  const uncertain = (pr.publications || []).some(publication => ['unknown', 'publishing'].includes(publication.status));
  const message = archived ? `${pr.repo} #${pr.number} will move to Archived. ${drafts} unpublished drafts and review history will be kept. Scheduled checks will skip it. Nothing on GitHub will be deleted.${uncertain ? ' A previous delivery remains unconfirmed.' : ''}`
    : `${pr.repo} #${pr.number} will return to the saved PR list. Open PRs can be checked again by the scheduled reviewer. Nothing will be published by this action.`;
  if (!await confirmAction(archived ? 'Remove PR from list?' : 'Restore PR?', message, archived ? 'Remove' : 'Restore')) return;
  await flushDrafts();
  await api('/api/prs/archive', { key: pr.key, headSha: pr.headSha, archived, confirm: true });
  if (!archived) { state.prFilter = 'workspace'; byId('prListFilter').value = 'workspace'; state.activeKey = pr.key; }
  await refresh(true);
  byId('prTabs').querySelector('[aria-selected=true]')?.focus();
  notice(archived ? 'PR removed from the workspace. Drafts and history remain in Archived.' : 'PR restored to the workspace.');
}

async function publish(ids, event) {
  const pr = currentPr();
  const note = byId('reviewNote')?.value || '';
  if (!await confirmAction(event === 'APPROVE' ? 'Approve PR on GitHub?' : 'Send review to GitHub?', `${ids.length} draft comments${note.trim() ? ' and a general note' : ''} will be sent to ${pr.repo} #${pr.number} at ${pr.headSha.slice(0, 8)} using your authenticated GitHub account.${event === 'APPROVE' ? ' This also submits an approval.' : ''}`, event === 'APPROVE' ? 'Approve' : 'Send')) return;
  await api('/api/reviews/publish', { key: pr.key, headSha: pr.headSha, rulesRevision: pr.rulesRevision, ids, event, note, confirm: true });
  delete state.notes[pr.key];
  notice('Review published.');
  await refresh(true);
}

byId('prContent').addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  action(async () => {
    const pr = currentPr();
    const article = button.closest('[data-comment-id]');
    if (button.dataset.action === 'save') { await saveDraft(article); updateDraftActions(); notice('Draft saved locally.'); }
    else if (button.dataset.action === 'delete') { await flushDrafts(article.dataset.commentId); await api('/api/comments/delete', { key: pr.key, id: article.dataset.commentId }); await refresh(true); notice('Draft deleted locally.'); }
    else if (button.dataset.action === 'publish-one') { await flushDrafts(); await saveDraft(article); await publish([article.dataset.commentId], 'COMMENT'); }
    else if (button.dataset.action === 'publish-note') { await flushDrafts(); await publish([], 'COMMENT'); }
    else if (button.dataset.action === 'recover') { await flushDrafts(); const result = await api('/api/reviews/recover', { key: pr.key }); await refresh(true); notice(result.recovered ? 'Delivery confirmed from GitHub.' : 'No matching review found. Delivery remains unconfirmed.', !result.recovered); }
    else {
      const eventType = button.dataset.action === 'publish-all' ? 'COMMENT' : 'APPROVE';
      const ids = button.dataset.action === 'approve' ? [] : pr.comments.filter(comment => comment.status === 'pending').map(comment => comment.id);
      for (const element of byId('prContent').querySelectorAll('[data-comment-id]')) await saveDraft(element);
      await publish(ids, eventType);
    }
  });
});

byId('prContent').addEventListener('input', event => {
  if (event.target.id === 'reviewNote') { state.notes[currentPr().key] = event.target.value; updateDraftActions(); return; }
  const article = event.target.closest('[data-comment-id]');
  if (!article) return;
  article.dataset.dirty = 'true';
  article.querySelector('[data-draft-state]').textContent = 'Unsaved changes';
  if (event.target.matches('textarea')) { article.querySelector('[data-reviewed]').checked = false; if (article.querySelector('[data-duplicate]')) article.querySelector('[data-duplicate]').checked = false; }
  updateDraftActions();
});

function updateDraftActions() {
  const pr = currentPr();
  if (!pr || pr.archivedAt || pr.state !== 'open') return;
  const inputs = [...byId('prContent').querySelectorAll('[data-comment-id]')].map(draftInput);
  const fresh = !pr.archivedAt && pr.state === 'open' && pr.headSha === pr.lastEvaluatedHeadSha && pr.rulesRevision === state.currentRevision;
  const uncertain = (pr.publications || []).some(entry => ['unknown', 'publishing'].includes(entry.status));
  const duplicateAllowed = input => !pr.comments.find(comment => comment.id === input.id)?.finding.existingDiscussion || input.allowDuplicate;
  const checked = inputs.every(input => input.reviewed && input.body.trim() && duplicateAllowed(input));
  for (const article of byId('prContent').querySelectorAll('[data-comment-id]')) {
    const input = draftInput(article);
    article.querySelector('[data-action=publish-one]').disabled = !fresh || uncertain || !!pr.isDraft || !input.reviewed || !input.body.trim() || !duplicateAllowed(input);
  }
  const personalIncomplete = pr.personalReview && !['not-requested', 'completed'].includes(pr.personalReview.status);
  const approvalBlocked = !fresh || uncertain || pr.isDraft || personalIncomplete || pr.externalContextIncomplete || pr.comments.some(comment => comment.status === 'needs-recheck') || pr.incompleteDiff || pr.openThreads > 0 || inputs.some(input => input.disposition === 'blocking');
  byId('prContent').querySelector('[data-action=publish-all]').disabled = !fresh || uncertain || !!pr.isDraft || !inputs.length || !checked;
  const hasNote = !!state.notes[pr.key]?.trim();
  const sendAll = byId('prContent').querySelector('[data-action=publish-all]');
  const sendNote = byId('prContent').querySelector('[data-action=publish-note]');
  const approve = byId('prContent').querySelector('[data-action=approve]');
  const approveWithComments = byId('prContent').querySelector('[data-action=approve-comments]');
  sendAll.hidden = !inputs.length;
  sendAll.classList.toggle('primary', inputs.length > 0);
  sendNote.disabled = !fresh || uncertain || !!pr.isDraft || !hasNote;
  sendNote.hidden = !hasNote;
  sendNote.classList.toggle('primary', !inputs.length && hasNote);
  approve.disabled = approvalBlocked || !!pr.humanReviewedAt;
  approve.classList.toggle('primary', !inputs.length && !hasNote && !pr.humanReviewedAt);
  if (approveWithComments) approveWithComments.disabled = approvalBlocked || !inputs.length || !checked;
}

byId('prTabs').addEventListener('click', event => {
  const archive = event.target.closest('[data-archive-key]');
  if (archive) { action(() => changePrVisibility(archive.dataset.archiveKey)); return; }
  const tab = event.target.closest('[data-key]');
  if (!tab) return;
  action(async () => { for (const article of document.querySelectorAll('[data-comment-id][data-dirty]')) await saveDraft(article); state.activeKey = tab.dataset.key; showView('reviews'); renderTabs(); byId('prTabs').querySelector('[aria-selected=true]')?.focus(); });
});
byId('prSearch').addEventListener('input', () => { if (!document.querySelector('[data-comment-id][data-dirty]')) renderTabs(); });
byId('prListFilter').addEventListener('change', () => {
  const selected = byId('prListFilter').value;
  byId('prListFilter').value = state.prFilter;
  action(async () => { await flushDrafts(); state.prFilter = selected; byId('prListFilter').value = selected; showView('reviews'); renderTabs(); });
});

function readRuleEditor() {
  if (!state.rules) return;
  state.rules.personalInstructions = byId('personalInstructions').value;
  state.rules.ignoreFiles = byId('ignoredFiles').value.split('\n').map(value => value.trim()).filter(Boolean);
  const rule = state.rules.rules[state.activeRule];
  if (!rule) return;
  byId('ruleEditor').querySelectorAll('[data-field]').forEach(input => {
    rule[input.dataset.field] = input.type === 'checkbox' ? input.checked : input.type === 'number' ? Number(input.value) : input.value;
  });
}

const ruleHelp = {
  reviewIncludeAI: ['Include AI', 'Also send the changed code, your personal instructions and any ticket context to the configured AI reviewer. Without AI, only the structured rules run. You confirm before anything is sent, and results stay as local drafts.'],
  reviewConditions: ['Skip this review when', 'Optional checks made before the analysis starts. If a selected condition is true, the review stops and the reason appears in Recent checks. They apply to this run only, not to the scheduled reviewer, and never relax the checks made before publishing.'],
  scheduleSkipDrafts: ['Skip draft PRs', 'On: draft PRs are ignored until they are marked ready for review. Off: drafts are analyzed too, but their results stay as local drafts. Nothing is ever published to a draft PR.'],
  scheduleRequireChecks: ['Skip PRs whose CI checks are not passing', 'On: PRs with failing or still-running checks wait for a later run. Off: they are analyzed anyway, but nothing is published until all checks pass.'],
  scheduleRequireThreads: ['Skip PRs with unresolved review threads', 'On: PRs with open review conversations are ignored. Off: they are analyzed, and approval stays blocked while any thread is unresolved.'],
  scheduleAutoApprove: ['Approve clean PRs automatically', 'Automatic mode only. On: when nothing is found and every check passes, the agent approves the PR on GitHub as an automated review, clearly marked as not human. Off: the PR shows Approval suggested in your list and you decide.'],
  reviewResult: ['Review result', 'A short summary of the latest analysis: drafts waiting for you, anything that blocks publishing or approval, or a suggestion. It never proves that a PR is correct or safe to merge.'],
  personalInstructions: ['Personal review instructions', 'Additional instructions for AI code review, in any language. They are stored only in this computer\'s ignored local settings, not committed to Git. When an approved AI adapter is connected, both the instructions and relevant PR code are sent to its model; this is not necessarily on-device analysis. Existing structured checks remain active. Exact function-length or complexity limits need reliable static-analysis evidence, not just a model estimate. Saving does not start a scan.', 'Check function length and error handling.\nPrefer small, readable functions.\nVerify that tests cover the change.'],
  enabled: ['Enabled', 'Only enabled rules run. Saving a change triggers a fresh review on the next scan; it does not publish anything by itself.'],
  id: ['Rule ID', 'A unique, stable key using lowercase letters, numbers and hyphens (up to 64 characters). Keep it unchanged when editing an existing rule.', 'debug-logging'],
  name: ['Name', 'A readable name shown in the rule list. It does not change matching or appear automatically in GitHub comments.', 'Debug logging'],
  type: ['Condition', 'Added line: match new lines. Removed line: match deleted lines. Removed symbol: capture a symbol in group 1 and flag it only if no added line captures the same symbol. Removed without replacement: flag removed matches only when no added line matches. Large diff: match when either size threshold is reached.'],
  severity: ['Severity', 'High findings start as blocking drafts and can trigger Request changes in automatic mode. Medium and low findings start as suggestions and can produce an automatic comment. In manual mode, a person can change each draft to Blocking or Suggestion. No findings is not proof that the PR is safe.'],
  filePattern: ['File pattern', 'A case-insensitive regular expression matched against the complete repository-relative path. This is not a glob: do not use *.ts. Do not wrap the expression in / delimiters. Use .* for all files.', '^src/.*\\.(ts|tsx)$'],
  category: ['Category', 'A descriptive grouping stored with findings. It does not change severity, matching or publishing decisions.', 'security, testing, maintainability'],
  pattern: ['Match pattern', 'A case-insensitive regular expression matched against one added or removed diff line, according to Condition. The + or - diff marker is not included. Removed symbol requires a capturing group such as ([A-Za-z0-9_]+). This field is not used by Large diff.', '\\bconsole\\.(log|debug)\\s*\\('],
  ignorePattern: ['Ignore matching lines', 'Optional: suppress a finding when this expression matches that same line. It does not search nearby lines or the entire file.', 'approved logging'],
  excludeFiles: ['Excluded file pattern', 'Optional: skip files matching this expression for this rule only. The global Ignored file patterns apply to every rule.', '(^|/)(__tests__|fixtures)/'],
  fileThreshold: ['File threshold', 'Only used by Large diff. A positive integer: flag a PR when its changed-file count is at least this number. Either threshold is enough to match.', '30'],
  lineThreshold: ['Line threshold', 'Only used by Large diff. A positive integer: flag a PR when added plus deleted lines reach this number. This is change size, not the total number of lines in the files.', '1000'],
  message: ['Finding title', 'The short description stored with a finding. For Removed symbol, {{symbol}} is replaced with the captured name. This is separate from the editable GitHub comment text.', 'Export removed: {{symbol}}'],
  comment: ['Draft comment', 'The proposed GitHub comment, not an instruction to an AI model. Manual reviewers can edit it before publishing. Removed symbol supports {{symbol}} here too.', 'Can we confirm all callers of {{symbol}} have been updated?'],
  ignoredFiles: ['Ignored file patterns', 'One case-insensitive regular expression per line. Matching paths are excluded from every rule. Leave empty to disable global exclusions. These are regexes, not globs; broad patterns can hide real findings.', '\\.generated\\.\n(^|/)(__generated__|generated)/'],
};

function helpControl(name) {
  const [label, description, example] = ruleHelp[name];
  const id = `rule-help-${name}`;
  return `<button type="button" class="help-button" popovertarget="${id}" aria-label="Help for ${label}" title="Help for ${label}">${icon('circle-help')}</button><div id="${id}" class="field-help" popover><h3>${escapeHtml(label)}</h3><p>${escapeHtml(description)}</p>${example ? `<pre>${escapeHtml(example)}</pre>` : ''}</div>`;
}

function ruleField(label, name, control, wide = false) {
  return `<div class="field ${wide ? 'wide' : ''}"><div class="field-heading"><label for="rule-${name}">${label}</label>${helpControl(name)}</div>${control}</div>`;
}

const ruleExamples = [
  {
    title: 'Add a debug-logging check',
    rule: { id: 'debug-logging', name: 'Debug logging', enabled: false, type: 'added', filePattern: '\\.(js|jsx|ts|tsx)$', pattern: '\\bconsole\\.(log|debug)\\s*\\(', severity: 'low', category: 'maintainability', message: 'Debug logging added', comment: 'Can we remove this debug logging, or explain why it is needed?' },
    match: 'console.log(input);',
    extension: 'Extend Match pattern to include warn: \\bconsole\\.(log|debug|warn)\\s*\\(. Set Excluded file pattern to (^|/)scripts/ to leave script logging alone.',
  },
  {
    title: 'Add a focused-test check',
    rule: { id: 'focused-tests', name: 'Focused tests', enabled: false, type: 'added', filePattern: '\\.(test|spec)\\.(js|jsx|ts|tsx)$', pattern: '\\b(describe|it|test)\\.only\\s*\\(', severity: 'high', category: 'testing', message: 'Focused test added', comment: 'Can we remove .only so the full test suite runs?' },
    match: 'test.only("checks a value", () => {});',
    extension: 'Also match .only.each with \\b(describe|it|test)\\.only(?:\\.each)?\\s*\\(. To include tests outside .test/.spec files, broaden File pattern to \\.(js|jsx|ts|tsx)$.',
  },
];

function renderRuleExamples() {
  byId('ruleExamples').innerHTML = `<summary>${icon('book-open')}Rule examples</summary><div class="rule-examples-content">${ruleExamples.map((example, index) => `<article class="rule-example"><h3>${escapeHtml(example.title)}</h3><dl><dt>Condition</dt><dd>Added line</dd><dt>File pattern</dt><dd><code>${escapeHtml(example.rule.filePattern)}</code></dd><dt>Match pattern</dt><dd><code>${escapeHtml(example.rule.pattern)}</code></dd><dt>Matching line</dt><dd><code>${escapeHtml(example.match)}</code></dd><dt>Extend the rule</dt><dd>${escapeHtml(example.extension)}</dd></dl><button type="button" data-example="${index}">${icon('plus')}Use this example</button></article>`).join('')}<p class="muted">Examples are added disabled and unsaved. Review the fields, choose Enabled if appropriate, then save. Neither action starts the reviewer.</p></div>`;
}

function renderRules() {
  if (!state.rules) return;
  byId('rulesVersion').textContent = `Version ${state.rulesRevision}${state.rulesDirty ? ' · unsaved changes' : ''}`;
  byId('ignoredFiles').value = state.rules.ignoreFiles.join('\n');
  byId('personalInstructions').value = state.rules.personalInstructions || '';
  byId('personalProviderStatus').textContent = state.provider.configured ? 'Adapter configured' : 'AI not connected';
  byId('personalProviderStatus').className = `status ${state.provider.configured ? '' : 'warning'}`;
  byId('personalProviderMessage').textContent = state.provider.message;
  byId('ruleList').innerHTML = state.rules.rules.map((rule, index) => `<button data-rule="${index}" class="${index === state.activeRule ? 'active' : ''}"><span>${escapeHtml(rule.name)}</span><span class="status">${rule.enabled ? 'On' : 'Off'}</span></button>`).join('');
  const rule = state.rules.rules[state.activeRule];
  if (!rule) { byId('ruleEditor').innerHTML = '<div class="empty-state"><h2>No rules</h2></div>'; return; }
  const attributes = name => `id="rule-${name}" data-field="${name}" aria-describedby="rule-help-${name}"`;
  const field = (label, name, value, wide = false) => ruleField(label, name, `<input ${attributes(name)} value="${escapeHtml(value)}" spellcheck="false" />`, wide);
  const conditions = { added: 'Added line', removed: 'Removed line', 'removed-symbol': 'Removed symbol', 'removed-without-replacement': 'Removed without replacement', 'large-diff': 'Large diff' };
  byId('ruleEditor').innerHTML = `<div class="rule-editor"><div class="section-heading"><h3>${escapeHtml(rule.name)}</h3><div class="enabled-control"><label class="check"><input ${attributes('enabled')} type="checkbox" ${rule.enabled ? 'checked' : ''}/>Enabled</label>${helpControl('enabled')}</div></div><div class="form-grid">
    ${field('Rule ID', 'id', rule.id)}${field('Name', 'name', rule.name)}
    ${ruleField('Condition', 'type', `<select ${attributes('type')}>${Object.entries(conditions).map(([value, label]) => `<option value="${value}" ${value === rule.type ? 'selected' : ''}>${label}</option>`).join('')}</select>`)}
    ${ruleField('Severity', 'severity', `<select ${attributes('severity')}>${['low', 'medium', 'high'].map(value => `<option ${value === rule.severity ? 'selected' : ''}>${value}</option>`).join('')}</select>`)}
    ${field('File pattern', 'filePattern', rule.filePattern)}${field('Category', 'category', rule.category)}${field('Match pattern', 'pattern', rule.pattern || '', true)}${field('Ignore matching lines', 'ignorePattern', rule.ignorePattern || '')}${field('Excluded file pattern', 'excludeFiles', rule.excludeFiles || '')}
    ${ruleField('File threshold', 'fileThreshold', `<input ${attributes('fileThreshold')} type="number" min="1" value="${rule.fileThreshold || 30}" />`)}${ruleField('Line threshold', 'lineThreshold', `<input ${attributes('lineThreshold')} type="number" min="1" value="${rule.lineThreshold || 1000}" />`)}
    ${field('Finding title', 'message', rule.message, true)}${ruleField('Draft comment', 'comment', `<textarea ${attributes('comment')} rows="4">${escapeHtml(rule.comment)}</textarea>`, true)}
    </div><button id="removeRule">${icon('trash-2')}Remove rule</button></div>`;
  icons();
}

byId('ruleList').addEventListener('click', event => { const button = event.target.closest('[data-rule]'); if (button) { readRuleEditor(); state.activeRule = Number(button.dataset.rule); renderRules(); } });
byId('settingsPanel').addEventListener('input', () => { state.rulesDirty = true; byId('rulesVersion').textContent = `Version ${state.rulesRevision} · unsaved changes`; });
byId('ruleEditor').addEventListener('click', event => { if (event.target.closest('#removeRule')) { readRuleEditor(); state.rules.rules.splice(state.activeRule, 1); state.activeRule = Math.max(0, state.activeRule - 1); state.rulesDirty = true; renderRules(); } });
byId('addRule').addEventListener('click', () => { readRuleEditor(); state.rules.rules.push({ id: `custom-${Date.now()}`, name: 'New rule', enabled: true, type: 'added', filePattern: '.*', pattern: 'TODO', severity: 'low', category: 'maintainability', message: 'Follow-up needed', comment: 'Can we clarify this follow-up?' }); state.activeRule = state.rules.rules.length - 1; state.rulesDirty = true; renderRules(); });
byId('ruleExamples').addEventListener('click', event => {
  const button = event.target.closest('[data-example]');
  if (!button || !state.rules) return;
  readRuleEditor();
  const rule = { ...ruleExamples[Number(button.dataset.example)].rule };
  const baseId = rule.id;
  let suffix = 2;
  while (state.rules.rules.some(existing => existing.id === rule.id)) rule.id = `${baseId}-${suffix++}`;
  state.rules.rules.push(rule);
  state.activeRule = state.rules.rules.length - 1;
  state.rulesDirty = true;
  renderRules();
  notice('Example added disabled. Review it before enabling and saving.');
  byId('rule-id').focus();
});
byId('saveRules').addEventListener('click', () => action(async () => { readRuleEditor(); const result = await api('/api/rules', { document: state.rules, revision: state.rulesRevision }); state.rulesRevision = result.revision; state.currentRevision = result.revision; state.provider = result.personalProvider || state.provider; state.rulesDirty = false; renderRules(); renderTabs(); notice(state.rules.personalInstructions?.trim() && !state.provider.configured ? 'Personal instructions saved locally. AI is not connected; they are not being applied. Existing reviews require revalidation.' : 'Rules saved. Existing reviews require revalidation.'); }));

async function checkConnections(force = false) {
  byId('connectionsCheckedAt').textContent = 'Checking local tools and GitHub identity…';
  const result = await api(`/api/connections${force ? '?refresh=1' : ''}`);
  const labels = { ready: 'Ready · last checked', configured: 'Configured · not verified', unverified: 'Installed · not verified', missing: 'Missing', error: 'Check failed', 'not-configured': 'Not configured', 'not-connected': 'Not connected to app' };
  byId('connectionsCheckedAt').textContent = `Last checked ${time(result.checkedAt)}`;
  byId('connectionList').innerHTML = result.connections.map(connection => `<article class="connection-row"><div class="connection-name"><h3>${escapeHtml(connection.name)}</h3><span class="muted">${escapeHtml(connection.role)}</span></div><span class="status ${connection.status === 'ready' ? 'running' : ['configured', 'unverified', 'error'].includes(connection.status) ? 'warning' : ''}">${escapeHtml(labels[connection.status] || 'Unknown')}</span><p class="connection-detail">${escapeHtml(connection.detail)}</p></article>`).join('');
  byId('connectionRuntime').textContent = result.runtime ? `Runtime: Node ${result.runtime.node} · ${result.runtime.platform}` : '';
}

document.querySelector('.sidebar-nav').addEventListener('click', event => {
  const button = event.target.closest('[data-view]');
  if (!button) return;
  showView(button.dataset.view);
  if (state.view === 'connections') action(() => checkConnections());
});
function openNewReview() {
  showView('new');
  byId('reviewTarget').focus();
}
byId('newReviewButton').addEventListener('click', openNewReview);
byId('prContent').addEventListener('click', event => {
  if (event.target.closest('[data-open-new]')) { openNewReview(); return; }
  const section = event.target.closest('[role=tab][data-section]');
  if (section) { selectSection(section.dataset.section); return; }
  const source = event.target.closest('[data-open-section]');
  if (source) { selectSection(source.dataset.openSection, source.dataset.openTarget); byId(`section-tab-${source.dataset.openSection}`)?.focus(); }
});
byId('reviewRequest').addEventListener('change', () => { if (byId('relaunchOptions')) byId('relaunchOptions').textContent = launchSummary(); });
byId('checkConnections').addEventListener('click', () => action(() => checkConnections(true)));
document.querySelector('.diagnostic-tabs').addEventListener('click', event => { const button = event.target.closest('[data-diagnostic]'); if (!button) return; document.querySelectorAll('[data-diagnostic]').forEach(tab => tab.setAttribute('aria-selected', String(tab === button))); for (const view of ['activity', 'logs', 'status']) byId(`${view}Pane`).hidden = view !== button.dataset.diagnostic; tabStops(); if (button.dataset.diagnostic === 'logs') action(async () => { byId('serviceLogs').textContent = (await api('/api/logs')).logs; }); });

document.addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) || event.target.getAttribute('role') !== 'tab') return;
  const tabs = [...event.target.closest('[role=tablist]').querySelectorAll('[role=tab]')];
  const index = tabs.indexOf(event.target);
  const forward = ['ArrowRight', 'ArrowDown'].includes(event.key);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (forward ? 1 : -1) + tabs.length) % tabs.length;
  event.preventDefault(); tabs[next].focus(); tabs[next].click();
});

const optionInputs = { skipDrafts: 'optionSkipDrafts', requirePassingChecks: 'optionRequireChecks', requireResolvedThreads: 'optionRequireThreads', autoApprove: 'optionAutoApprove' };

function renderScheduleSummary() {
  const options = state.scheduledOptions;
  const rows = [
    options.skipDrafts ? ['check', 'Skips draft PRs'] : ['circle-dashed', 'Reviews draft PRs; their results stay local'],
    options.requirePassingChecks ? ['check', 'Skips PRs whose CI checks are not passing'] : ['circle-dashed', 'Reviews PRs without passing CI; nothing is published until CI passes'],
    options.requireResolvedThreads ? ['check', 'Skips PRs with unresolved review threads'] : ['circle-dashed', 'Reviews PRs with unresolved threads; approval stays blocked'],
    options.autoApprove ? ['check', 'Automatic mode approves clean PRs on GitHub'] : ['circle-dashed', 'Automatic mode only suggests approval; you approve'],
  ];
  byId('scheduleOptionsSummary').innerHTML = rows.map(([name, text]) => `<li>${icon(name)}<span>${escapeHtml(text)}</span></li>`).join('');
}

function startText(mode) {
  if (mode !== 'automatic') return 'The hourly reviewer will collect drafts. Nothing is published until you explicitly confirm a review.';
  return byId('optionAutoApprove').checked
    ? 'The hourly reviewer can publish comments, request changes and approve PRs using your current GitHub account. Existing manual drafts are not published just by switching modes.'
    : 'The hourly reviewer can publish comments and request changes using your current GitHub account. Clean PRs are only marked Approval suggested; you approve them yourself. Existing manual drafts are not published just by switching modes.';
}

async function start(mode) {
  if (state.rulesDirty) throw new Error('Save or discard your unsaved review rules before starting a scan.');
  for (const [key, id] of Object.entries(optionInputs)) byId(id).checked = state.scheduledOptions[key];
  byId('startTitle').textContent = mode === 'automatic' ? 'Start automatic publishing?' : 'Start manual review?';
  byId('startText').textContent = startText(mode);
  byId('startText').dataset.mode = mode;
  byId('startApproval').hidden = mode !== 'automatic';
  const dialog = byId('startDialog');
  dialog.returnValue = '';
  dialog.showModal();
  const confirmed = await new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
  if (!confirmed) return;
  const options = Object.fromEntries(Object.entries(optionInputs).filter(([key]) => mode === 'automatic' || key !== 'autoApprove').map(([key, id]) => [key, byId(id).checked]));
  await api('/api/start', { mode, confirmAutomatic: mode === 'automatic', options });
  await refresh(true);
}
byId('optionAutoApprove').addEventListener('change', () => { byId('startText').textContent = startText(byId('startText').dataset.mode); });
byId('startManual').addEventListener('click', () => action(() => start('manual')));
byId('startAutomatic').addEventListener('click', () => action(() => start('automatic')));
byId('stopService').addEventListener('click', () => action(async () => { await api('/api/stop', {}); await refresh(true); }));
byId('refresh').addEventListener('click', () => action(async () => {
  try { for (const article of document.querySelectorAll('[data-comment-id][data-dirty]')) await saveDraft(article); }
  catch (error) { if (!await confirmAction('Reload without saving local edits?', `${error.message} Current unsaved editor text will be discarded.`, 'Reload')) return; }
  await refresh(true);
}));

async function refresh(force = false) {
  const [status, queue, activity, jobs] = await Promise.all([api('/api/status'), api('/api/prs'), api('/api/activity'), api('/api/jobs').catch(() => null)]);
  if (typeof synchronizeJobState === 'function') synchronizeJobState(jobs?.jobs, status.runInProgress);
  byId('serviceStatus').textContent = `${status.statusLabel} · ${status.mode || 'manual'}${status.runInProgress ? ' · checking' : ''}`;
  byId('serviceStatus').className = `status ${status.launchdLoaded ? status.publishReviews ? 'warning' : 'running' : ''}`;
  byId('scheduleStatus').textContent = byId('serviceStatus').textContent;
  byId('scheduleStatus').className = byId('serviceStatus').className;
  if (status.scheduledOptions) state.scheduledOptions = status.scheduledOptions;
  renderScheduleSummary();
  byId('rawStatus').textContent = status.raw;
  if (!force && currentPr()) {
    const updated = queue.prs.find(pr => pr.key === state.activeKey);
    if (updated && (updated.headSha !== currentPr().headSha || queue.rulesRevision !== state.currentRevision)) notice('The PR or rules changed. Refresh to load the new review; unsaved editor text has been kept.', true);
  }
  byId('activityFeed').innerHTML = (activity.events || []).slice(0, 15).map(event => `<div class="activity-row"><span class="muted">${escapeHtml(time(event.timestamp))}</span><span class="activity-message">${escapeHtml(event.message)}</span>${event.prUrl ? `<a href="${escapeHtml(event.prUrl)}" target="_blank" rel="noopener noreferrer">Open PR</a>` : ''}</div>`).join('') || '<div class="activity-row muted">No activity yet.</div>';
  if (force || (!document.querySelector('[data-comment-id][data-dirty]') && !byId('reviewNote')?.value && !byId('prContent').contains(document.activeElement))) {
    state.prs = queue.prs.sort((first, second) => new Date(second.evaluatedAt) - new Date(first.evaluatedAt)); state.currentRevision = queue.rulesRevision; renderTabs();
  }
  if (!state.viewInitialized) showView(state.prs.some(pr => !pr.archivedAt) ? 'reviews' : 'new');
  if (!state.rules || (force && !state.rulesDirty)) { const rules = await api('/api/rules'); state.rules = rules.document; state.rulesRevision = rules.revision; state.provider = rules.personalProvider || state.provider; renderRules(); }
  icons();
}

window.addEventListener('beforeunload', event => { if (state.rulesDirty || document.querySelector('[data-comment-id][data-dirty]')) { event.preventDefault(); event.returnValue = ''; } });
byId('ignoredFilesHeading').insertAdjacentHTML('beforeend', helpControl('ignoredFiles'));
byId('includeAIHelp').outerHTML = helpControl('reviewIncludeAI');
byId('reviewConditionsHelp').outerHTML = helpControl('reviewConditions');
for (const [row, name] of [['optionSkipDraftsRow', 'scheduleSkipDrafts'], ['optionRequireChecksRow', 'scheduleRequireChecks'], ['optionRequireThreadsRow', 'scheduleRequireThreads'], ['optionAutoApproveRow', 'scheduleAutoApprove']]) byId(row).insertAdjacentHTML('beforeend', helpControl(name));
byId('personalInstructionsHeading').insertAdjacentHTML('beforeend', helpControl('personalInstructions'));
renderRuleExamples();
window.addEventListener('DOMContentLoaded', () => refresh().catch(error => notice(error.message, true)));
setInterval(() => { if (!state.busy && !byId('confirmDialog').open) refresh().catch(error => notice(error.message, true)); }, 15000);