'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { buildPublication, editComment, mergeReview, setReviewArchived } = require('../src/review-queue');
const { analyzeWithRules, rulesRevision, validateRules } = require('../src/review-rules');
const defaults = require('../config/review-rules.json');
const { explainFinding, runSandbox } = require('../src/review-features');
const { manualRequirements } = require('../src/jira-context');

const BASE = process.env.REVIEW_AGENT_TEST_URL || 'http://127.0.0.1:4766';
const SCREENSHOTS = path.join(__dirname, '..', '.state', 'qa');
const openNewReview = page => page.getByRole('button', { name: 'New review', exact: true }).click();
const openSection = (page, name) => page.getByRole('tab', { name, exact: typeof name === 'string' }).click();

async function workspace(viewport, options = {}) {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let rules = structuredClone(defaults);
  const revision = rulesRevision(rules);
  const findings = [
    { ruleId: 'first', file: 'src/validation.js', line: 12, severity: 'low', category: 'maintainability', message: 'Input validation', evidence: 'validate(input)', comment: 'Could we clarify this input validation?' },
    { ruleId: 'second', file: 'src/contract.js', severity: 'high', category: 'breaking-change', message: 'Contract change', evidence: 'export removed', comment: 'Can we confirm the consumers have been updated?' },
    { ruleId: 'third', file: 'src/naming.js', line: 30, severity: 'low', category: 'maintainability', message: 'Naming suggestion', evidence: 'const result = value', comment: 'Could we make this name a little more specific?' },
  ].map(finding => explainFinding(finding, defaults));
  const first = mergeReview(null, { key: 'example/repo#42', owner: 'example', repo: 'repo', number: 42, headSha: 'a'.repeat(40), title: 'Improve input validation', branch: 'feature/input-validation', branchUrl: 'https://github.example/branch', author: 'author', prUrl: 'https://github.example/example/repo/pull/42', files: [{ path: 'src/validation.js', url: 'https://github.example/file', additions: 12, deletions: 3 }], openThreads: 0 }, findings, revision);
  const second = mergeReview(null, { key: 'example/repo#43', owner: 'example', repo: 'repo', number: 43, headSha: 'b'.repeat(40), title: 'Simplify shared configuration', prUrl: 'https://github.example/example/repo/pull/43', files: [], openThreads: 0 }, [], revision);
  first.evaluatedAt = '2026-11-05T12:00:00Z';
  first.updatedAt = '2026-11-05T11:50:00Z';
  second.evaluatedAt = '2026-11-05T11:00:00Z';
  second.updatedAt = '2026-11-05T10:50:00Z';
  const prs = [first, second];
  const publications = [];
  const requests = [];
  const jobs = options.jobs || [];
  const runtime = { mode: 'manual', scheduledOptions: { skipDrafts: true, requirePassingChecks: true, requireResolvedThreads: false, autoApprove: true } };
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (!request.url().startsWith(BASE)) { await route.abort(); return; }
    if (!url.pathname.startsWith('/api/')) { await route.continue(); return; }
    const input = request.method() === 'POST' ? request.postDataJSON() : null;
    requests.push({ path: url.pathname, method: request.method(), input });
    let body;
    try {
      if (url.pathname === '/api/status') body = { statusLabel: 'STOPPED', mode: runtime.mode, launchdLoaded: false, runInProgress: false, raw: 'Launchd: not loaded\nProcess: not running', scheduledOptions: runtime.scheduledOptions };
      else if (url.pathname === '/api/start') { Object.assign(runtime, { mode: input.mode, scheduledOptions: { ...runtime.scheduledOptions, ...input.options } }); body = { ok: true }; }
      else if (url.pathname === '/api/jobs' && input) {
        let result;
        if (input.type === 'sandbox') result = runSandbox(input, rules, { reviewPersonalInstructions: () => ({ status: 'completed', findings: [], limitations: [] }) });
        else if (input.type === 'jira') result = { ...manualRequirements({ issue: input.issue, criteria: 'Keep existing callers working\nAdd validation tests' }), source: 'jira-mcp', related: [], comments: [] };
        else if (input.type === 'ai-check') result = { status: 'completed', message: 'Synthetic AI check passed' };
        else if (input.type === 'review') {
          const requirements = input.jiraJobId ? jobs.find(job => job.id === input.jiraJobId).result : input.criteria ? manualRequirements({ issue: input.issue, criteria: input.criteria }) : null;
          if (requirements) {
            first.requirementsContext = requirements;
            first.personalReview = { status: 'completed', limitations: [], assessment: { criteria: requirements.criteria.map(criterion => ({ id: criterion.id, status: 'not-demonstrated', explanation: 'Additional test evidence is needed.', evidence: [] })), scope: { status: 'unclear', explanation: 'Confirm the intended boundary with the ticket owner.', evidence: [] } } };
          }
          result = { target: first.key, reviewed: 1, skipped: [], message: 'Draft review completed; nothing published.' };
        } else throw new Error('Unsupported mock job');
        body = { id: `job-${jobs.length + 1}`, type: input.type, target: input.target || input.issue || '', status: input.type === 'review' && options.deferReviews ? 'running' : 'completed', result };
        jobs.push(body);
      }
      else if (url.pathname === '/api/jobs') body = { jobs };
      else if (url.pathname.startsWith('/api/jobs/')) {
        if (options.failNextPoll) { options.failNextPoll = false; throw new Error('Temporary status failure'); }
        body = jobs.find(job => job.id === url.pathname.split('/').pop());
        if (!body) throw new Error('Job not found');
      }
      else if (url.pathname === '/api/connections') body = { checkedAt: first.evaluatedAt, runtime: { node: 'v24.0.0', platform: 'darwin' }, connections: [
        { id: 'git', name: 'Git', status: 'ready', role: 'Local repositories', detail: 'git version 2.50.0' },
        { id: 'github', name: 'GitHub CLI', status: 'ready', role: 'PRs and reviews', detail: 'Authenticated as example-user' },
        { id: 'ai', name: 'AI reviewer', status: 'not-configured', role: 'Personal instructions', detail: 'No adapter configured' },
        ...['Jira MCP', 'Confluence MCP', 'Figma MCP'].map(name => ({ name, status: 'not-connected', role: 'Optional context', detail: 'VS Code availability is separate from application access' })),
      ] };
      else if (url.pathname === '/api/prs') body = { prs, rulesRevision: rulesRevision(rules) };
      else if (url.pathname === '/api/activity') body = { events: [{ timestamp: first.evaluatedAt, message: 'Example review completed; waiting for human confirmation', prUrl: first.prUrl }] };
      else if (url.pathname === '/api/logs') body = { logs: 'Example service log' };
      else if (url.pathname === '/api/rules' && !input) body = { document: rules, revision: rulesRevision(rules) };
      else if (url.pathname === '/api/rules') { validateRules(input.document); rules = input.document; body = { revision: rulesRevision(rules) }; }
      else if (url.pathname === '/api/prs/archive') { setReviewArchived(prs.find(pr => pr.key === input.key), input.archived); body = { ok: true }; }
      else if (url.pathname === '/api/comments/edit') { editComment(prs.find(pr => pr.key === input.key), input.id, input); body = { ok: true }; }
      else if (url.pathname === '/api/comments/delete') { prs.find(pr => pr.key === input.key).comments.find(comment => comment.id === input.id).status = 'deleted'; body = { ok: true }; }
      else if (url.pathname === '/api/reviews/publish') {
        const pr = prs.find(entry => entry.key === input.key);
        publications.push(buildPublication(pr, input.ids, input.event, input.note));
        for (const comment of pr.comments.filter(entry => input.ids.includes(entry.id))) comment.status = 'published';
        if (input.event === 'APPROVE') pr.humanReviewedAt = new Date().toISOString();
        body = { ok: true };
      } else throw new Error(`Unexpected test API call: ${url.pathname}`);
      await route.fulfill({ json: body });
    } catch (error) { await route.fulfill({ status: 400, json: { error: error.message } }); }
  });
  try {
    await page.goto(BASE);
    await page.locator('.comment').first().waitFor();
  } catch (error) {
    fs.mkdirSync(SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SCREENSHOTS, 'workspace-load-failure.png'), fullPage: true });
    console.error('Workspace setup errors:', errors);
    await browser.close();
    throw error;
  }
  return { browser, context, page, prs, publications, requests, errors, jobs };
}

test('should retry a skipped check without a saved review using current gates and AI consent', async () => {
  const options = { deferReviews: true, jobs: [{ id: 'old-review', type: 'review', target: 'example/repo#97', status: 'completed', startedAt: '2026-11-17T10:00:00Z',
    result: { reviewed: 0, skipped: [{ reason: 'Unresolved review threads remain' }] } }] };
  const app = await workspace({ width: 1440, height: 1100 }, options);
  try {
    const { page } = app;
    assert.equal(app.prs.some(pr => pr.number === 97), false);
    await openNewReview(page);
    await page.getByText('Recent checks', { exact: true }).click();
    await page.getByText(/Skipped.*Unresolved review threads remain/).waitFor();
    await page.getByRole('button', { name: 'Retry example/repo#97', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(app.requests.filter(request => request.path === '/api/jobs' && request.method === 'POST').length, 0);
    await page.locator('#reviewIncludeAI').uncheck();
    await page.getByRole('button', { name: 'Retry example/repo#97', exact: true }).click();
    await page.getByText('Review in progress · example/repo#97', { exact: true }).waitFor();
    const job = app.requests.find(request => request.input?.type === 'review');
    assert.equal(job.input.target, 'example/repo#97');
    assert.deepEqual(job.input.reviewOptions, { requirePassingChecks: false, requireResolvedThreads: false, skipDrafts: false });
    assert.equal(await page.getByLabel('PR URL or reference', { exact: true }).inputValue(), 'example/repo#97');
    for (const button of await page.getByRole('button', { name: 'Retry example/repo#97', exact: true }).all()) assert.equal(await button.isEnabled(), false);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-retry-history.png'), fullPage: true });
    await page.locator('[role=tab][data-key="example/repo#42"]').click();
    assert.equal(await page.getByRole('button', { name: 'Review again', exact: true }).isEnabled(), false);
    await page.setViewportSize({ width: 390, height: 1100 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-retry-history.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should review a selected PR again while preserving edited drafts and chosen gates', async () => {
  const app = await workspace({ width: 1440, height: 1100 }, { deferReviews: true });
  try {
    const { page } = app;
    await openNewReview(page);
    await page.getByLabel('PR URL or reference', { exact: true }).fill('example/repo#42');
    await page.getByLabel('CI checks are not passing', { exact: true }).check();
    await page.locator('[role=tab][data-key="example/repo#42"]').click();
    assert.match(await page.locator('#relaunchOptions').textContent(), /AI on · skips failing CI/);
    await page.locator('.comment').first().locator('textarea').fill('Keep my edited review concern');
    await page.getByRole('button', { name: 'Review again', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Analyze', exact: true }).click();
    await page.getByText('Review in progress · example/repo#42', { exact: true }).waitFor();
    assert.equal(app.prs[0].comments[0].body, 'Keep my edited review concern');
    const job = app.requests.find(request => request.input?.type === 'review');
    assert.equal(job.input.target, 'example/repo#42');
    assert.equal(job.input.confirmAI, true);
    assert.equal(job.input.reviewOptions.requirePassingChecks, true);
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should not carry another PR ticket input into a repeated review', async () => {
  const app = await workspace({ width: 1440, height: 1100 });
  try {
    const { page } = app;
    await openNewReview(page);
    await page.getByLabel('PR URL or reference', { exact: true }).fill('example/other#88');
    await page.locator('.ticket-options>summary').click();
    await page.getByLabel('Jira issue', { exact: true }).fill('PROJ-88');
    await page.getByLabel('Acceptance criteria', { exact: true }).fill('Criteria for another PR');
    await page.locator('[role=tab][data-key="example/repo#42"]').click();
    await page.getByRole('button', { name: 'Review again', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(await page.getByLabel('Jira issue', { exact: true }).inputValue(), 'PROJ-88');
    assert.equal(app.requests.filter(request => request.path === '/api/jobs' && request.method === 'POST').length, 0);
    await page.getByRole('button', { name: 'Review again', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Switch PR', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Analyze', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('notice').textContent.includes('Draft review completed'));
    const job = app.requests.find(request => request.input?.type === 'review');
    assert.equal(job.input.target, 'example/repo#42');
    assert.equal(job.input.issue, '');
    assert.equal(job.input.criteria, '');
    assert.equal(job.input.jiraJobId, null);
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should send unchecked launch gates by default and accept explicit per-review choices', async () => {
  const app = await workspace({ width: 1440, height: 1100 });
  try {
    const { page } = app;
    await openNewReview(page);
    for (const name of ['CI checks are not passing', 'Review threads are unresolved', 'PR is a draft']) assert.equal(await page.getByLabel(name, { exact: true }).isChecked(), false);
    await page.locator('#reviewIncludeAI').uncheck();
    await page.getByLabel('PR URL or reference', { exact: true }).fill('example/repo#42');
    await page.getByRole('button', { name: 'Review privately', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('notice').textContent.includes('Draft review completed'));
    const first = app.requests.find(request => request.input?.type === 'review');
    assert.deepEqual(first.input.reviewOptions, { requirePassingChecks: false, requireResolvedThreads: false, skipDrafts: false });
    await page.locator('.comment').first().waitFor();
    await openNewReview(page);
    for (const name of ['CI checks are not passing', 'Review threads are unresolved', 'PR is a draft']) await page.getByLabel(name, { exact: true }).check();
    await page.getByRole('button', { name: 'Review privately', exact: true }).click();
    await page.waitForFunction(() => !state.busy);
    const last = app.requests.filter(request => request.input?.type === 'review').at(-1);
    assert.deepEqual(last.input.reviewOptions, { requirePassingChecks: true, requireResolvedThreads: true, skipDrafts: true });
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-manual-review-options.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 1100 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-manual-review-options.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should block new launches through a running review, reload and polling errors', async () => {
  const options = { deferReviews: true };
  const app = await workspace({ width: 1440, height: 1100 }, options);
  try {
    const { page } = app;
    await openNewReview(page);
    await page.locator('#reviewIncludeAI').uncheck();
    await page.getByLabel('PR URL or reference', { exact: true }).fill('example/repo#42');
    await page.getByRole('button', { name: 'Review privately', exact: true }).click();
    await page.getByText('Review in progress · example/repo#42', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Review privately', exact: true }).isEnabled(), false);
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.waitForFunction(() => !state.busy);
    assert.equal(await page.getByRole('button', { name: 'Review privately', exact: true }).isEnabled(), false);
    await page.reload();
    await page.getByText('Review in progress · example/repo#42', { exact: true }).waitFor();
    await openNewReview(page);
    assert.equal(await page.getByRole('button', { name: 'Review privately', exact: true }).isEnabled(), false);
    options.failNextPoll = true;
    await page.getByText(/new tasks remain blocked while reconnecting/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Review privately', exact: true }).isEnabled(), false);
    await page.getByRole('tab', { name: 'Sandbox', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: 'Test saved rules', exact: true }).isEnabled(), false);
    await openNewReview(page);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-running-review.png'), fullPage: true });
    app.jobs[0].status = 'completed';
    await page.waitForFunction(() => !document.querySelector('#reviewRequest button[type=submit]').disabled);
    assert.equal(app.requests.filter(request => request.path === '/api/jobs' && request.method === 'POST').length, 1);
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should keep draft PR analysis editable without enabling GitHub publication', async () => {
  const app = await workspace({ width: 1440, height: 1100 });
  try {
    const { page } = app;
    app.prs[0].isDraft = true;
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.getByText(/Draft PR · local analysis only/).waitFor();
    const first = page.locator('.comment').first();
    await first.locator('textarea').fill('A private draft-only concern');
    await first.getByRole('button', { name: 'Save draft locally', exact: true }).click();
    for (const comment of await page.locator('.comment').all()) await comment.getByLabel('Checked by me').check();
    assert.equal(await first.getByRole('button', { name: 'Send comment to GitHub', exact: true }).isEnabled(), false);
    assert.equal(await page.getByRole('button', { name: 'Send comments to GitHub (3)', exact: true }).isEnabled(), false);
    await page.getByLabel('Review note', { exact: true }).fill('Local note for a draft PR');
    assert.equal(await page.getByRole('button', { name: 'Send note to GitHub', exact: true }).isEnabled(), false);
    assert.equal(app.prs[0].comments[0].body, 'A private draft-only concern');
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should remove and restore saved PR tabs without losing edits or merged reviews', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    await page.locator('.comment').first().locator('textarea').fill('Keep this unsaved human edit');
    await page.getByRole('button', { name: 'Remove repo #42 from list', exact: true }).click();
    assert.match(await page.getByRole('dialog').textContent(), /Nothing on GitHub will be deleted/);
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(app.requests.filter(request => request.path === '/api/prs/archive').length, 0);
    await page.getByRole('button', { name: 'Remove repo #42 from list', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('prCount').textContent === '1');
    assert.equal(app.prs[0].comments[0].body, 'Keep this unsaved human edit');
    assert.ok(app.prs[0].archivedAt);
    assert.equal(await page.locator('[role=tab][data-key="example/repo#42"]').count(), 0);
    await page.reload();
    await page.locator('[role=tab][data-key="example/repo#43"]').waitFor();
    assert.equal(await page.locator('[role=tab][data-key="example/repo#42"]').count(), 0);
    await page.getByLabel('PR list', { exact: true }).selectOption('archived');
    await page.getByRole('button', { name: 'Restore repo #42', exact: true }).waitFor();
    assert.equal(await page.locator('.comment').first().locator('textarea').inputValue(), 'Keep this unsaved human edit');
    assert.equal(await page.getByRole('button', { name: 'Send comments to GitHub (3)', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Restore repo #42', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Restore', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('prCount').textContent === '2');
    assert.equal(app.prs[0].archivedAt, null);
    app.prs[1].state = 'closed';
    app.prs[1].mergedAt = '2026-11-11T09:00:00Z';
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.getByRole('tab', { name: /Simplify shared configuration.*Merged/ }).waitFor();
    await page.getByLabel('PR list', { exact: true }).selectOption('closed');
    await page.getByText('Merged on GitHub · saved review is read-only.', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Approve PR', exact: true }).count(), 0);
    assert.equal(await page.getByLabel('Review note', { exact: true }).count(), 0);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-pr-list-management.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 1200 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-pr-list-management.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.getByRole('button', { name: 'Remove repo #43 from list', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByText('No closed or merged pull requests', { exact: true }).waitFor();
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should keep many removable PR tabs contained and preserve keyboard navigation', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    for (let number = 44; number < 54; number += 1) app.prs.push({ ...structuredClone(app.prs[1]), key: `example/repo#${number}`, number,
      title: `A long saved pull request title for checking tab layout and removal ${number}` });
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('prCount').textContent === '12');
    await page.waitForFunction(() => !state.busy);
    await page.locator('[role=tab][data-key="example/repo#42"]').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.getElementById('prTabs').querySelector('[role=tab][aria-selected=true]').dataset.key === 'example/repo#43');
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.getElementById('prTabs').querySelector('[role=tab][aria-selected=true]').dataset.key === 'example/repo#42');
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-many-pr-tabs.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 1200 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const target = page.getByRole('button', { name: 'Remove repo #53 from list', exact: true });
    await target.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-many-pr-tabs.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await target.click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('prCount').textContent === '11');
    assert.ok(app.prs.find(pr => pr.number === 53).archivedAt);
    assert.equal(await page.locator('#prTabs [role=tab][aria-selected=true]').getAttribute('data-key'), 'example/repo#42');
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should keep review controls focused and distinguish local saving from GitHub sending', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    app.prs[0].personalReview = { status: 'completed', limitations: [], verificationNotes: ['Tests were not executed.'], coverage: {
      selectedFiles: 3, coveredBatches: 1, totalBatches: 1, completedBatches: 1, batches: [], uncovered: [],
    } };
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.getByRole('tab', { name: 'AI analysis', exact: true }).waitFor();
    assert.equal(await page.getByRole('tab', { name: 'AI analysis', exact: true }).getAttribute('aria-selected'), 'false');
    assert.match(await page.getByRole('region', { name: 'Review result' }).textContent(), /3 draft comments to check/);
    assert.equal(await page.locator('.review-coverage').isVisible(), false);
    assert.equal(await page.locator('.comment').first().isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Start manual', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Start automatic', exact: true }).count(), 0);
    assert.equal(await page.locator('.diagnostics').getAttribute('open'), null);
    const first = page.locator('.comment').first();
    await first.locator('textarea').fill('Save this draft only on my computer');
    assert.equal(await first.getByText('Unsaved changes', { exact: true }).isVisible(), true);
    await first.getByRole('button', { name: 'Save draft locally', exact: true }).click();
    await first.getByText('Saved locally', { exact: true }).waitFor();
    assert.equal(app.prs[0].comments[0].body, 'Save this draft only on my computer');
    assert.equal(app.publications.length, 0);
    for (const comment of await page.locator('.comment').all()) await comment.getByLabel('Checked by me').check();
    assert.equal(await page.locator('.review-actions>.primary:visible').count(), 1);
    await page.getByRole('button', { name: 'Send comments to GitHub (3)', exact: true }).click();
    await page.getByRole('dialog').getByRole('heading', { name: 'Send review to GitHub?', exact: true }).waitFor();
    assert.equal(app.publications.length, 0);
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(app.publications.length, 0);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-focused-review.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 1200 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-focused-review.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.locator('[data-key="example/repo#43"]').click();
    assert.equal(await page.getByRole('button', { name: 'Send comments to GitHub (0)', exact: true }).count(), 0);
    assert.equal(await page.locator('.review-actions>.primary:visible').textContent(), 'Approve PR');
    await page.getByLabel('Review note', { exact: true }).fill('A general comment for GitHub');
    assert.equal(await page.locator('.review-actions>.primary:visible').textContent(), 'Send note to GitHub');
    await page.getByLabel('Review note', { exact: true }).fill('');
    assert.equal(await page.locator('.review-actions>.primary:visible').textContent(), 'Approve PR');
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    assert.equal(await page.getByRole('region', { name: 'Scheduled reviewer', exact: true }).isVisible(), true);
    assert.match(await page.locator('#scheduleStatus').textContent(), /STOPPED.*manual/);
    await page.getByRole('button', { name: 'Start automatic', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-schedule-settings.png'), fullPage: true });
    await page.getByText('Service diagnostics', { exact: true }).click();
    await page.getByRole('tab', { name: 'Service logs', exact: true }).click();
    await page.getByText('Example service log', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Last status', exact: true }).click();
    assert.match(await page.locator('#rawStatus').textContent(), /not running/);
    assert.equal(app.requests.some(request => request.path === '/api/start' || request.path === '/api/reviews/publish'), false);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should group saved PRs by review date and summarize a review without comments', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    app.prs[0].evaluatedAt = new Date().toISOString();
    app.prs[1].evaluatedAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    app.prs.push({ ...structuredClone(app.prs[1]), key: 'example/repo#44', number: 44, title: 'An older saved review', evaluatedAt: '2026-01-05T11:00:00Z' });
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('prCount').textContent === '3');
    const groups = await page.locator('#prTabs .pr-group-label').allTextContents();
    assert.deepEqual(groups, ['Today', 'Yesterday', 'Earlier']);
    await page.locator('[role=tab][data-key="example/repo#43"]').click();
    const result = await page.getByRole('region', { name: 'Review result' }).textContent();
    assert.match(result, /No comments from this review/);
    assert.match(result, /not proof that the PR is correct or safe to merge/);
    assert.match(await page.getByRole('region', { name: 'Used in this review' }).textContent(), /No Jira, Wiki or PR discussion context was used/);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-clean-review.png'), fullPage: true });
    await page.getByRole('button', { name: 'Remove repo #44 from list', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('prCount').textContent === '2');
    assert.deepEqual(await page.locator('#prTabs .pr-group-label').allTextContents(), ['Today', 'Yesterday']);
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should show active scheduled conditions and let the user change them when starting', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    const summary = page.locator('#scheduleOptionsSummary');
    assert.match(await summary.textContent(), /Skips draft PRs/);
    assert.match(await summary.textContent(), /Automatic mode approves clean PRs/);
    await page.getByRole('button', { name: 'Start automatic', exact: true }).click();
    const dialog = page.getByRole('dialog');
    assert.equal(await dialog.getByLabel('Skip draft PRs', { exact: true }).isChecked(), true);
    assert.equal(await dialog.getByLabel('Approve clean PRs automatically', { exact: true }).isChecked(), true);
    await dialog.getByRole('button', { name: 'Help for Approve clean PRs automatically', exact: true }).click();
    assert.match(await page.locator('.field-help:popover-open').textContent(), /Approval suggested/);
    await page.keyboard.press('Escape');
    await dialog.getByLabel('Skip draft PRs', { exact: true }).uncheck();
    await dialog.getByLabel('Approve clean PRs automatically', { exact: true }).uncheck();
    assert.doesNotMatch(await dialog.textContent(), /request changes and approve PRs/);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-start-options.png'), fullPage: true });
    await dialog.getByRole('button', { name: 'Start', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('scheduleOptionsSummary').textContent.includes('only suggests approval'));
    const start = app.requests.find(request => request.path === '/api/start');
    assert.equal(start.input.confirmAutomatic, true);
    assert.deepEqual(start.input.options, { skipDrafts: false, requirePassingChecks: true, requireResolvedThreads: false, autoApprove: false });
    assert.match(await summary.textContent(), /Reviews draft PRs; their results stay local/);
    await page.getByRole('button', { name: 'Start manual', exact: true }).click();
    assert.equal(await page.getByRole('dialog').getByLabel('Approve clean PRs automatically', { exact: true }).isVisible(), false);
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(app.requests.filter(request => request.path === '/api/start').length, 1);
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should mark suggested and automatic approvals without treating them as human approval', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    const [, clean] = app.prs;
    clean.approvalSuggestion = { headSha: clean.headSha, rulesRevision: clean.rulesRevision, suggestedAt: clean.evaluatedAt };
    clean.checksStatus = 'passing';
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.getByRole('tab', { name: /Simplify shared configuration.*Approval suggested/ }).click();
    const result = page.getByRole('region', { name: 'Review result' });
    assert.match(await result.textContent(), /Approval suggested/);
    assert.match(await result.textContent(), /Approving is your decision/);
    assert.equal(await page.locator('.review-actions>.primary:visible').textContent(), 'Approve PR');
    assert.equal(clean.humanReviewedAt, null);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-approval-suggested.png'), fullPage: true });
    clean.publications = [{ origin: 'automatic', event: 'APPROVE', status: 'published', headSha: clean.headSha }];
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.getByRole('tab', { name: /Simplify shared configuration.*Auto-approved/ }).waitFor();
    assert.match(await result.textContent(), /not a human review/);
    clean.checksStatus = 'failing';
    clean.publications = [];
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.getByText(/CI checks were failing when this review ran/).waitFor();
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should edit, delete and publish only remaining drafts in Edge', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    fs.mkdirSync(SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-review.png'), fullPage: true });
    await page.locator('.comment').nth(1).getByRole('button', { name: 'Delete draft', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.comment').length === 2);
    const first = page.locator('.comment').first();
    await first.locator('textarea').fill('My optional suggestion');
    await first.getByLabel('Checked by me').check();
    await page.locator('.comment').nth(1).getByLabel('Checked by me').check();
    assert.equal(await page.getByRole('button', { name: 'Send comments to GitHub (2)', exact: true }).isEnabled(), true);
    await page.getByRole('button', { name: 'Send comments to GitHub (2)', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Send', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.comment').length === 0);
    assert.equal(app.publications.length, 1);
    assert.equal(app.publications[0].event, 'COMMENT');
    assert.equal(app.publications[0].comments.length, 2);
    assert.equal(app.publications[0].comments[0].body, 'My optional suggestion');
    assert.equal(app.prs[0].comments.filter(comment => comment.status === 'deleted').length, 1);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should require duplicate acknowledgement and show context and validation diagnostics', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    app.prs[0].comments[0].finding.existingDiscussion = { id: 99, url: 'https://github.example/comment/99', author: 'reviewer', reason: 'A related review note already exists.' };
    app.prs[0].enrichmentContext = { issues: [{ key: 'PROJ-123', title: 'Migration', description: 'The new contract is intentional', comments: ['Use the new API'], related: [] }], documents: [{ id: '42', title: 'Migration guide', excerpt: 'Version-specific API details', version: 6, truncated: true }], limitations: [] };
    app.prs[0].personalReview = { status: 'completed', limitations: [], coverage: { selectedFiles: 1, reviewedFiles: [], uncovered: [], batches: [{ index: 1, status: 'completed', files: [], validation: { repaired: [{ file: 'src/code.js', reason: 'Mapped to a unique changed line' }], rejected: [] } }], totalBatches: 1, completedBatches: 1 } };
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.getByRole('link', { name: 'Open existing note' }).waitFor();
    for (const comment of await page.locator('.comment').all()) await comment.getByLabel('Checked by me').check();
    assert.equal(await page.getByRole('button', { name: 'Send comments to GitHub (3)', exact: true }).isEnabled(), false);
    await page.getByLabel('This draft raises a materially new concern', { exact: true }).check();
    assert.equal(await page.getByRole('button', { name: 'Send comments to GitHub (3)', exact: true }).isEnabled(), true);
    await page.locator('.comment').first().getByRole('button', { name: 'Save draft locally', exact: true }).click();
    assert.equal(app.prs[0].comments[0].allowDuplicate, true);
    const used = page.getByRole('region', { name: 'Used in this review' });
    assert.match(await used.textContent(), /Jira PROJ-123/);
    await used.getByRole('button', { name: /Confluence.*Migration guide/ }).click();
    assert.equal(await page.getByRole('tab', { name: 'Context', exact: true }).getAttribute('aria-selected'), 'true');
    assert.equal(await page.getByText('Version-specific API details', { exact: true }).isVisible(), true);
    await openSection(page, 'AI analysis');
    await page.getByText('AI finding validation', { exact: true }).click();
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-review-context.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 1200 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-review-context.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should approve with optional inline and general comments and preserve PR notes', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    await page.getByLabel('Review note', { exact: true }).fill('General review note');
    await page.locator('[data-key="example/repo#43"]').click();
    await page.locator('[data-key="example/repo#42"]').click();
    assert.equal(await page.getByLabel('Review note', { exact: true }).inputValue(), 'General review note');
    await page.locator('.comment').nth(1).getByLabel('Comment disposition').selectOption('suggestion');
    for (const comment of await page.locator('.comment').all()) await comment.getByLabel('Checked by me').check();
    await page.getByText('Approval options', { exact: true }).click();
    await page.getByRole('button', { name: 'Approve with comments', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Approve', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.comment').length === 0);
    assert.equal(app.publications[0].event, 'APPROVE');
    assert.equal(app.publications[0].comments.length, 2);
    assert.match(app.publications[0].body, /General review note/);
    assert.match(app.publications[0].body, /consumers/);
    assert.ok(app.prs[0].humanReviewedAt);
    assert.deepEqual(app.errors, []);
  } catch (error) {
    await app.page.screenshot({ path: path.join(SCREENSHOTS, 'approval-failure.png'), fullPage: true });
    console.error('Browser errors:', app.errors);
    throw error;
  } finally { await app.browser.close(); }
});

test('should validate custom rules and keep mobile layout within its viewport', async () => {
  const app = await workspace({ width: 390, height: 1000 });
  try {
    const { page } = app;
    fs.mkdirSync(SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-review.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Add rule', exact: true }).click();
    await page.getByLabel('Match pattern', { exact: true }).fill('(a+)+$');
    await page.getByRole('button', { name: 'Save rules', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('notice').textContent.includes('unsafe'));
    await page.getByLabel('Match pattern', { exact: true }).fill('TODO');
    await page.getByRole('button', { name: 'Save rules', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('notice').textContent.includes('Rules saved'));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-settings.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-settings.png'), fullPage: true });
    await page.getByRole('button', { name: 'Start automatic', exact: true }).click();
    assert.match(await page.getByRole('dialog').textContent(), /approve PRs/);
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
    assert.equal(app.requests.some(request => request.path === '/api/start'), false);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should publish one draft without losing other edits and send a general note separately', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    await page.locator('.comment').first().locator('textarea').fill('First edited suggestion');
    await page.locator('.comment').nth(2).locator('textarea').fill('Another unsaved edit');
    await page.locator('.comment').first().getByRole('button', { name: 'Save draft locally', exact: true }).click();
    assert.equal(await page.locator('.comment').nth(2).locator('textarea').inputValue(), 'Another unsaved edit');
    await page.locator('.comment').first().getByLabel('Checked by me').check();
    await page.locator('.comment').first().getByRole('button', { name: 'Send comment to GitHub', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Send', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.comment').length === 2);
    assert.equal(app.publications[0].comments.length, 1);
    assert.equal(app.prs[0].comments[2].body, 'Another unsaved edit');
    await page.getByLabel('Review note', { exact: true }).fill('Standalone general note');
    await page.getByRole('button', { name: 'Send note to GitHub', exact: true }).click();
    const sent = page.waitForResponse(response => response.url().endsWith('/api/reviews/publish') && response.request().method() === 'POST');
    await page.getByRole('dialog').getByRole('button', { name: 'Send', exact: true }).click();
    await sent;
    assert.equal(app.publications[1].event, 'COMMENT');
    assert.equal(app.publications[1].comments.length, 0);
    assert.equal(app.publications[1].body, 'Standalone general note');
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should explain every rule field and add disabled examples without saving or starting a scan', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    const labels = ['Personal review instructions', 'Ignored file patterns', 'Enabled', 'Rule ID', 'Name', 'Condition', 'Severity', 'File pattern', 'Category', 'Match pattern', 'Ignore matching lines', 'Excluded file pattern', 'File threshold', 'Line threshold', 'Finding title', 'Draft comment'];
    for (const label of labels) {
      const help = page.getByRole('button', { name: `Help for ${label}`, exact: true });
      assert.equal(await help.count(), 1);
      await help.focus();
      await page.keyboard.press('Enter');
      const popover = page.locator('.field-help:popover-open');
      assert.equal(await popover.getByRole('heading', { name: label, exact: true }).count(), 1);
      assert.ok((await popover.locator('p').textContent()).length > 40);
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.field-help:popover-open').count(), 0);
    }
    await page.locator('#ruleExamples summary').click();
    const examples = await page.evaluate(() => ruleExamples.map(example => ({ rule: example.rule, match: example.match })));
    for (const example of examples) {
      const document = { version: 1, ignoreFiles: [], rules: [{ ...example.rule, enabled: true }] };
      const result = analyzeWithRules([{ filename: 'src/sample.test.ts', patch: `@@ -0,0 +1 @@\n+${example.match}` }], document);
      assert.equal(result.findings.length, 1);
    }
    await page.locator('.rule-example').first().getByRole('button', { name: 'Use this example', exact: true }).click();
    assert.equal(await page.getByLabel('Rule ID', { exact: true }).inputValue(), 'debug-logging');
    assert.equal(await page.getByLabel('Enabled', { exact: true }).isChecked(), false);
    assert.equal(await page.getByLabel('Match pattern', { exact: true }).inputValue(), '\\bconsole\\.(log|debug)\\s*\\(');
    await page.locator('.rule-example').first().getByRole('button', { name: 'Use this example', exact: true }).click();
    assert.equal(await page.getByLabel('Rule ID', { exact: true }).inputValue(), 'debug-logging-2');
    await page.locator('.rule-example').nth(1).getByRole('button', { name: 'Use this example', exact: true }).click();
    assert.equal(await page.getByLabel('Rule ID', { exact: true }).inputValue(), 'focused-tests');
    assert.equal(app.requests.filter(request => request.method === 'POST').length, 0);
    fs.mkdirSync(SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-settings-help.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.getByRole('button', { name: 'Help for Match pattern', exact: true }).click();
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-settings-help.png'), fullPage: true });
    const bounds = await page.locator('.field-help:popover-open').boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should save multilingual personal instructions without sending code or starting AI', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    // Multilingual instructions are intentional test data: personal instructions may be written in any language.
    const prompt = 'Проверяй функции длиннее 80 строк.\nSprawdzaj złożoność funkcji.\nVérifie la gestion des erreurs.';
    await page.getByLabel('Personal review instructions', { exact: true }).fill(prompt);
    await page.getByRole('button', { name: 'Save rules', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('notice').textContent.includes('AI is not connected'));
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.waitForFunction(expected => document.getElementById('personalInstructions').value === expected, prompt);
    assert.equal(await page.getByLabel('Personal review instructions', { exact: true }).inputValue(), prompt);
    assert.equal(app.requests.filter(request => request.method === 'POST').length, 1);
    assert.equal(app.requests.find(request => request.method === 'POST').path, '/api/rules');
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-personal-instructions.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-personal-instructions.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should show checked CLI and disconnected MCP states without starting reviews', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    await page.getByRole('tab', { name: 'Connections', exact: true }).click();
    await page.locator('.connection-row').first().waitFor();
    assert.equal(await page.locator('.connection-row').count(), 6);
    assert.equal(await page.locator('.connection-row').filter({ hasText: 'Jira MCP' }).getByText('Not connected to app', { exact: true }).count(), 1);
    assert.equal(await page.locator('.connection-row').filter({ hasText: 'AI reviewer' }).getByText('Not configured', { exact: true }).count(), 1);
    await page.getByRole('button', { name: 'Check connections', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('connectionsCheckedAt').textContent.startsWith('Last checked') && !document.getElementById('checkConnections').disabled);
    assert.equal(app.requests.filter(request => request.method === 'POST').length, 0);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-connections.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-connections.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    assert.equal(await page.getByLabel('Personal review instructions', { exact: true }).isVisible(), true);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should review one PR with explicit AI consent and show criterion evidence without publishing', async () => {
  const app = await workspace({ width: 1440, height: 1100 });
  try {
    const { page } = app;
    await openNewReview(page);
    await page.getByLabel('PR URL or reference', { exact: true }).fill('example/repo#42');
    await page.locator('.ticket-options summary').click();
    await page.getByLabel('Jira issue', { exact: true }).fill('PROJ-123');
    await page.getByLabel('Acceptance criteria', { exact: true }).fill('Keep existing callers working');
    await page.getByRole('button', { name: 'Review privately', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Analyze', exact: true }).click();
    await openSection(page, 'Requirements');
    await page.locator('.requirements-evidence').waitFor();
    assert.match(await page.locator('.requirements-evidence').textContent(), /not verified against Jira/);
    assert.match(await page.locator('.requirements-evidence').textContent(), /not-demonstrated/);
    await openSection(page, /^Comments/);
    await page.locator('.comment').first().locator('.finding-explanation summary').click();
    assert.match(await page.locator('.comment').first().locator('.finding-explanation').textContent(), /validate\(input\)/);
    const job = app.requests.find(request => request.input?.type === 'review');
    assert.equal(job.input.confirmAI, true);
    assert.equal(job.input.includeAI, true);
    assert.equal(app.requests.some(request => request.path === '/api/start' || request.path === '/api/reviews/publish'), false);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-requirements-review.png'), fullPage: true });
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should preserve Jira-read provenance when using loaded criteria in a review', async () => {
  const app = await workspace({ width: 1440, height: 1100 });
  try {
    const { page } = app;
    await openNewReview(page);
    await page.locator('.ticket-options summary').click();
    await page.getByLabel('Jira issue', { exact: true }).fill('PROJ-123');
    await page.getByRole('button', { name: 'Read Jira', exact: true }).click();
    await page.waitForFunction(() => document.getElementById('jiraPreview').textContent.includes('Jira MCP'));
    await page.getByLabel('PR URL or reference', { exact: true }).fill('example/repo#42');
    await page.getByRole('button', { name: 'Review privately', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Analyze', exact: true }).click();
    await openSection(page, 'Requirements');
    await page.locator('.requirements-evidence').waitFor();
    assert.match(await page.locator('.requirements-evidence').textContent(), /Read from Jira MCP/);
    const job = app.requests.find(request => request.input?.type === 'review');
    assert.equal(job.input.jiraJobId, 'job-1');
    assert.equal(job.input.criteria, '');
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should test saved rules in the sandbox without PR access or AI by default', async () => {
  const app = await workspace({ width: 390, height: 1000 });
  try {
    const { page } = app;
    await page.getByRole('tab', { name: 'Sandbox', exact: true }).click();
    await page.getByLabel('Code or diff', { exact: true }).fill('eval(input);');
    await page.getByRole('button', { name: 'Test saved rules', exact: true }).click();
    await page.locator('.sandbox-finding').waitFor();
    await page.locator('.sandbox-finding .finding-explanation summary').click();
    assert.match(await page.locator('#sandboxResult').textContent(), /Dynamic code execution/);
    assert.equal(app.requests.find(request => request.input?.type === 'sandbox').input.includeAI, false);
    assert.equal(app.requests.filter(request => request.method === 'POST').length, 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-sandbox.png'), fullPage: true });
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should complete an actual local sandbox worker without a model or GitHub mutation', async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.goto(BASE);
    await page.getByRole('tab', { name: 'Sandbox', exact: true }).click();
    await page.getByLabel('Code or diff', { exact: true }).fill('eval(input);');
    await page.getByRole('button', { name: 'Test saved rules', exact: true }).click();
    await page.waitForFunction(() => /\d+ findings?/.test(document.getElementById('sandboxResult').textContent));
    assert.match(await page.locator('#sandboxResult').textContent(), /never executed or published/);
    const status = await page.request.get(`${BASE}/api/status`);
    assert.equal((await status.json()).publishReviews, false);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-live-sandbox.png'), fullPage: true });
  } finally { await browser.close(); }
});

test('should distinguish verification notes from blocking checks and preserve legacy warnings', async () => {
  const app = await workspace({ width: 1440, height: 1000 });
  try {
    const { page } = app;
    app.prs[0].comments.forEach(comment => { comment.disposition = 'suggestion'; });
    app.prs[0].personalReview = { status: 'completed', limitations: [], verificationNotes: ['Tests were not executed, as instructed.'], coverage: {
      selectedFiles: 23, uncovered: [], coveredBatches: 3, completedBatches: 3, totalBatches: 3, batches: [],
    } };
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    assert.equal(await page.getByRole('tab', { name: 'AI analysis', exact: true }).getAttribute('aria-selected'), 'false');
    await openSection(page, 'AI analysis');
    await page.getByText('Verification notes (1)', { exact: true }).click();
    assert.equal(await page.getByText('Tests were not executed, as instructed.', { exact: true }).isVisible(), true);
    assert.match(await page.getByRole('region', { name: 'AI review coverage' }).textContent(), /3\/3 batches with confirmed file coverage/);
    await page.getByText('Approval options', { exact: true }).click();
    assert.equal(await page.getByRole('button', { name: 'Approve PR', exact: true }).isEnabled(), true);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-verification-notes.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 1200 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-verification-notes.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    app.prs[0].personalReview = { ...app.prs[0].personalReview, status: 'incomplete', limitations: ['Exact complexity could not be measured.'] };
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await page.getByText(/AI review incomplete\./).waitFor();
    assert.match(await page.getByRole('region', { name: 'Review result' }).textContent(), /Review incomplete/);
    await openSection(page, 'AI analysis');
    await page.getByText('All AI limitations', { exact: true }).waitFor();
    await page.getByText('Approval options', { exact: true }).click();
    assert.equal(await page.getByRole('button', { name: 'Approve PR', exact: true }).isEnabled(), false);
    delete app.prs[0].personalReview.coverage.coveredBatches;
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await openSection(page, 'AI analysis');
    await page.getByText(/This saved result predates separate coverage/).waitFor();
    assert.equal(app.prs[0].personalReview.status, 'incomplete');
    assert.equal(app.publications.length, 0);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});

test('should show batch coverage and dependency summaries without implying a full text review', async () => {
  const app = await workspace({ width: 1440, height: 1100 });
  try {
    const { page } = app;
    app.prs[0].personalReview = { status: 'completed', limitations: [], coverage: { selectedFiles: 32, ignoredFiles: [], uncovered: [], totalBatches: 3, completedBatches: 3,
      reviewedFiles: [{ file: 'package-lock.json', kind: 'dependency-summary', units: 2 }, { file: 'src/validation.js', kind: 'full-source', units: 1 }],
      batches: [{ index: 1, status: 'completed', files: ['package-lock.json'], limitations: [] }] } };
    await page.getByRole('button', { name: 'Refresh workspace', exact: true }).click();
    await openSection(page, 'AI analysis');
    await page.getByRole('region', { name: 'AI review coverage' }).waitFor();
    assert.match(await page.getByRole('region', { name: 'AI review coverage' }).textContent(), /3\/3 batches complete/);
    await page.locator('.review-coverage summary').click();
    assert.match(await page.locator('.review-coverage').textContent(), /Structured dependency comparison/);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-batch-coverage.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 1100 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: path.join(SCREENSHOTS, 'mobile-batch-coverage.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(app.errors, []);
  } finally { await app.browser.close(); }
});