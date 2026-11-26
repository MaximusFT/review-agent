'use strict';

const { execFileSync } = require('node:child_process');
const { personalProviderStatus } = require('./personal-review');
const { jiraProviderStatus, jiraReadHealth } = require('./jira-context');
const { confluenceReadHealth } = require('./review-enrichment');

function getConnections(dependencies = {}) {
  const run = dependencies.run || execFileSync;
  const provider = (dependencies.provider || personalProviderStatus)();
  const checkedAt = new Date().toISOString();
  const rows = [];
  try {
    const version = run('git', ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    rows.push({ id: 'git', name: 'Git', status: 'ready', detail: version, role: 'Local repository operations', checkedAt });
  } catch (error) {
    rows.push({ id: 'git', name: 'Git', status: error.code === 'ENOENT' ? 'missing' : 'error', detail: 'Git could not be verified in the panel process environment.', role: 'Local repository operations', checkedAt });
  }
  try {
    const version = run('gh', ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).split('\n')[0].trim();
    try {
      const user = JSON.parse(run('gh', ['api', 'user'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }));
      if (typeof user.login !== 'string' || !user.login) throw new Error('Missing GitHub login');
      rows.push({ id: 'github', name: 'GitHub CLI', status: 'ready', detail: `${version}; authenticated as ${user.login}. Repository permissions are checked during review.`, role: 'Read PRs, checks, and publish confirmed reviews', checkedAt });
    } catch {
      rows.push({ id: 'github', name: 'GitHub CLI', status: 'unverified', detail: `${version}; the GitHub identity check failed. Authentication, network, or permissions may need attention.`, role: 'Read PRs, checks, and publish confirmed reviews', checkedAt });
    }
  } catch (error) {
    rows.push({ id: 'github', name: 'GitHub CLI', status: error.code === 'ENOENT' ? 'missing' : 'error', detail: 'GitHub CLI could not be verified. No installation or login was attempted.', role: 'Read PRs, checks, and publish confirmed reviews', checkedAt });
  }
  rows.push({ id: 'ai', name: 'AI reviewer', status: provider.verifiedAt ? 'ready' : provider.configured ? 'configured' : 'not-configured', detail: provider.message, role: 'Apply personal natural-language review instructions', checkedAt: provider.verifiedAt || checkedAt });
  const jira = (dependencies.jira || jiraProviderStatus)();
  const jiraHealth = jira.configured ? (dependencies.jiraHealth || jiraReadHealth)() : null;
  rows.push({ id: 'jira', name: 'Jira MCP', status: jira.configured && jiraHealth ? 'ready' : jira.configured ? 'configured' : 'not-connected', detail: jira.configured
    ? jiraHealth ? `An issue was successfully read at ${jiraHealth.checkedAt}. Access to each requested issue is checked again; this does not prove access to all Jira projects.`
      : 'A local read-only MCP executable is available. Issue access and authentication are verified only by an explicit Jira read.'
    : 'No Jira MCP executable is configured for this application. Criteria can still be imported manually.', role: 'Ticket criteria, parent, linked issues and comments', checkedAt: jiraHealth?.checkedAt || null });
  const wikiHealth = jira.configured ? (dependencies.confluenceHealth || confluenceReadHealth)() : null;
  rows.push({ id: 'confluence', name: 'Confluence MCP', status: wikiHealth ? 'ready' : jira.configured ? 'configured' : 'not-connected',
    detail: wikiHealth ? `Documentation was read at ${wikiHealth.checkedAt}; access to each referenced page is checked again.` : jira.configured ? 'Read-only Wiki retrieval uses the local Atlassian MCP configuration. Page access is not yet verified.' : 'No local Atlassian MCP configuration is available.',
    role: 'Referenced documentation and exact-ticket Wiki search', checkedAt: wikiHealth?.checkedAt || null });
  for (const [id, name, role] of [
    ['figma', 'Figma MCP', 'Optional design references for UI changes'],
  ]) rows.push({ id, name, status: 'not-connected', detail: 'No MCP client is connected in this application. A connection available in VS Code is separate and is not inherited by this process.', role, checkedAt: null });
  return { checkedAt, runtime: { node: process.version, platform: process.platform }, connections: rows };
}

module.exports = { getConnections };