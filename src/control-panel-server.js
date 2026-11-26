#!/usr/bin/env node
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const { acquireRunLock, appendActivityLog, loadRules, publishQueuedReview, readJson, recoverPublications, releaseRunLock,
  REVIEWS_PATH, RULES_PATH, RUNTIME_PATH, STATE_DIR, writeJson, CONFIG_PATH, SCHEDULED_OPTION_KEYS, scheduledOptions } = require('./review-agent');
const { editComment, setReviewArchived } = require('./review-queue');
const { rulesRevision, validateRules } = require('./review-rules');
const { personalProviderStatus } = require('./personal-review');
const { getConnections } = require('./connections');
const { listJobs, startJob } = require('./review-jobs');

const ROOT = path.join(__dirname, '..');
const UI_DIR = path.join(ROOT, 'ui');
const PID_FILE = path.join(STATE_DIR, 'control-panel.pid');
const HTML_FILE = path.join(UI_DIR, 'control-panel.html');
const SERVICE_SCRIPT = path.join(ROOT, 'scripts', 'macos', 'agent-service.sh');
const ACTIVITY_LOG_FILE = path.join(STATE_DIR, 'activity-log.jsonl');
const TRACKED_STATE_FILE = path.join(STATE_DIR, 'tracked-prs.json');
const AGENT_LOCK_FILE = path.join(STATE_DIR, 'review-agent.lock');
const HOST = '127.0.0.1';

// The host is deliberately not configurable: the administrative routes are unauthenticated.
function loadPanelConfig() {
  const file = process.env.REVIEW_AGENT_PANEL_CONFIG || path.join(ROOT, 'config', 'panel.config.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}
const PANEL_CONFIG = loadPanelConfig();
const PORT = Number(process.env.REVIEW_AGENT_PANEL_PORT || PANEL_CONFIG.port || 4766);
const REVIEW_CYCLE_MS = Number(process.env.REVIEW_AGENT_CYCLE_MS || PANEL_CONFIG.cycleMs || 60 * 60 * 1000);
let connectionSnapshot = null;

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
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

function readExistingPanelPid() {
  try {
    const data = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    return data && data.pid ? Number(data.pid) : null;
  } catch {
    return null;
  }
}

function writePanelPid() {
  ensureStateDir();
  fs.writeFileSync(
    PID_FILE,
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), host: HOST, port: PORT }, null, 2) + '\n',
    'utf8',
  );
}

function removePanelPid() {
  try {
    fs.unlinkSync(PID_FILE);
  } catch {
    // noop
  }
}

function runServiceCommand(command) {
  try {
    return execFileSync(SERVICE_SCRIPT, [command], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 5 * 1024 * 1024,
    });
  } catch (err) {
    const stdout = err && err.stdout ? String(err.stdout) : '';
    const stderr = err && err.stderr ? String(err.stderr) : '';
    const text = [stdout, stderr].filter(Boolean).join('\n').trim();
    throw new Error(text || `Failed to run agent-service.sh ${command}`);
  }
}

function parseStatus(raw) {
  const lines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const launchdLoaded = lines.includes('Launchd: loaded');
  const plistPresent = lines.includes('Plist: present');
  const lockPresent = lines.includes('Lock: present');
  const runningLine = lines.find((line) => line.startsWith('Process:')) || '';
  const processRunning = /Process:\s+running/.test(runningLine);

  return {
    launchdLoaded,
    plistPresent,
    lockPresent,
    processRunning,
    statusLabel: launchdLoaded ? 'RUNNING' : 'STOPPED',
    raw,
  };
}

function getLockInfo() {
  try {
    const lock = JSON.parse(fs.readFileSync(AGENT_LOCK_FILE, 'utf8'));
    return {
      pid: lock && lock.pid ? Number(lock.pid) : null,
      startedAt: lock && lock.startedAt ? lock.startedAt : null,
    };
  } catch {
    return { pid: null, startedAt: null };
  }
}

function getLastCycleStartedAt() {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG_FILE, 'utf8');
    const lines = raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .reverse();
    for (const line of lines) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event && event.stage === 'scan' && event.timestamp) {
        return event.timestamp;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function buildCycleInfo(lockPresent) {
  const lastCycleStartedAt = getLastCycleStartedAt();
  const lock = getLockInfo();
  let nextCycleAt = null;
  let secondsUntilNextCycle = null;

  if (lastCycleStartedAt) {
    const lastMs = new Date(lastCycleStartedAt).getTime();
    if (!Number.isNaN(lastMs)) {
      const nextMs = lastMs + REVIEW_CYCLE_MS;
      nextCycleAt = new Date(nextMs).toISOString();
      secondsUntilNextCycle = Math.max(0, Math.ceil((nextMs - Date.now()) / 1000));
    }
  }

  return {
    cycleIntervalSec: Math.round(REVIEW_CYCLE_MS / 1000),
    lastCycleStartedAt,
    nextCycleAt,
    secondsUntilNextCycle,
    runInProgress: !!lockPresent,
    runStartedAt: lock.startedAt,
    runPid: lock.pid,
  };
}

function getStatus() {
  const raw = runServiceCommand('status');
  const status = parseStatus(raw);
  const runtime = readJson(RUNTIME_PATH, { mode: 'manual', publishReviews: false });
  return { ...status, ...buildCycleInfo(status.lockPresent), mode: runtime.mode,
    publishReviews: runtime.mode === 'automatic' && runtime.publishReviews === true,
    scheduledOptions: currentScheduledOptions(runtime) };
}

function currentScheduledOptions(runtime) {
  return scheduledOptions({ ...readJson(CONFIG_PATH, {}), scheduledOptions: runtime.scheduledOptions });
}

function readScheduledOptions(input, runtime) {
  const options = { ...currentScheduledOptions(runtime) };
  if (input === undefined) return options;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Scheduled reviewer options must be an object');
  for (const [key, value] of Object.entries(input)) {
    if (!SCHEDULED_OPTION_KEYS.includes(key) || typeof value !== 'boolean') throw new Error(`Unsupported scheduled reviewer option: ${key}`);
    options[key] = value;
  }
  return options;
}

function getLogs() {
  return runServiceCommand('logs');
}

function getActivity(limit = 200) {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG_FILE, 'utf8');
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .slice(-limit)
      .reverse();
  } catch {
    return [];
  }
}

function getTrackedState(limit = 200) {
  try {
    const tracked = JSON.parse(fs.readFileSync(TRACKED_STATE_FILE, 'utf8'));
    const entries = Object.entries(tracked || {}).map(([key, value]) => {
      const lastSeenHeadSha = value && value.lastSeenHeadSha ? value.lastSeenHeadSha : '';
      const lastReviewedHeadSha = value && value.lastReviewedHeadSha ? value.lastReviewedHeadSha : '';
      const needsReReview = !!lastSeenHeadSha && !!lastReviewedHeadSha && lastSeenHeadSha !== lastReviewedHeadSha;
      return {
        key,
        owner: value && value.owner ? value.owner : '',
        repo: value && value.repo ? value.repo : '',
        number: value && value.number ? value.number : null,
        prUrl: value && value.prUrl ? value.prUrl : '',
        lastReviewEvent: value && value.lastReviewEvent ? value.lastReviewEvent : '',
        lastReviewedAt: value && value.lastReviewedAt ? value.lastReviewedAt : '',
        lastReviewedHeadSha,
        lastSeenHeadSha,
        needsReReview,
      };
    });
    entries.sort((a, b) => {
      const ta = a.lastReviewedAt ? new Date(a.lastReviewedAt).getTime() : 0;
      const tb = b.lastReviewedAt ? new Date(b.lastReviewedAt).getTime() : 0;
      return tb - ta;
    });
    const trimmed = entries.slice(0, limit);
    return {
      total: entries.length,
      shown: trimmed.length,
      reReviewCount: trimmed.filter((entry) => entry.needsReReview).length,
      entries: trimmed,
    };
  } catch {
    return { total: 0, shown: 0, reReviewCount: 0, entries: [] };
  }
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function sendText(res, statusCode, text, type = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > 128 * 1024) { reject(new Error('Request is too large')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { reject(new Error('Invalid JSON')); } });
    req.on('error', reject);
  });
}

async function handleRequest(req, res) {
  const url = req.url || '/';
  const method = req.method || 'GET';
  const allowedHosts = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
  if (!allowedHosts.includes(req.headers.host)) { sendJson(res, 403, { error: 'Loopback host required' }); return; }

  const assets = {
    '/control-panel.css': ['ui/control-panel.css', 'text/css; charset=utf-8'],
    '/control-panel.js': ['ui/control-panel.js', 'text/javascript; charset=utf-8'],
    '/workspace-tools.js': ['ui/workspace-tools.js', 'text/javascript; charset=utf-8'],
    '/assets/lucide.js': ['node_modules/lucide/dist/umd/lucide.js', 'text/javascript; charset=utf-8'],
  };
  if (method === 'GET' && assets[url]) {
    try { sendText(res, 200, fs.readFileSync(path.join(ROOT, assets[url][0]), 'utf8'), assets[url][1]); }
    catch { sendJson(res, 404, { error: 'Asset not available' }); }
    return;
  }
  if (method === 'GET' && url === '/api/prs') {
    const queue = readJson(REVIEWS_PATH, { prs: {} });
    sendJson(res, 200, { prs: Object.values(queue.prs), rulesRevision: rulesRevision(loadRules()) });
    return;
  }
  if (method === 'GET' && url === '/api/jobs') { sendJson(res, 200, { jobs: listJobs() }); return; }
  if (method === 'GET' && /^\/api\/jobs\/[a-f0-9-]+$/.test(url)) {
    const job = listJobs().find(job => job.id === url.split('/').pop());
    sendJson(res, job ? 200 : 404, job || { error: 'Job not found' }); return;
  }
  if (method === 'GET' && ['/api/connections', '/api/connections?refresh=1'].includes(url)) {
    try {
      if (!connectionSnapshot || url.endsWith('?refresh=1') || Date.now() - new Date(connectionSnapshot.checkedAt).getTime() > 60000) connectionSnapshot = getConnections();
      sendJson(res, 200, connectionSnapshot);
    } catch { sendJson(res, 500, { error: 'Connection checks could not be completed. No tools were installed or authorized.' }); }
    return;
  }
  if (method === 'GET' && url === '/api/rules') {
    const document = loadRules();
    sendJson(res, 200, { document, revision: rulesRevision(document), personalProvider: personalProviderStatus() });
    return;
  }

  if (method === 'GET' && url === '/') {
    try {
      sendText(res, 200, fs.readFileSync(HTML_FILE, 'utf8'), 'text/html; charset=utf-8');
    } catch (err) {
      sendText(res, 500, `Cannot load control-panel.html: ${err.message}`);
    }
    return;
  }

  if (method === 'GET' && url === '/api/status') {
    try {
      sendJson(res, 200, getStatus());
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (method === 'GET' && url === '/api/logs') {
    try {
      sendJson(res, 200, { logs: getLogs() });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (method === 'GET' && url === '/api/activity') {
    sendJson(res, 200, { events: getActivity() });
    return;
  }

  if (method === 'GET' && url === '/api/tracked') {
    sendJson(res, 200, getTrackedState());
    return;
  }

  if (method === 'POST') {
    if (req.headers['x-review-agent'] !== 'local' || !String(req.headers['content-type'] || '').startsWith('application/json') ||
      (req.headers.origin && !allowedHosts.some(host => req.headers.origin === `http://${host}`))) {
      sendJson(res, 403, { error: 'Same-origin JSON requests are required' }); return;
    }
    let ownsLock = false;
    try {
      const input = await readBody(req);
      if (url === '/api/jobs') {
        if ((input.includeAI === true || input.type === 'ai-check') && input.confirmAI !== true) throw new Error('Confirm sending the specified context to the AI model');
        sendJson(res, 202, startJob(input)); return;
      }
      if (url === '/api/stop') {
        const actionOutput = runServiceCommand('stop');
        sendJson(res, 200, { ok: true, actionOutput, status: getStatus() });
        return;
      }
      const lock = acquireRunLock();
      if (!lock.acquired) { sendJson(res, 409, { error: 'A review scan or another action is in progress. Try again when it finishes.' }); return; }
      ownsLock = true;
      if (['/api/start', '/api/restart', '/api/stop'].includes(url)) {
        if (url !== '/api/stop') {
          if (!['manual', 'automatic'].includes(input.mode)) throw new Error('Choose manual or automatic mode');
          if (input.mode === 'automatic' && input.confirmAutomatic !== true) throw new Error('Automatic publishing requires explicit confirmation');
          if (input.mode === 'automatic' && loadRules().personalInstructions?.trim() && !personalProviderStatus().configured) throw new Error('Connect an approved AI adapter or clear personal instructions before starting automatic mode');
          const options = readScheduledOptions(input.options, readJson(RUNTIME_PATH, {}));
          writeJson(RUNTIME_PATH, { mode: input.mode, publishReviews: input.mode === 'automatic', scheduledOptions: options });
        }
        releaseRunLock();
        ownsLock = false;
        const command = url === '/api/stop' ? 'stop' : 'restart';
        const actionOutput = runServiceCommand(command);
        sendJson(res, 200, { ok: true, actionOutput, status: getStatus() });
        return;
      }
      if (url === '/api/rules') {
        if (input.revision !== rulesRevision(loadRules())) throw new Error('Rules changed elsewhere. Reload before saving.');
        validateRules(input.document);
        writeJson(RULES_PATH, input.document);
        appendActivityLog({ stage: 'settings', status: 'rules-updated', message: 'Review rules updated; existing reviews require revalidation' });
        sendJson(res, 200, { revision: rulesRevision(input.document), personalProvider: personalProviderStatus() });
        return;
      }
      const queue = readJson(REVIEWS_PATH, { version: 1, prs: {} });
      const pr = typeof input.key === 'string' && Object.hasOwn(queue.prs, input.key) ? queue.prs[input.key] : null;
      if (!pr) throw new Error('PR not found');
      const save = () => writeJson(REVIEWS_PATH, queue);
      if (url === '/api/prs/archive') {
        if (input.confirm !== true || input.headSha !== pr.headSha) throw new Error('Confirm the currently displayed PR before changing its workspace visibility');
        if (listJobs().some(job => job.status === 'running')) throw new Error('Wait for the background job to finish before changing the PR list');
        setReviewArchived(pr, input.archived);
        save();
      } else if (url === '/api/comments/edit') {
        if (input.headSha !== pr.headSha || input.rulesRevision !== pr.rulesRevision || pr.rulesRevision !== rulesRevision(loadRules())) throw new Error('PR or rules changed. Refresh before editing.');
        editComment(pr, input.id, input);
        save();
      } else if (url === '/api/comments/delete') {
        if (pr.archivedAt || pr.state !== 'open') throw new Error('This saved PR is read-only');
        const comment = pr.comments.find(entry => entry.id === input.id && entry.status === 'pending');
        if (!comment) throw new Error('Only pending drafts can be deleted');
        comment.status = 'deleted';
        comment.deletedAt = new Date().toISOString();
        save();
      } else if (url === '/api/reviews/publish') {
        if (input.confirm !== true || input.headSha !== pr.headSha || input.rulesRevision !== pr.rulesRevision) throw new Error('Confirm publication of the currently displayed review');
        const publication = publishQueuedReview(pr, input.ids, input.event, input.note || '', save);
        appendActivityLog({ stage: 'human-review', status: 'published', message: `Human-confirmed ${input.event} published`, prUrl: pr.prUrl, reviewUrl: publication.url });
      } else if (url === '/api/reviews/recover') {
        const recovered = recoverPublications(pr, save);
        sendJson(res, 200, { ok: true, recovered });
        return;
      } else { sendJson(res, 404, { error: 'Not found' }); return; }
      sendJson(res, 200, { ok: true });
    } catch (err) {
      if (!res.destroyed) sendJson(res, 400, { ok: false, error: err.message });
    } finally {
      if (ownsLock) releaseRunLock();
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

function main() {
  ensureStateDir();
  const existingPid = readExistingPanelPid();
  if (isPidRunning(existingPid)) {
    console.log(JSON.stringify({ alreadyRunning: true, pid: existingPid, url: `http://${HOST}:${PORT}` }, null, 2));
    return;
  }

  writePanelPid();
  const cleanup = () => removePanelPid();
  process.on('exit', cleanup);
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });

  http.createServer(handleRequest).listen(PORT, HOST, () => {
    console.log(JSON.stringify({ started: true, pid: process.pid, url: `http://${HOST}:${PORT}` }, null, 2));
  });
}

if (require.main === module) main();

module.exports = { handleRequest, parseStatus };
