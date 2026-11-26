'use strict';

const featureState = { activeJob: null, jiraJobId: null, jiraSnapshot: null, launching: false, jobStatusKnown: false, scanRunning: false, pollTimer: null, reviewJobs: [] };

function updateJobControls() {
  const blocked = state.busy || featureState.launching || !!featureState.activeJob || featureState.scanRunning || !featureState.jobStatusKnown;
  document.querySelectorAll('#reviewRequest button,#sandboxRequest button,#checkAI,#startManual,#startAutomatic,[data-retry-review]').forEach(button => { button.disabled = blocked; });
  byId('reviewRequest').setAttribute('aria-busy', String(!!featureState.activeJob || featureState.launching || featureState.scanRunning));
}

function scheduleJobPoll(id, delay = 1000) {
  clearTimeout(featureState.pollTimer);
  featureState.pollTimer = setTimeout(() => pollJob(id), delay);
}

function trackRunningJob(job) {
  const changed = featureState.activeJob !== job.id;
  featureState.activeJob = job.id;
  featureState.jobStatusKnown = true;
  showJob(job);
  updateJobControls();
  if (changed) scheduleJobPoll(job.id, 300);
}

function synchronizeJobState(jobs, scanRunning) {
  const wasScanning = featureState.scanRunning;
  featureState.scanRunning = scanRunning === true;
  featureState.jobStatusKnown = Array.isArray(jobs);
  if (Array.isArray(jobs)) { featureState.reviewJobs = jobs.filter(job => job.type === 'review'); renderReviewHistory(); }
  const running = Array.isArray(jobs) ? jobs.find(job => job.status === 'running') : null;
  if (running) trackRunningJob(running);
  else if (!featureState.activeJob && featureState.scanRunning) showJob({ type: 'review', status: 'running', target: 'Scheduled reviewer' });
  else if (!featureState.activeJob && wasScanning) { byId('jobProgress').textContent = 'Scheduled reviewer is idle.'; }
  updateJobControls();
}

function showJob(job) {
  if (job.type === 'review' && job.id) {
    featureState.reviewJobs = [job, ...featureState.reviewJobs.filter(entry => entry.id !== job.id)];
    renderReviewHistory();
  }
  byId('jobProgress').hidden = false;
  const names = { review: 'Review', jira: 'Jira context', sandbox: 'Sandbox', 'ai-check': 'AI check' };
  byId('jobProgress').textContent = `${names[job.type] || job.type} ${job.status === 'running' ? 'in progress' : job.status}${job.target ? ` · ${job.target}` : ''}${job.error ? ` · ${job.error}` : ''}`;
  byId('sandboxProgress').textContent = job.type === 'sandbox' ? byId('jobProgress').textContent : '';
}

async function finishJob(job) {
  featureState.activeJob = null;
  featureState.scanRunning = false;
  featureState.jobStatusKnown = true;
  clearTimeout(featureState.pollTimer);
  updateJobControls();
  showJob(job);
  if (job.status !== 'completed') { notice(job.error || 'Operation was interrupted. Existing drafts were retained.', true); return; }
  const result = job.result;
  if (job.type === 'review') {
    if (!document.querySelector('[data-comment-id][data-dirty]') && !byId('reviewNote')?.value) {
      await refresh(true);
      const pr = state.prs.find(pr => pr.prUrl === result.target || pr.key === result.target);
      if (pr) { state.activeKey = pr.key; showView('reviews'); renderTabs(); }
    }
    const skipped = (result.skipped || []).map(entry => entry.reason).join('; ');
    notice([result.message, skipped].filter(Boolean).join(' '), !result.reviewed || result.incompleteAI === true);
  } else if (job.type === 'sandbox') {
    byId('sandboxResult').innerHTML = `<div class="section-heading"><h3>${result.findings.length} ${result.findings.length === 1 ? 'finding' : 'findings'}</h3><span class="muted">Rules ${escapeHtml(result.rulesRevision)}</span></div>${result.personalReview.status !== 'not-requested' ? `<div class="banner">AI: ${escapeHtml(result.personalReview.status)}. ${escapeHtml(result.personalReview.limitations.join(' '))}</div>` : ''}${result.findings.map(finding => `<article class="sandbox-finding"><h3>${escapeHtml(finding.message)}</h3><span class="muted">${escapeHtml(finding.file)}${finding.line ? `:${finding.line}` : ''} · ${escapeHtml(finding.severity)}</span><p>${escapeHtml(finding.comment)}</p>${findingExplanation(finding)}</article>`).join('')}<p class="muted">${escapeHtml(result.limitations.join(' '))}</p>`;
  } else if (job.type === 'jira') {
    featureState.jiraJobId = job.id;
    featureState.jiraSnapshot = result;
    byId('reviewCriteria').value = result.criteria.map(criterion => criterion.text).join('\n');
    byId('jiraPreview').textContent = `${result.key}: ${result.title}. Jira MCP · ${result.criteria.length} criteria · ${result.related.length} related issues · ${result.comments.length} comments. ${result.limitations.join(' ')}`;
  } else if (job.type === 'ai-check') {
    await checkConnections(true);
    notice(result.message);
  }
}

async function pollJob(id) {
  if (featureState.activeJob !== id) return;
  try {
    const job = await api(`/api/jobs/${id}`);
    if (featureState.activeJob !== id) return;
    if (job.status === 'running') { showJob(job); updateJobControls(); scheduleJobPoll(id); }
    else await finishJob(job);
  } catch (error) {
    if (featureState.activeJob !== id) return;
    featureState.jobStatusKnown = false;
    updateJobControls();
    notice(`${error.message} Job status is unavailable; new tasks remain blocked while reconnecting.`, true);
    scheduleJobPoll(id, 3000);
  }
}

async function launchJob(input) {
  if (featureState.activeJob || featureState.launching || featureState.scanRunning || !featureState.jobStatusKnown) throw new Error('Wait until the running operation finishes and its status is verified.');
  if (state.rulesDirty) throw new Error('Save review rules and personal instructions before running a check.');
  const usesAI = input.includeAI === true || input.type === 'ai-check';
  if (usesAI && !await confirmAction('Send context to the AI reviewer?', input.type === 'ai-check'
    ? 'Only a built-in synthetic code sample will be sent. No real PR or ticket is used.'
    : 'The specified PR or sandbox code, your personal instructions, and any supplied ticket context will be sent to the configured model. Results stay as local drafts; nothing is published.', 'Analyze')) return;
  featureState.launching = true;
  updateJobControls();
  try {
    const job = await api('/api/jobs', { ...input, confirmAI: usesAI });
    if (job.status === 'running') trackRunningJob(job);
    else await finishJob(job);
  } catch (error) {
    featureState.jobStatusKnown = false;
    try { await refresh(); } catch {}
    throw error;
  } finally { featureState.launching = false; updateJobControls(); }
}

function privateReviewInput() {
  return { type: 'review', target: byId('reviewTarget').value.trim(), includeAI: byId('reviewIncludeAI').checked,
    issue: byId('reviewIssue').value.trim(), criteria: featureState.jiraJobId ? '' : byId('reviewCriteria').value,
    jiraJobId: featureState.jiraJobId, reviewOptions: { requirePassingChecks: byId('reviewRequireChecks').checked,
      requireResolvedThreads: byId('reviewRequireThreads').checked, skipDrafts: byId('reviewSkipDrafts').checked } };
}

function renderReviewHistory() {
  const recent = featureState.reviewJobs.filter(job => job.target).slice(0, 5);
  byId('reviewHistory').hidden = recent.length === 0;
  byId('reviewHistoryItems').innerHTML = recent.map(job => {
    const status = job.status === 'completed' ? job.result?.reviewed === 0 ? 'Skipped' : job.result?.incompleteAI ? 'Incomplete' : 'Completed'
      : { running: 'In progress', failed: 'Failed', interrupted: 'Interrupted' }[job.status] || job.status;
    const reason = (job.result?.skipped || []).map(entry => entry.reason).join('; ') || job.error || '';
    return `<article class="review-history-row"><div><span class="comment-location">${escapeHtml(job.target)}</span><p class="muted">${escapeHtml(status)} · ${escapeHtml(time(job.completedAt || job.startedAt))}${reason ? ` · ${escapeHtml(String(reason).slice(0, 300))}` : ''}</p></div><button data-retry-review="${escapeHtml(job.target)}" title="Review this PR again" aria-label="Retry ${escapeHtml(job.target)}">${icon('rotate-cw')}Retry</button></article>`;
  }).join('');
  icons();
  updateJobControls();
}

async function retryPrivateReview(target) {
  if (featureState.activeJob || featureState.launching || featureState.scanRunning || !featureState.jobStatusKnown) throw new Error('Wait until the running operation finishes and its status is verified.');
  if (byId('reviewTarget').value.trim() !== target) {
    const hasTicketInput = byId('reviewIssue').value.trim() || byId('reviewCriteria').value.trim() || featureState.jiraJobId;
    if (hasTicketInput && !await confirmAction('Switch PR context?', 'The optional ticket input will be cleared when switching PRs. The selected PR keeps its saved or automatically discovered task context.', 'Switch PR')) return;
    byId('reviewIssue').value = '';
    byId('reviewCriteria').value = '';
    byId('jiraPreview').textContent = '';
    featureState.jiraJobId = null;
    featureState.jiraSnapshot = null;
  }
  byId('reviewTarget').value = target;
  await flushDrafts();
  await launchJob(privateReviewInput());
}

document.addEventListener('click', event => {
  const button = event.target.closest('[data-retry-review]');
  if (button) action(() => retryPrivateReview(button.dataset.retryReview));
});

byId('reviewRequest').addEventListener('submit', event => {
  event.preventDefault();
  action(() => launchJob(privateReviewInput()));
});
byId('loadJira').addEventListener('click', () => action(() => launchJob({ type: 'jira', issue: byId('reviewIssue').value.trim() })));
byId('reviewCriteria').addEventListener('input', () => { featureState.jiraJobId = null; byId('jiraPreview').textContent = 'Criteria edited manually; not verified against Jira.'; });
byId('reviewIssue').addEventListener('input', () => { featureState.jiraJobId = null; featureState.jiraSnapshot = null; byId('jiraPreview').textContent = ''; });
byId('checkAI').addEventListener('click', () => action(() => launchJob({ type: 'ai-check' })));
byId('sandboxRequest').addEventListener('submit', event => {
  event.preventDefault();
  action(() => launchJob({ type: 'sandbox', filename: byId('sandboxFilename').value.trim(), format: byId('sandboxFormat').value,
    code: byId('sandboxCode').value, includeAI: byId('sandboxIncludeAI').checked }));
});
updateJobControls();