#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('node:crypto');
const { analyzeWithRules, patchEntries, rulesRevision } = require('./review-rules');
const { buildPublication, createFindingFingerprint, mergeReview, reconcileFindings } = require('./review-queue');
const { personalProviderStatus, reviewPersonalInstructions } = require('./personal-review');
const { explainFinding } = require('./review-features');
const { prepareReviewContext } = require('./review-context');
const { applyDiscussion, fetchReviewDiscussion, findPublishedFinding } = require('./review-discussion');
const { fetchEnrichment } = require('./review-enrichment');

const ROOT = path.join(__dirname, '..');
const CONFIG_PATH = process.env.REVIEW_AGENT_CONFIG || path.join(ROOT, 'config', 'review-agent.config.json');
const STATE_DIR = process.env.REVIEW_AGENT_STATE_DIR || path.join(ROOT, '.state');
const STATE_PATH = path.join(STATE_DIR, 'reviewed.json');
const TRACKED_STATE_PATH = path.join(STATE_DIR, 'tracked-prs.json');
const LOCK_PATH = path.join(STATE_DIR, 'review-agent.lock');
const ACTIVITY_LOG_PATH = path.join(STATE_DIR, 'activity-log.jsonl');
const REVIEWS_PATH = path.join(STATE_DIR, 'reviews.json');
const RULES_PATH = path.join(STATE_DIR, 'review-rules.json');
const RUNTIME_PATH = path.join(STATE_DIR, 'runtime.json');

function loadRules() {
  return readJson(RULES_PATH, null) || readJson(path.join(ROOT, 'config', 'review-rules.json'), null);
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(temporary, filePath);
}

function appendActivityLog(entry) {
  fs.mkdirSync(path.dirname(ACTIVITY_LOG_PATH), { recursive: true });
  fs.appendFileSync(
    ACTIVITY_LOG_PATH,
    JSON.stringify({ timestamp: new Date().toISOString(), ...entry }) + '\n',
    'utf8',
  );
}

function isPidRunning(pid) {
  if (!pid || Number(pid) <= 0) {
    return false;
  }
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function acquireRunLock() {
  fs.mkdirSync(path.dirname(LOCK_PATH), { recursive: true });

  try {
    const fd = fs.openSync(LOCK_PATH, 'wx');
    const payload = { pid: process.pid, startedAt: new Date().toISOString() };
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.closeSync(fd);
    return { acquired: true, payload };
  } catch (err) {
    if (!err || err.code !== 'EEXIST') {
      throw err;
    }
  }

  const existing = readJson(LOCK_PATH, null);
  if (existing && isPidRunning(existing.pid)) {
    return { acquired: false, existing };
  }

  try {
    fs.unlinkSync(LOCK_PATH);
  } catch {
    return { acquired: false, existing };
  }

  return acquireRunLock();
}

function releaseRunLock() {
  try {
    fs.unlinkSync(LOCK_PATH);
  } catch {
    // noop
  }
}

function runGh(args, stdinText) {
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      input: stdinText || undefined,
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr) : '';
    const stdout = err && err.stdout ? String(err.stdout) : '';
    const details = [stderr, stdout].filter(Boolean).join('\n').trim();
    const failure = new Error(`gh ${args.join(' ')} failed${details ? `: ${details}` : ''}`);
    const httpStatus = details.match(/\(HTTP (\d{3})\)/);
    if (httpStatus) failure.httpStatus = Number(httpStatus[1]);
    throw failure;
  }
}

function ghJson(args, stdinText) {
  const raw = runGh(args, stdinText).trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw);
}

function normalizeRepo(ownerWithName) {
  const idx = ownerWithName.indexOf('/');
  if (idx === -1) {
    return null;
  }
  return { owner: ownerWithName.slice(0, idx), repo: ownerWithName.slice(idx + 1) };
}

function makePrKey(nameWithOwner, number) {
  return `${nameWithOwner}#${number}`;
}

function shouldReReviewTrackedEntry(entry, headSha, rulesRevision = '') {
  return !!headSha && (
    !entry ||
    entry.lastEvaluatedHeadSha !== headSha ||
    entry.rulesRevision !== rulesRevision
  );
}

function parseOnlyPrTarget(target) {
  const text = String(target || '').trim();
  if (!text) {
    return null;
  }

  const fromUrl = text.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i);
  if (fromUrl) {
    return { owner: fromUrl[1], repo: fromUrl[2], number: Number(fromUrl[3]) };
  }

  const fromShort = text.match(/^([^/#\s]+)\/([^#\s]+)#(\d+)$/);
  if (fromShort) {
    return { owner: fromShort[1], repo: fromShort[2], number: Number(fromShort[3]) };
  }

  return null;
}

function matchesOnlyPrTarget(pr, target) {
  if (!target) {
    return true;
  }

  const repoInfo =
    pr && pr.repository && pr.repository.nameWithOwner ? normalizeRepo(pr.repository.nameWithOwner) : null;
  if (!repoInfo) {
    return false;
  }

  return (
    repoInfo.owner === target.owner && repoInfo.repo === target.repo && Number(pr.number) === Number(target.number)
  );
}

function fetchViewerLogin() {
  const user = ghJson(['api', 'user']);
  if (!user || !user.login) {
    throw new Error('Cannot resolve current GitHub user login from gh auth context');
  }
  return user.login;
}

function searchReviewRequestedPrs(login, cfg) {
  if (!cfg.org || cfg.org === 'YOUR_GITHUB_ORG') {
    throw new Error('Set "org" in config/review-agent.config.json to your GitHub organization or user before running scheduled reviews');
  }
  const list = ghJson([
    'search',
    'prs',
    '--owner',
    cfg.org,
    '--review-requested',
    login,
    '--state',
    'open',
    '--limit',
    '100',
    '--json',
    'number,title,url,isDraft,updatedAt,repository,author',
  ]);

  if (!Array.isArray(list)) {
    return [];
  }

  return list
    .filter((node) => {
      if (!node || !node.repository || !node.repository.nameWithOwner) {
        return false;
      }
      if (!cfg.includeDrafts && node.isDraft) {
        return false;
      }
      if (Array.isArray(cfg.ignoreRepos) && cfg.ignoreRepos.includes(node.repository.name)) {
        return false;
      }
      if (
        Array.isArray(cfg.allowRepos) &&
        cfg.allowRepos.length > 0 &&
        !cfg.allowRepos.includes(node.repository.name)
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
}

function fetchPrMeta(owner, repo, number) {
  const pr = ghJson(['api', `repos/${owner}/${repo}/pulls/${number}`]);
  return {
    additions: pr.additions || 0,
    deletions: pr.deletions || 0,
    changedFiles: pr.changed_files || 0,
    headRefOid: pr.head && pr.head.sha ? pr.head.sha : '',
    baseRefOid: pr.base?.sha || '',
    state: pr.state,
    mergedAt: pr.merged_at || null,
    isDraft: !!pr.draft,
    title: pr.title,
    body: typeof pr.body === 'string' ? pr.body.slice(0, 20000) : '',
    updatedAt: pr.updated_at,
    author: pr.user?.login || '',
    branch: pr.head?.ref || '',
    branchUrl: pr.head?.repo?.html_url ? `${pr.head.repo.html_url}/tree/${encodeURIComponent(pr.head.ref)}` : '',
    prUrl: pr.html_url,
  };
}

function fetchTrackedPrCandidates(trackedState, cfg) {
  const nextState = {};
  const candidates = [];
  const errors = [];
  const closed = [];
  const closedDetails = {};

  for (const [key, entry] of Object.entries(trackedState || {})) {
    if (!entry || !entry.owner || !entry.repo || !entry.number) {
      continue;
    }
    if (entry.archivedAt) { nextState[key] = { ...entry }; continue; }

    try {
      const pr = ghJson(['api', `repos/${entry.owner}/${entry.repo}/pulls/${entry.number}`]);
      if (!pr || pr.state !== 'open') {
        closed.push(key);
        closedDetails[key] = { mergedAt: pr?.merged_at || null };
        continue;
      }

      const nameWithOwner =
        pr.base && pr.base.repo && pr.base.repo.full_name ? pr.base.repo.full_name : `${entry.owner}/${entry.repo}`;
      const repoName = pr.base && pr.base.repo && pr.base.repo.name ? pr.base.repo.name : entry.repo;
      const isDraft = !!pr.draft;
      const headRefOid = pr.head && pr.head.sha ? pr.head.sha : '';

      nextState[key] = {
        ...entry,
        prUrl: pr.html_url || entry.prUrl,
        lastSeenHeadSha: headRefOid,
        updatedAt: pr.updated_at || entry.updatedAt,
      };

      if (!cfg.includeDrafts && isDraft) {
        continue;
      }
      if (Array.isArray(cfg.ignoreRepos) && cfg.ignoreRepos.includes(repoName)) {
        continue;
      }
      if (Array.isArray(cfg.allowRepos) && cfg.allowRepos.length > 0 && !cfg.allowRepos.includes(repoName)) {
        continue;
      }

      if (!shouldReReviewTrackedEntry(entry, headRefOid, cfg.rulesRevision || '') && !(cfg.retryPersonalReview && entry.personalReviewStatus !== 'completed')) {
        continue;
      }

      candidates.push({
        number: pr.number,
        title: pr.title,
        url: pr.html_url,
        isDraft,
        updatedAt: pr.updated_at,
        repository: { name: repoName, nameWithOwner },
        author: { login: pr.user && pr.user.login ? pr.user.login : '' },
        source: 'tracked-head-updated',
      });
    } catch (err) {
      nextState[key] = { ...entry, refreshError: true };
      errors.push({ key, message: err && err.message ? err.message : String(err) });
    }
  }

  return { nextState, candidates, errors, closed, closedDetails };
}

function evaluateHeadChecks(owner, repo, headSha) {
  const combined = ghJson(['api', `repos/${owner}/${repo}/commits/${headSha}/status`]);
  const checkRunsResponse = ghJson(['api', `repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=100`]);
  const failing = [];
  const pending = [];

  const statuses = Array.isArray(combined.statuses) ? combined.statuses : [];
  for (const status of statuses) {
    const context = status && status.context ? status.context : 'status-context';
    const state = status && status.state ? status.state : 'unknown';
    if (state === 'pending') {
      pending.push(`${context} (status: pending)`);
    } else if (state === 'failure' || state === 'error') {
      failing.push(`${context} (status: ${state})`);
    }
  }

  const checkRuns =
    checkRunsResponse && Array.isArray(checkRunsResponse.check_runs) ? checkRunsResponse.check_runs : [];
  for (const run of checkRuns) {
    const name = run && run.name ? run.name : 'check-run';
    const status = run && run.status ? run.status : 'unknown';
    const conclusion = run && run.conclusion ? run.conclusion : 'none';

    if (status !== 'completed') {
      pending.push(`${name} (check-run: ${status})`);
      continue;
    }

    if (conclusion !== 'success' && conclusion !== 'neutral' && conclusion !== 'skipped') {
      failing.push(`${name} (check-run: ${conclusion})`);
    }
  }

  return {
    ready: pending.length === 0 && failing.length === 0,
    pending,
    failing,
    totals: { statuses: statuses.length, checkRuns: checkRuns.length },
  };
}

function fetchUnresolvedReviewThreads(owner, repo, number) {
  const unresolved = [];
  let cursor = null;

  for (;;) {
    const query = [
      'query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {',
      '  repository(owner: $owner, name: $repo) {',
      '    pullRequest(number: $number) {',
      '      reviewThreads(first: 100, after: $cursor) {',
      '        pageInfo { hasNextPage endCursor }',
      '        nodes {',
      '          isResolved',
      '          comments(first: 1) { nodes { path url author { login } } }',
      '        }',
      '      }',
      '    }',
      '  }',
      '}',
    ].join('\n');

    const args = [
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      '-F',
      `owner=${owner}`,
      '-F',
      `repo=${repo}`,
      '-F',
      `number=${number}`,
    ];
    if (cursor) {
      args.push('-F', `cursor=${cursor}`);
    }

    const response = ghJson(args);
    const threads =
      response && response.data && response.data.repository && response.data.repository.pullRequest
        ? response.data.repository.pullRequest.reviewThreads
        : null;
    const nodes = threads && Array.isArray(threads.nodes) ? threads.nodes : [];

    for (const node of nodes) {
      if (!node || node.isResolved) {
        continue;
      }
      const comment = node.comments && Array.isArray(node.comments.nodes) ? node.comments.nodes[0] : null;
      unresolved.push({
        author: comment && comment.author && comment.author.login ? comment.author.login : 'unknown',
        path: comment && comment.path ? comment.path : '(unknown path)',
        url: comment && comment.url ? comment.url : '',
      });
    }

    const pageInfo = threads && threads.pageInfo ? threads.pageInfo : null;
    if (!pageInfo || !pageInfo.hasNextPage || !pageInfo.endCursor) {
      break;
    }
    cursor = pageInfo.endCursor;
  }

  return unresolved;
}

function fetchPrFiles(owner, repo, number) {
  const all = [];
  let page = 1;

  for (;;) {
    const chunk = ghJson(['api', `repos/${owner}/${repo}/pulls/${number}/files?per_page=100&page=${page}`]);
    if (!Array.isArray(chunk) || chunk.length === 0) {
      break;
    }
    all.push(...chunk);
    if (chunk.length < 100) {
      break;
    }
    page += 1;
  }

  return all;
}

function looksLikeDependencyPr(pr, files, cfg) {
  const author = (pr.author && pr.author.login) || '';
  const isBot = (cfg.botAuthors || []).includes(author);
  if (!isBot) {
    return false;
  }

  const title = (pr.title || '').toLowerCase();
  const titleLooksDependency =
    title.includes('dependency') || title.includes('dependencies') || title.includes('deps') || title.includes('bump');
  const allowed = new Set(cfg.dependencyFileAllowList || []);
  const filesAreDependencyOnly = files.every((f) => allowed.has(path.basename(f.filename)));
  return titleLooksDependency || filesAreDependencyOnly;
}

function collectAddedLines(patch) {
  if (!patch) {
    return [];
  }
  return patch
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1));
}

function collectAddedLineEntries(patch) {
  if (!patch) {
    return [];
  }

  const entries = [];
  let newLine = null;

  for (const rawLine of patch.split('\n')) {
    const hunk = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }

    if (newLine === null) {
      continue;
    }

    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      entries.push({ line: newLine, text: rawLine.slice(1) });
      newLine += 1;
      continue;
    }

    if (rawLine.startsWith(' ') || rawLine === '') {
      newLine += 1;
    }
  }

  return entries;
}

function collectRemovedLines(patch) {
  if (!patch) {
    return [];
  }
  return patch
    .split('\n')
    .filter((line) => line.startsWith('-') && !line.startsWith('---'))
    .map((line) => line.slice(1));
}

function analyzePullRequest(pr, files, cfg) {
  return analyzeWithRules(files, cfg.rules || loadRules());
}

function fetchPersonalReviewFiles(owner, repo, headSha, files, rules, dependencies = {}) {
  return prepareReviewContext(files, rules, (filename, ref) => {
    const request = dependencies.request || ghJson;
    const encodedPath = filename.split('/').map(encodeURIComponent).join('/');
    try {
      let source = request(['api', `repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`]);
      if (source.size <= 3000000 && source.encoding !== 'base64' && /^[a-f0-9]{40,64}$/.test(source.sha || '')) source = request(['api', `repos/${owner}/${repo}/git/blobs/${source.sha}`]);
      return source;
    } catch { throw new Error(`GitHub could not supply ${filename} at the reviewed commit. Check repository access and connectivity.`); }
  }, { headSha, baseSha: dependencies.baseSha });
}

function humanizeFinding(finding) {
  return finding.comment || finding.message;
}

function buildInlineComments(analysis, limit = 12) {
  const seen = new Set();
  const comments = [];

  for (const finding of analysis.findings) {
    if (!finding.file || !finding.line || finding.file === '(multiple files)') {
      continue;
    }

    const key = `${finding.file}:${finding.line}:${finding.message}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    comments.push({
      path: finding.file,
      line: finding.line,
      side: 'RIGHT',
      body: humanizeFinding(finding),
    });

    if (comments.length >= limit) {
      break;
    }
  }

  return comments;
}

function summarizeFindings(analysis, inlineComments = []) {
  const findings = analysis.findings;
  if (findings.length === 0) {
    return '';
  }

  const inlineKeys = new Set(inlineComments.map((comment) => `${comment.path}:${comment.line}`));
  const bodyFindings = findings.filter((finding) => !inlineKeys.has(`${finding.file}:${finding.line}`));
  const lines = [];

  if (inlineComments.length > 0) {
    lines.push('I left the concrete notes inline where they show up in the diff.');
  } else {
    lines.push('I found a couple things I would like to sort out before approving.');
  }

  for (const finding of bodyFindings.slice(0, 8)) {
    lines.push(`- ${finding.file}: ${humanizeFinding(finding)}`);
  }

  if (bodyFindings.length > 8) {
    lines.push(`- There are ${bodyFindings.length - 8} more similar notes not shown here.`);
  }

  return lines.join('\n');
}

function summarizeOpenThreads(unresolvedThreads, existingBody) {
  const lines = [];
  lines.push('I am going to hold off on approving this for now because there are still unresolved review threads.');
  lines.push(`I see ${unresolvedThreads.length} open thread${unresolvedThreads.length === 1 ? '' : 's'}:`);

  for (const thread of unresolvedThreads.slice(0, 5)) {
    const linkPart = thread.url ? ` (${thread.url})` : '';
    lines.push(`- ${thread.author || 'unknown'} on ${thread.path || '(unknown path)'}${linkPart}`);
  }
  if (unresolvedThreads.length > 5) {
    lines.push(`- Additional open threads not shown: ${unresolvedThreads.length - 5}`);
  }
  if (existingBody && existingBody.trim()) {
    lines.push('', 'Additional automated findings:', existingBody);
  }
  return lines.join('\n');
}

function chooseReviewEvent(analysis) {
  if (analysis.findings.length === 0) {
    return 'APPROVE';
  }
  if (analysis.findings.some((f) => f.severity === 'high')) {
    return 'REQUEST_CHANGES';
  }
  return 'COMMENT';
}

function submitReview(owner, repo, number, body, event, comments = [], headSha = '') {
  const payload = { event, ...(headSha ? { commit_id: headSha } : {}) };
  if (body && body.trim()) {
    payload.body = body;
  }
  if (comments.length > 0) {
    payload.comments = comments;
  }

  try {
    return ghJson(
      ['api', `repos/${owner}/${repo}/pulls/${number}/reviews`, '-X', 'POST', '--input', '-'],
      JSON.stringify(payload),
    );
  } catch (err) {
    if (comments.length === 0) {
      throw err;
    }

    appendActivityLog({
      stage: 'review',
      status: 'inline-comments-fallback',
      message: `Inline review comments were rejected by GitHub; retrying ${owner}/${repo}#${number} as body-only review`,
      repo: `${owner}/${repo}`,
      prNumber: number,
      error: err && err.message ? err.message : String(err),
    });

    const fallbackBody = [
      body && body.trim() ? body.trim() : 'I found a couple things I would like to sort out before approving.',
      '',
      'Inline notes I tried to leave:',
      ...comments.map((comment) => `- ${comment.path}:${comment.line} - ${comment.body}`),
    ].join('\n');

    return ghJson(
      ['api', `repos/${owner}/${repo}/pulls/${number}/reviews`, '-X', 'POST', '--input', '-'],
      JSON.stringify({ event, body: fallbackBody }),
    );
  }
}

function extractReviewUrl(reviewResponse, owner, repo, number) {
  if (!reviewResponse || typeof reviewResponse !== 'object') {
    return `https://github.com/${owner}/${repo}/pull/${number}`;
  }
  if (reviewResponse.html_url) {
    return reviewResponse.html_url;
  }
  if (reviewResponse._links && reviewResponse._links.html && reviewResponse._links.html.href) {
    return reviewResponse._links.html.href;
  }
  if (reviewResponse.id) {
    return `https://github.com/${owner}/${repo}/pull/${number}#pullrequestreview-${reviewResponse.id}`;
  }
  return `https://github.com/${owner}/${repo}/pull/${number}`;
}

function hasCurrentHeadApproval(context, headSha) {
  const decisive = (context.ownReviews || []).filter(review => review.commitId === headSha && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state));
  return decisive.length > 0 && decisive[decisive.length - 1].state === 'APPROVED';
}

function fetchOwnReviews(owner, repo, number) {
  const login = fetchViewerLogin();
  const reviews = [];
  for (let page = 1; ; page += 1) {
    const chunk = ghJson(['api', `repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100&page=${page}`]);
    reviews.push(...chunk.filter(review => review.user?.login === login).map(review => ({ ...review, commitId: review.commit_id })));
    if (chunk.length < 100) break;
  }
  return reviews;
}

function assertPublicationContext(pr, payload, dependencies = {}) {
  const activeRules = dependencies.rules || loadRules();
  const metadata = (dependencies.fetchPrMeta || fetchPrMeta)(pr.owner, pr.repo, pr.number);
  if (metadata.state !== 'open' || metadata.isDraft || metadata.headRefOid !== pr.headSha) throw new Error('PR changed, closed, or became a draft. Run a fresh review before publishing.');
  if (pr.rulesRevision !== (dependencies.rulesRevision || rulesRevision(activeRules))) throw new Error('Review rules changed. Run a fresh review before publishing.');
  const checks = (dependencies.evaluateHeadChecks || evaluateHeadChecks)(pr.owner, pr.repo, pr.headSha);
  if (!checks.ready) throw new Error('Commit checks are failing, pending, or unavailable');
  if (payload.event === 'APPROVE') {
    if ((activeRules.personalInstructions?.trim() || pr.aiRequested) && pr.personalReview?.status !== 'completed') throw new Error('Personal AI instructions have not been verified; approval is blocked');
    if (pr.externalContextIncomplete) throw new Error('External task or review context could not be verified; approval is blocked');
    if (pr.comments?.some(comment => comment.status === 'needs-recheck')) throw new Error('Previous concerns still need rechecking; approval is blocked');
    if (pr.incompleteDiff) throw new Error('Some file patches were unavailable; approval is blocked');
    if ((dependencies.fetchUnresolvedReviewThreads || fetchUnresolvedReviewThreads)(pr.owner, pr.repo, pr.number).length) throw new Error('Resolve existing review threads before approval');
  }
  if (payload.comments.length) {
    const files = (dependencies.fetchPrFiles || fetchPrFiles)(pr.owner, pr.repo, pr.number);
    for (const comment of payload.comments) {
      const file = files.find(entry => entry.filename === comment.path);
      if (!file || !patchEntries(file.patch, 'added').some(entry => entry.line === comment.line)) throw new Error('An inline location is no longer valid. Run a fresh review.');
    }
  }
}

function deliverPublication(pr, payload, ids, origin, save, request = ghJson) {
  const publication = { id: crypto.randomUUID(), headSha: pr.headSha, commentIds: ids, event: payload.event, origin, status: 'publishing', startedAt: new Date().toISOString() };
  const identity = origin === 'manual' ? 'Human-confirmed review via Review Agent.' : pr.personalReview?.status === 'completed'
    ? 'Automated AI-assisted review via Review Agent; not a human review.' : 'Automated rule-based review via Review Agent; not a human review.';
  payload.body = [identity, payload.body, `<!-- review-agent:${publication.id} -->`].filter(Boolean).join('\n\n');
  const selected = pr.comments.filter(comment => ids.includes(comment.id));
  for (const comment of payload.comments || []) {
    const draft = selected.find(entry => entry.kind === 'inline' && entry.path === comment.path && entry.line === comment.line && entry.body === comment.body);
    if (draft) comment.body += `\n\n<!-- review-agent-finding:${draft.fingerprint} -->`;
  }
  for (const draft of selected.filter(comment => comment.kind === 'general')) payload.body += `\n\n<!-- review-agent-finding:${draft.fingerprint} -->`;
  pr.publications = [...(pr.publications || []), publication];
  for (const comment of pr.comments.filter(entry => ids.includes(entry.id))) comment.status = 'publishing';
  save();
  try {
    const result = request(['api', `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/reviews`, '-X', 'POST', '--input', '-'], JSON.stringify(payload));
    publication.status = 'published';
    publication.url = extractReviewUrl(result, pr.owner, pr.repo, pr.number);
    publication.completedAt = new Date().toISOString();
    for (const comment of pr.comments.filter(entry => ids.includes(entry.id))) { comment.status = 'published'; comment.reviewUrl = publication.url; }
    if (origin === 'manual' && payload.event === 'APPROVE') pr.humanReviewedAt = publication.completedAt;
    save();
    return publication;
  } catch (error) {
    if ([400, 401, 403, 404, 409, 422].includes(error.httpStatus)) {
      publication.status = 'rejected';
      for (const comment of pr.comments.filter(entry => ids.includes(entry.id))) comment.status = 'pending';
      save();
      throw new Error(`GitHub rejected the review; drafts were retained. ${error.message}`);
    }
    publication.status = 'unknown';
    for (const comment of pr.comments.filter(entry => ids.includes(entry.id))) comment.status = 'unknown';
    save();
    throw new Error(`Publication outcome is unknown; verify it on GitHub before retrying. ${error.message}`);
  }
}

function publishQueuedReview(pr, ids, event, note, save, dependencies = {}) {
  if ((pr.publications || []).some(entry => ['publishing', 'unknown'].includes(entry.status))) throw new Error('Resolve the previous publication result first');
  const payload = buildPublication(pr, ids, event, note);
  assertPublicationContext(pr, payload, dependencies);
  if (ids.length) {
    const discussion = (dependencies.fetchReviewDiscussion || fetchReviewDiscussion)(pr.owner, pr.repo, pr.number, '', dependencies.request || ghJson);
    if (discussion.limitations.length) throw new Error('Existing review discussion could not be refreshed; publication is blocked to avoid duplicates.');
    for (const draft of pr.comments.filter(comment => ids.includes(comment.id))) {
      const marked = applyDiscussion([draft.finding], discussion)[0];
      if (marked.existingDiscussion && (!draft.allowDuplicate || draft.finding.existingDiscussion?.id !== marked.existingDiscussion.id)) {
        draft.finding = marked;
        draft.allowDuplicate = false;
        save();
        throw new Error('A related note appeared on GitHub. Refresh the workspace and check it before publishing.');
      }
    }
  }
  return deliverPublication(pr, payload, ids, 'manual', save, dependencies.request || ghJson);
}

function recoverPublications(pr, save, dependencies = {}) {
  const reviews = (dependencies.fetchOwnReviews || fetchOwnReviews)(pr.owner, pr.repo, pr.number);
  let recovered = 0;
  for (const publication of (pr.publications || []).filter(entry => ['publishing', 'unknown'].includes(entry.status))) {
    const match = reviews.find(review => (review.body || '').includes(`<!-- review-agent:${publication.id} -->`));
    if (!match) continue;
    publication.status = 'published';
    publication.url = match.html_url;
    for (const comment of pr.comments.filter(entry => publication.commentIds.includes(entry.id))) { comment.status = 'published'; comment.reviewUrl = match.html_url; }
    if (publication.origin === 'manual' && publication.event === 'APPROVE') pr.humanReviewedAt = match.submitted_at;
    recovered += 1;
  }
  save();
  return recovered;
}

const SCHEDULED_OPTION_KEYS = ['skipDrafts', 'requirePassingChecks', 'requireResolvedThreads', 'autoApprove'];

// Scheduled options saved by the panel override config defaults. They choose which PRs are analyzed and whether
// clean PRs are approved automatically; they never relax the checks applied before anything is published.
function scheduledOptions(cfg = {}) {
  const saved = cfg.scheduledOptions || {};
  const pick = (key, fallback) => typeof saved[key] === 'boolean' ? saved[key] : fallback;
  return {
    skipDrafts: pick('skipDrafts', !cfg.includeDrafts),
    requirePassingChecks: pick('requirePassingChecks', cfg.requireAllChecksPassing !== false),
    requireResolvedThreads: pick('requireResolvedThreads', false),
    autoApprove: pick('autoApprove', true),
  };
}

function approvalGaps(personalReview) {
  const assessment = personalReview.assessment;
  return !!assessment && (assessment.criteria.some(row => row.status !== 'supported') || assessment.scope.status !== 'within-known-scope');
}

function main(options = {}) {
  const manualReviewOptions = { requirePassingChecks: options.reviewOptions?.requirePassingChecks === true,
    requireResolvedThreads: options.reviewOptions?.requireResolvedThreads === true, skipDrafts: options.reviewOptions?.skipDrafts === true };
  const baseConfig = readJson(CONFIG_PATH, null);
  if (!baseConfig) {
    throw new Error(`Missing config: ${CONFIG_PATH}`);
  }
  const rules = loadRules();
  const revision = rulesRevision(rules);
  const cfg = { ...baseConfig, ...readJson(RUNTIME_PATH, {}), rules, rulesRevision: revision,
    retryPersonalReview: !!rules.personalInstructions?.trim() && personalProviderStatus().configured };
  const automatic = !options.manual && cfg.mode === 'automatic' && cfg.publishReviews === true && process.env.REVIEW_AGENT_DRY_RUN !== 'true';
  const scheduled = scheduledOptions(cfg);
  if (!options.manual) Object.assign(cfg, { includeDrafts: !scheduled.skipDrafts, requireAllChecksPassing: scheduled.requirePassingChecks });

  const lock = acquireRunLock();
  if (!lock.acquired) {
    const skippedReport = {
      timestamp: new Date().toISOString(),
      skipped: [{ reason: 'Another review-agent instance is currently running', lock: lock.existing || null }],
    };
    appendActivityLog({
      stage: 'run',
      status: 'skipped',
      message: 'Run skipped: another review-agent instance is already running',
      lock: lock.existing || null,
    });
    const reportPath = path.join(STATE_DIR, `report-${Date.now()}.json`);
    writeJson(reportPath, skippedReport);
    console.log(JSON.stringify(skippedReport, null, 2));
    return;
  }

  try {
    const shouldRecordState = automatic;
    const onlyPrTarget = parseOnlyPrTarget(options.target || process.env.REVIEW_AGENT_ONLY_PR || '');
    if (options.manual && !onlyPrTarget) throw new Error('A valid PR URL or owner/repository#number is required');
    const forceProcess = options.force === true || process.env.REVIEW_AGENT_FORCE === 'true';
    const state = readJson(STATE_PATH, {});
    const trackedState = readJson(TRACKED_STATE_PATH, {});
    const queue = readJson(REVIEWS_PATH, { version: 1, prs: {} });
    for (const [key, review] of Object.entries(queue.prs)) {
      if (trackedState[key]) trackedState[key].archivedAt = review.archivedAt || null;
      if (!trackedState[key] && review.state === 'open') {
        trackedState[key] = { owner: review.owner, repo: review.repo, number: review.number, prUrl: review.prUrl,
          lastSeenHeadSha: review.headSha, lastEvaluatedHeadSha: review.lastEvaluatedHeadSha, rulesRevision: review.rulesRevision,
          personalReviewStatus: review.personalReview?.status, archivedAt: review.archivedAt || null };
      }
    }
    const saveQueue = () => writeJson(REVIEWS_PATH, queue);
    const viewerLogin = fetchViewerLogin();

    const explicitPr = options.manual ? fetchPrMeta(onlyPrTarget.owner, onlyPrTarget.repo, onlyPrTarget.number) : null;
    const candidates = options.manual ? [{ number: onlyPrTarget.number, title: explicitPr.title,
      url: explicitPr.prUrl, repository: { name: onlyPrTarget.repo, nameWithOwner: `${onlyPrTarget.owner}/${onlyPrTarget.repo}` },
      author: { login: explicitPr.author } }] : searchReviewRequestedPrs(viewerLogin, cfg);
    const reviewRequestedPrs = candidates
      .filter((pr) => matchesOnlyPrTarget(pr, onlyPrTarget))
      .map((pr) => ({ ...pr, source: 'review-requested' }));
    const tracked = options.manual ? { nextState: trackedState, candidates: [], closed: [], errors: [] } : fetchTrackedPrCandidates(trackedState, cfg);
    let nextTrackedState = tracked.nextState;
    for (const key of tracked.closed) if (queue.prs[key]) Object.assign(queue.prs[key], { state: 'closed', mergedAt: tracked.closedDetails[key]?.mergedAt || null });
    for (const [key, entry] of Object.entries(nextTrackedState)) {
      if (queue.prs[key] && entry.lastSeenHeadSha !== queue.prs[key].headSha) {
        queue.prs[key].headSha = entry.lastSeenHeadSha;
        queue.prs[key].humanReviewedAt = null;
      }
    }
    saveQueue();

    if (tracked.errors.length > 0) {
      appendActivityLog({
        stage: 'scan',
        status: 'warning',
        message: `Some tracked PRs could not be refreshed: ${tracked.errors.length}`,
        errors: tracked.errors.slice(0, 5),
      });
    }

    const mergedCandidates = new Map();
    for (const pr of reviewRequestedPrs) {
      mergedCandidates.set(makePrKey(pr.repository.nameWithOwner, pr.number), pr);
    }
    for (const pr of tracked.candidates) {
      mergedCandidates.set(makePrKey(pr.repository.nameWithOwner, pr.number), pr);
    }

    const pullRequests = Array.from(mergedCandidates.values())
      .filter((pr) => matchesOnlyPrTarget(pr, onlyPrTarget) && (options.manual || !queue.prs[makePrKey(pr.repository.nameWithOwner, pr.number)]?.archivedAt))
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    const botAuthors = new Set(cfg.botAuthors || []);
    const botPrs = [];
    const nonBotPrs = [];

    for (const pr of pullRequests) {
      const author = (pr.author && pr.author.login) || '';
      if (botAuthors.has(author)) {
        botPrs.push(pr);
      } else {
        nonBotPrs.push(pr);
      }
    }

    const selected = [...botPrs, ...nonBotPrs.slice(0, cfg.maxNonBotReviewsPerRun || 0)];
    const report = {
      timestamp: new Date().toISOString(),
      viewerLogin,
      totalFound: pullRequests.length,
      reviewRequestedFound: reviewRequestedPrs.length,
      trackedReReviewFound: tracked.candidates.length,
      selected: selected.length,
      reviewed: [],
      skipped: [],
    };

    appendActivityLog({
      stage: 'scan',
      status: 'ok',
      message: `PRs found for review: ${pullRequests.length}; review-requested=${reviewRequestedPrs.length}; re-review=${tracked.candidates.length}; selected=${selected.length}`,
      totalFound: pullRequests.length,
      reviewRequestedFound: reviewRequestedPrs.length,
      trackedReReviewFound: tracked.candidates.length,
      selected: selected.length,
    });

    for (const pr of selected) {
      const repoInfo = normalizeRepo(pr.repository.nameWithOwner);
      if (!repoInfo) {
        report.skipped.push({ pr: pr.url, reason: 'Invalid repository format' });
        appendActivityLog({
          stage: 'skip',
          status: 'skipped',
          message: 'PR skipped: invalid repository format',
          prUrl: pr.url,
        });
        continue;
      }

      appendActivityLog({
        stage: 'queue',
        status: 'new',
        message: `PR queued: ${pr.repository.nameWithOwner}#${pr.number}`,
        repo: pr.repository.nameWithOwner,
        prNumber: pr.number,
        prUrl: pr.url,
        source: pr.source || 'review-requested',
      });

      const prMeta = fetchPrMeta(repoInfo.owner, repoInfo.repo, pr.number);
      if (prMeta.state !== 'open' || (prMeta.isDraft && (options.manual ? manualReviewOptions.skipDrafts : !cfg.includeDrafts))) {
        const saved = queue.prs[makePrKey(pr.repository.nameWithOwner, pr.number)];
        if (saved && prMeta.state !== 'open') { Object.assign(saved, { state: prMeta.state, mergedAt: prMeta.mergedAt }); saveQueue(); }
        report.skipped.push({ pr: pr.url, reason: 'PR is closed or a draft' });
        continue;
      }
      pr.additions = prMeta.additions;
      pr.deletions = prMeta.deletions;
      pr.changedFiles = prMeta.changedFiles;
      pr.headRefOid = prMeta.headRefOid;

      const key = makePrKey(pr.repository.nameWithOwner, pr.number);
      if (!forceProcess && !shouldReReviewTrackedEntry(queue.prs[key] || trackedState[key], pr.headRefOid, revision) &&
        !(cfg.retryPersonalReview && queue.prs[key]?.personalReview?.status === 'unavailable')) {
        report.skipped.push({ pr: pr.url, reason: 'Head SHA already reviewed' });
        appendActivityLog({
          stage: 'skip',
          status: 'skipped',
          message: `PR already reviewed at this head SHA: ${pr.repository.nameWithOwner}#${pr.number}`,
          repo: pr.repository.nameWithOwner,
          prNumber: pr.number,
          prUrl: pr.url,
        });
        continue;
      }

      let checksStatus = null;
      if (options.manual ? manualReviewOptions.requirePassingChecks : cfg.requireAllChecksPassing !== false) {
        let checks;
        try {
          checks = evaluateHeadChecks(repoInfo.owner, repoInfo.repo, pr.headRefOid);
        } catch (err) {
          report.skipped.push({ pr: pr.url, reason: 'Cannot evaluate commit checks' });
          appendActivityLog({
            stage: 'review',
            status: 'checks-unknown',
            message: `PR skipped: could not fetch checks for ${pr.repository.nameWithOwner}#${pr.number}`,
            repo: pr.repository.nameWithOwner,
            prNumber: pr.number,
            prUrl: pr.url,
            error: err && err.message ? err.message : String(err),
          });
          continue;
        }

        if (!checks.ready) {
          const hasFailures = checks.failing.length > 0;
          report.skipped.push({
            pr: pr.url,
            reason: hasFailures ? 'Checks are failing' : 'Checks are still pending',
            checks,
          });
          appendActivityLog({
            stage: 'review',
            status: hasFailures ? 'checks-failed' : 'checks-pending',
            message: hasFailures
              ? `PR skipped: checks are failing (${pr.repository.nameWithOwner}#${pr.number})`
              : `PR skipped: checks are still pending (${pr.repository.nameWithOwner}#${pr.number})`,
            repo: pr.repository.nameWithOwner,
            prNumber: pr.number,
            prUrl: pr.url,
            failingChecks: checks.failing.slice(0, 10),
            pendingChecks: checks.pending.slice(0, 10),
          });
          continue;
        }
        checksStatus = 'passing';
      }

      if (checksStatus === null) {
        try {
          const checks = evaluateHeadChecks(repoInfo.owner, repoInfo.repo, pr.headRefOid);
          checksStatus = checks.ready ? 'passing' : checks.failing.length ? 'failing' : 'pending';
        } catch { checksStatus = 'unknown'; }
      }

      let unresolvedThreads = null;
      if (options.manual ? manualReviewOptions.requireResolvedThreads : scheduled.requireResolvedThreads) {
        try { unresolvedThreads = fetchUnresolvedReviewThreads(repoInfo.owner, repoInfo.repo, pr.number); }
        catch { report.skipped.push({ pr: pr.url, reason: 'Cannot evaluate open review threads' }); continue; }
        if (unresolvedThreads.length) { report.skipped.push({ pr: pr.url, reason: 'Unresolved review threads remain' }); continue; }
      }

      appendActivityLog({
        stage: 'review',
        status: 'started',
        message: `Review started: ${pr.repository.nameWithOwner}#${pr.number}`,
        repo: pr.repository.nameWithOwner,
        prNumber: pr.number,
        prUrl: pr.url,
      });

      const files = fetchPrFiles(repoInfo.owner, repoInfo.repo, pr.number);
      const isDependencyPr = looksLikeDependencyPr(pr, files, cfg);
      const analysis = analyzePullRequest(pr, files, cfg);
      const discussion = fetchReviewDiscussion(repoInfo.owner, repoInfo.repo, pr.number, viewerLogin, ghJson);
      const suppliedRequirements = options.requirements || (queue.prs[key]?.requirementsContext?.source === 'manual' ? queue.prs[key].requirementsContext : null);
      const wantsExternalContext = !options.manual || options.includeAI === true;
      const enrichment = wantsExternalContext ? fetchEnrichment({ body: prMeta.body, branch: prMeta.branch, title: prMeta.title, discussion, requirements: suppliedRequirements })
        : { issues: suppliedRequirements ? [suppliedRequirements] : [], documents: [], limitations: [] };
      const requirements = suppliedRequirements || enrichment.issues[0] || null;
      const wantsAI = options.manual ? options.includeAI === true : queue.prs[key]?.aiRequested || !!rules.personalInstructions?.trim() || !!requirements?.criteria?.length;
      const instructions = rules.personalInstructions?.trim() || (wantsAI ? 'Review changes for concrete correctness and security risks. Explain evidence and limitations. Do not report stylistic preferences without a requirement.' : '');
      let personalReview;
      if (wantsAI && personalProviderStatus().configured) {
        try {
          const context = fetchPersonalReviewFiles(repoInfo.owner, repoInfo.repo, pr.headRefOid, files, rules, { baseSha: prMeta.baseRefOid });
          personalReview = reviewPersonalInstructions({ title: prMeta.title, body: prMeta.body, headSha: pr.headRefOid, requirements,
            discussion, enrichment, previousFindings: (queue.prs[key]?.comments || []).filter(comment => ['pending', 'needs-recheck', 'published', 'deleted'].includes(comment.status)).map(comment => ({ file: comment.path, evidence: comment.finding.evidence, message: comment.finding.message, status: comment.status })) }, context.files, instructions, { coverage: context.coverage });
        } catch (error) {
          personalReview = { status: 'incomplete', findings: [], limitations: [error.contextFailure ? error.message : 'AI context preparation failed unexpectedly. No complete AI assessment is available.'], contextFailure: error.contextFailure || { code: 'unexpected' } };
        }
      } else personalReview = wantsAI ? reviewPersonalInstructions({}, [], instructions) : {
        status: rules.personalInstructions?.trim() ? 'disabled' : 'not-requested', findings: [],
        limitations: rules.personalInstructions?.trim() ? ['AI was explicitly disabled for this run; personal instructions were not evaluated.'] : [],
      };
      analysis.findings.push(...personalReview.findings);
      analysis.findings = applyDiscussion(analysis.findings, discussion).map(finding => explainFinding(finding, rules));
      const personalReviewComplete = ['not-requested', 'completed'].includes(personalReview.status);
      const inlineComments = buildInlineComments(analysis);
      let event = chooseReviewEvent(analysis, { isDependencyPr }, cfg);
      if (!personalReviewComplete && event === 'APPROVE') event = 'COMMENT';
      let body = summarizeFindings(analysis, inlineComments);
      if (unresolvedThreads === null) {
        try { unresolvedThreads = fetchUnresolvedReviewThreads(repoInfo.owner, repoInfo.repo, pr.number); }
        catch (err) {
          if (!options.manual) {
            report.skipped.push({ pr: pr.url, reason: 'Cannot evaluate open review threads' });
            appendActivityLog({ stage: 'review', status: 'threads-unknown', message: `PR skipped: could not fetch review threads (${pr.repository.nameWithOwner}#${pr.number})`,
              repo: pr.repository.nameWithOwner, prNumber: pr.number, prUrl: pr.url, error: err && err.message ? err.message : String(err) });
            continue;
          }
          unresolvedThreads = [];
          discussion.limitations.push('Open review threads could not be verified. The private code analysis was retained; approval requires verified discussion state.');
          if (event === 'APPROVE') event = 'COMMENT';
        }
      }

      if (unresolvedThreads.length > 0 && event === 'APPROVE') {
        event = 'COMMENT';
        body = summarizeOpenThreads(unresolvedThreads, body);
        appendActivityLog({
          stage: 'review',
          status: 'blocked-open-threads',
          message: `Auto-approve blocked: unresolved review threads (${pr.repository.nameWithOwner}#${pr.number})`,
          repo: pr.repository.nameWithOwner,
          prNumber: pr.number,
          prUrl: pr.url,
          openThreads: unresolvedThreads.length,
        });
      }

      let reviewUrl = '';
      const review = mergeReview(queue.prs[key], {
        key, owner: repoInfo.owner, repo: repoInfo.repo, number: pr.number, title: prMeta.title || pr.title,
        archivedAt: options.manual ? null : queue.prs[key]?.archivedAt || null, mergedAt: prMeta.mergedAt,
        isDraft: prMeta.isDraft, manualReviewOptions: options.manual ? manualReviewOptions : null,
        author: prMeta.author, prUrl: prMeta.prUrl || pr.url, branch: prMeta.branch, branchUrl: prMeta.branchUrl,
        updatedAt: prMeta.updatedAt,
        headSha: pr.headRefOid, files: files.map(file => ({ path: file.filename, url: file.blob_url || `${pr.url}/files`, additions: file.additions, deletions: file.deletions })),
        incompleteDiff: files.some(file => !file.patch && !personalReview.coverage?.reviewedFiles?.some(entry => entry.file === file.filename && entry.kind === 'dependency-summary')), openThreads: unresolvedThreads.length,
        calculatedEvent: event, mode: automatic ? 'automatic' : 'manual', checksStatus,
        personalReview: { status: personalReview.status, limitations: personalReview.limitations, verificationNotes: personalReview.verificationNotes || [], contextFailure: personalReview.contextFailure || null, assessment: personalReview.assessment || null, coverage: personalReview.coverage || null },
        aiRequested: wantsAI, requirementsContext: requirements,
        enrichmentContext: enrichment,
        externalContextIncomplete: enrichment.limitations.length > 0 || discussion.limitations.length > 0,
        discussionContext: { fetchedAt: discussion.fetchedAt, comments: discussion.issueComments.length, inlineComments: discussion.inlineComments.length, reviews: discussion.reviews.length, limitations: discussion.limitations },
      }, analysis.findings, revision);
      queue.prs[key] = review;
      saveQueue();
      if (automatic && personalReviewComplete && !review.externalContextIncomplete) {
        const latest = fetchReviewDiscussion(repoInfo.owner, repoInfo.repo, pr.number, viewerLogin, ghJson);
        review.externalContextIncomplete = latest.limitations.length > 0;
        for (const comment of review.comments.filter(comment => comment.status === 'pending')) comment.finding = applyDiscussion([comment.finding], latest)[0];
        review.discussionContext = { fetchedAt: latest.fetchedAt, comments: latest.issueComments.length, inlineComments: latest.inlineComments.length, reviews: latest.reviews.length, limitations: latest.limitations };
        saveQueue();
      }
      const pending = review.comments.filter(comment => comment.status === 'pending' && !comment.finding.existingDiscussion);
      const openDrafts = review.comments.some(comment => ['pending', 'needs-recheck'].includes(comment.status));
      review.approvalSuggestion = event === 'APPROVE' && checksStatus === 'passing' && !review.isDraft && !review.incompleteDiff &&
        !review.externalContextIncomplete && unresolvedThreads.length === 0 && personalReviewComplete && !approvalGaps(personalReview) && !openDrafts
        ? { headSha: pr.headRefOid, rulesRevision: revision, suggestedAt: new Date().toISOString() } : null;
      saveQueue();
      if (automatic && !review.externalContextIncomplete && personalReviewComplete && !(review.publications || []).some(entry => ['unknown', 'publishing'].includes(entry.status))) {
        const ownReviews = fetchOwnReviews(repoInfo.owner, repoInfo.repo, pr.number);
        if (hasCurrentHeadApproval({ ownReviews }, pr.headRefOid)) event = 'APPROVAL_PRESERVED';
        else if (pending.length || analysis.findings.length === 0) {
          if (event === 'REQUEST_CHANGES' && !pending.some(comment => comment.finding.severity === 'high')) event = 'COMMENT';
          if (review.incompleteDiff && event === 'APPROVE') { event = 'COMMENT'; body = 'Some file patches were unavailable. Human review is required.'; }
          if (event === 'APPROVE' && approvalGaps(personalReview)) {
            event = 'COMMENT'; body = 'Code analysis found no new code concerns, but requirements or scope evidence still needs human review.';
          }
          const holdReason = review.isDraft ? 'the PR is a draft' : checksStatus !== 'passing' ? 'CI checks are not passing'
            : !scheduled.autoApprove && !pending.length ? 'automatic approval is turned off' : '';
          if (holdReason) {
            appendActivityLog({ stage: 'review', status: review.approvalSuggestion ? 'approval-suggested' : 'held',
              message: review.approvalSuggestion ? `Approval suggested for human decision: ${pr.repository.nameWithOwner}#${pr.number}`
                : `Kept as local drafts because ${holdReason}: ${pr.repository.nameWithOwner}#${pr.number}`,
              repo: pr.repository.nameWithOwner, prNumber: pr.number, prUrl: pr.url });
          } else {
            const payload = { event, commit_id: pr.headRefOid,
              body: [body && !analysis.findings.length ? body : '', ...pending.filter(comment => comment.kind === 'general').map(comment => comment.body)].filter(Boolean).join('\n\n'),
              comments: pending.filter(comment => comment.kind === 'inline').map(comment => ({ path: comment.path, line: comment.line, side: 'RIGHT', body: comment.body })) };
            assertPublicationContext(review, payload);
            const publication = deliverPublication(review, payload, pending.map(comment => comment.id), 'automatic', saveQueue);
            reviewUrl = publication.url;
          }
        }
      }

      if (shouldRecordState) {
        state[key] = pr.headRefOid;
      }

      report.reviewed.push({
        pr: pr.url,
        repo: pr.repository.nameWithOwner,
        author: pr.author ? pr.author.login : 'unknown',
        source: pr.source || 'review-requested',
        event,
        findings: analysis.findings.length,
        inlineComments: inlineComments.length,
        openThreads: unresolvedThreads.length,
        isDependencyPr,
        published: !!reviewUrl,
        personalReviewStatus: personalReview.status,
        externalContextIncomplete: review.externalContextIncomplete,
        bodyPreview: body,
      });

      nextTrackedState[key] = {
        owner: repoInfo.owner,
        repo: repoInfo.repo,
        number: pr.number,
        prUrl: pr.url,
        lastReviewedHeadSha: reviewUrl ? pr.headRefOid : (trackedState[key]?.lastReviewedHeadSha || ''),
        lastEvaluatedHeadSha: pr.headRefOid,
        rulesRevision: revision,
        personalReviewStatus: personalReview.status,
        lastSeenHeadSha: pr.headRefOid,
        lastReviewEvent: event,
        lastReviewedAt: new Date().toISOString(),
      };

      appendActivityLog({
        stage: 'review',
        status: reviewUrl ? 'completed' : 'awaiting-human',
        message: reviewUrl
          ? `Review published: ${pr.repository.nameWithOwner}#${pr.number} -> ${event}`
          : `Review saved for human decision, not published: ${pr.repository.nameWithOwner}#${pr.number} -> ${event}`,
        repo: pr.repository.nameWithOwner,
        prNumber: pr.number,
        prUrl: pr.url,
        result: event,
        published: !!reviewUrl,
        reviewUrl: reviewUrl || undefined,
      });
    }

    if (shouldRecordState) {
      writeJson(STATE_PATH, state);
    }
    writeJson(TRACKED_STATE_PATH, nextTrackedState);

    const reportPath = path.join(STATE_DIR, `report-${Date.now()}.json`);
    writeJson(reportPath, report);
    appendActivityLog({
      stage: 'run',
      status: 'done',
      message: `Run completed: reviewed=${report.reviewed.length}, skipped=${report.skipped.length}`,
      reviewed: report.reviewed.length,
      skipped: report.skipped.length,
      reportPath,
    });
    console.log(JSON.stringify(report, null, 2));
    return report;
  } finally {
    releaseRunLock();
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  CONFIG_PATH,
  SCHEDULED_OPTION_KEYS,
  scheduledOptions,
  acquireRunLock,
  analyzePullRequest,
  appendActivityLog,
  assertPublicationContext,
  buildInlineComments,
  chooseReviewEvent,
  createFindingFingerprint,
  deliverPublication,
  hasCurrentHeadApproval,
  humanizeFinding,
  findPublishedFinding,
  fetchPersonalReviewFiles,
  loadRules,
  main,
  parseOnlyPrTarget,
  shouldReReviewTrackedEntry,
  publishQueuedReview,
  readJson,
  reconcileFindings,
  recoverPublications,
  releaseRunLock,
  REVIEWS_PATH,
  RULES_PATH,
  RUNTIME_PATH,
  STATE_DIR,
  summarizeFindings,
  summarizeOpenThreads,
  writeJson,
};
