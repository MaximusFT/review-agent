#!/usr/bin/env node
// Cross-platform control for the local panel server: start | stop | restart | status | open | logs
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const STATE_DIR = process.env.REVIEW_AGENT_STATE_DIR || path.join(ROOT, '.state');
const PID_FILE = path.join(STATE_DIR, 'control-panel.pid');
const LOG_FILE = path.join(STATE_DIR, 'control-panel.out.log');
const SERVER = path.join(ROOT, 'src', 'control-panel-server.js');

function panelConfig() {
  const file = process.env.REVIEW_AGENT_PANEL_CONFIG || path.join(ROOT, 'config', 'panel.config.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}
const PORT = Number(process.env.REVIEW_AGENT_PANEL_PORT || panelConfig().port || 4766);
const URL_ = `http://127.0.0.1:${PORT}`;

function runningPid() {
  try {
    const pid = Number(JSON.parse(fs.readFileSync(PID_FILE, 'utf8')).pid);
    process.kill(pid, 0);
    return pid;
  } catch { return null; }
}

function responds() {
  return new Promise(resolve => {
    const req = http.get(`${URL_}/api/prs`, { timeout: 1000 }, res => { res.resume(); resolve(res.statusCode < 500); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function start() {
  const existing = runningPid();
  if (existing) { console.log(`Panel already running (pid ${existing}): ${URL_}`); return 0; }
  if (await responds()) { console.error(`Port ${PORT} is already used by another application. Set "port" in config/panel.config.json or REVIEW_AGENT_PANEL_PORT.`); return 1; }
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const log = fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [SERVER], { cwd: ROOT, detached: true, windowsHide: true, stdio: ['ignore', log, log] });
  child.unref();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(250);
    if (await responds()) { console.log(`Panel started (pid ${runningPid() || child.pid}): ${URL_}`); return 0; }
  }
  console.error(`Panel did not respond on ${URL_}. See ${LOG_FILE}`);
  return 1;
}

async function stop() {
  const pid = runningPid();
  if (!pid) { fs.rmSync(PID_FILE, { force: true }); console.log('Panel is not running'); return 0; }
  process.kill(pid);
  for (let attempt = 0; attempt < 20 && runningPid(); attempt += 1) await sleep(250);
  fs.rmSync(PID_FILE, { force: true });
  console.log('Panel stopped');
  return 0;
}

function openBrowser() {
  const [command, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', URL_]]
    : process.platform === 'darwin' ? ['open', [URL_]] : ['xdg-open', [URL_]];
  spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

async function main(action = 'status') {
  switch (action) {
    case 'start': return start();
    case 'stop': return stop();
    case 'restart': await stop(); return start();
    case 'open': { const code = await start(); if (code === 0) openBrowser(); return code; }
    case 'status': {
      const pid = runningPid();
      console.log(pid ? `Panel running (pid ${pid}): ${URL_}` : 'Panel not running');
      return 0;
    }
    case 'logs': {
      try { console.log(fs.readFileSync(LOG_FILE, 'utf8').split('\n').slice(-120).join('\n')); } catch { console.log('No log yet'); }
      return 0;
    }
    default: console.error('Usage: node bin/panel.js {start|stop|restart|status|open|logs}'); return 2;
  }
}

main(process.argv[2]).then(code => process.exit(code));
