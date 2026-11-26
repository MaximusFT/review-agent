'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { readJson, STATE_DIR, writeJson } = require('./review-agent');

const JOBS_PATH = path.join(STATE_DIR, 'jobs.json');
const workers = new Map();

function validateJob(input) {
  if (!input || !['review', 'sandbox', 'jira', 'ai-check'].includes(input.type)) throw new Error('Unsupported job type');
  if (input.type === 'review' && typeof input.target !== 'string') throw new Error('A PR reference is required');
  if (input.type === 'review' && input.includeAI !== true && input.includeAI !== false) throw new Error('Choose whether to use AI');
  if (input.type === 'review' && input.reviewOptions !== undefined && (!input.reviewOptions || typeof input.reviewOptions !== 'object' || Array.isArray(input.reviewOptions) ||
    Object.entries(input.reviewOptions).some(([key, value]) => !['requirePassingChecks', 'requireResolvedThreads', 'skipDrafts'].includes(key) || typeof value !== 'boolean'))) throw new Error('Review launch options must contain supported boolean values');
  if (input.type === 'jira' && typeof input.issue !== 'string') throw new Error('A Jira issue is required');
  if (input.type === 'sandbox' && (typeof input.code !== 'string' || Buffer.byteLength(input.code) > 60000)) throw new Error('Sandbox input must be at most 60 KB');
  if (input.type === 'sandbox' && input.includeAI !== true && input.includeAI !== false) throw new Error('Choose whether to use AI');
  return input;
}

function listJobs() {
  const state = readJson(JOBS_PATH, { jobs: [] });
  return state.jobs.map(job => job.status === 'running' && !workers.has(job.id) ? { ...job, status: 'interrupted', error: 'Panel restarted. Check the existing PR workspace before retrying.' } : job);
}

function startJob(input, dependencies = {}) {
  validateJob(input);
  if (workers.size) throw new Error('Another background job is running. Wait for it to finish.');
  const spawn = dependencies.fork || fork;
  const job = { id: crypto.randomUUID(), type: input.type, status: 'running', target: input.target || input.issue || '', startedAt: new Date().toISOString() };
  const jobs = [job, ...listJobs().slice(0, 19)];
  const save = () => writeJson(JOBS_PATH, { jobs });
  const child = spawn(path.join(__dirname, 'review-worker.js'), [], { cwd: path.join(__dirname, '..'), env: { ...process.env, REVIEW_AGENT_DRY_RUN: 'true' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  workers.set(job.id, child);
  save();
  const finish = (status, data) => {
    if (job.status !== 'running') return;
    clearTimeout(timer);
    Object.assign(job, { status, completedAt: new Date().toISOString() }, data);
    workers.delete(job.id);
    save();
  };
  const timer = setTimeout(() => { child.kill(); finish('failed', { error: 'The background operation exceeded ten minutes, including external context retrieval. No automatic publication was allowed.' }); }, 600000);
  child.on('message', message => { if (message.ok) finish('completed', { result: message.result }); else finish('failed', { error: String(message.error || 'Operation failed').slice(0, 2000) }); });
  child.on('error', () => finish('failed', { error: 'The background worker could not start.' }));
  child.on('exit', () => finish('failed', { error: 'The background worker stopped unexpectedly. Check the PR workspace before retrying.' }));
  child.send(input);
  return job;
}

module.exports = { listJobs, startJob, validateJob };