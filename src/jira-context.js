'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

function jiraProviderStatus() {
  const configPath = process.env.REVIEW_AGENT_MCP_CONFIG || path.join(__dirname, '..', '..', '.vscode', 'mcp.json');
  if (!process.env.REVIEW_AGENT_JIRA_MCP_COMMAND && fs.existsSync(configPath)) {
    try {
      const document = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const entry = Object.entries(document.servers || document.mcpServers || {}).find(([name]) => /atlassian/i.test(name));
      if (entry?.[1]?.command) {
        const config = entry[1];
        const expand = value => String(value).replace(/\$\{env:([^}]+)\}/g, (match, name) => process.env[name] || match);
        const command = expand(config.command);
        const args = (config.args || []).map(expand);
        const env = Object.fromEntries(Object.entries(config.env || {}).map(([name, value]) => [name, expand(value)]));
        const unresolved = [command, ...args, ...Object.values(env)].some(value => /\$\{/.test(value));
        return { configured: !unresolved, command, args, env, source: 'local-mcp-config',
          message: unresolved ? 'The local Atlassian MCP config requires interactive input or unresolved environment values.' : 'Using the existing local Atlassian MCP configuration; credentials are not displayed.' };
      }
    } catch { return { configured: false, message: 'The local MCP configuration could not be read as JSON.' }; }
  }
  const command = process.env.REVIEW_AGENT_JIRA_MCP_COMMAND || path.join(os.homedir(), '.local/share/mcp-atlassian-venv/bin/mcp-atlassian');
  return { configured: path.isAbsolute(command) && fs.existsSync(command), command };
}

function jiraReadHealth() {
  try { return JSON.parse(fs.readFileSync(path.join(process.env.REVIEW_AGENT_STATE_DIR || path.join(__dirname, '..', '.state'), 'jira-health.json'), 'utf8')); }
  catch { return null; }
}

function issueKey(value) {
  if (typeof value !== 'string') throw new Error('A Jira issue key is required');
  const key = value.trim().match(/^(?:https:\/\/[^/]+\/browse\/)?([A-Z][A-Z0-9_]+-\d+)\/?$/)?.[1];
  if (!key) throw new Error('Use an issue key such as PROJ-123 or its HTTPS /browse/ URL');
  return key;
}

function plainText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(plainText).filter(Boolean).join('\n');
  if (!value || typeof value !== 'object') return '';
  if (value.text) {
    const links = (value.marks || []).filter(mark => mark.type === 'link' && /^https:\/\/[^/]+\.atlassian\.net\/wiki\//.test(mark.attrs?.href || '')).map(mark => mark.attrs.href);
    return [String(value.text), ...links].join(' ');
  }
  if (/^https:\/\/[^/]+\.atlassian\.net\/wiki\//.test(value.attrs?.url || '')) return value.attrs.url;
  if (value.type === 'hardBreak') return '\n';
  if (value.content) return value.content.map(plainText).join(['paragraph', 'heading'].includes(value.type) ? '' : '\n');
  return '';
}

function criteriaFromText(value) {
  const text = plainText(value).trim();
  if (!text || text.length > 20000) throw new Error('Provide 1–20000 characters of acceptance criteria');
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length > 30) throw new Error('At most 30 criteria can be compared at a time');
  return lines.map((text, index) => ({ id: `ac-${index + 1}`, text }));
}

function manualRequirements(input) {
  const key = issueKey(input.issue);
  const criteria = criteriaFromText(input.criteria);
  return { key, source: 'manual', title: key, criteria, description: '', related: [], comments: [],
    fetchedAt: new Date().toISOString(), limitations: ['Criteria were entered by the operator and have not been verified against Jira.'],
    revision: crypto.createHash('sha256').update(JSON.stringify({ key, criteria })).digest('hex').slice(0, 16) };
}

function unpackTool(response) {
  if (response.isError) throw new Error('Jira MCP returned an error');
  if (response.structuredContent) {
    let value = response.structuredContent;
    if (Object.hasOwn(value, 'result')) value = value.result;
    if (typeof value === 'string') return JSON.parse(value);
    if (value && typeof value === 'object') return value;
  }
  const texts = (response.content || []).filter(entry => entry.type === 'text').map(entry => entry.text);
  if (texts.length !== 1) throw new Error('Jira MCP returned an unsupported result');
  return JSON.parse(texts[0]);
}

function normalizeIssue(raw, acceptanceField) {
  const issue = raw.issue || raw;
  const fields = issue.fields || issue;
  if (!issue.key || !fields.summary) throw new Error('Jira response is missing the issue key or summary');
  const value = acceptanceField ? fields[acceptanceField] ?? fields.custom_fields?.[acceptanceField]?.value : fields.acceptance_criteria || fields.acceptanceCriteria;
  return { key: issue.key, title: plainText(fields.summary), description: plainText(fields.description).slice(0, 20000),
    criteria: value && plainText(value).trim() ? criteriaFromText(value) : [],
    parentKey: fields.parent?.key || null,
    linkedKeys: (fields.issuelinks || []).map(link => link.outwardIssue?.key || link.inwardIssue?.key || link.outward_issue?.key || link.inward_issue?.key).filter(Boolean),
    comments: (Array.isArray(fields.comment) ? fields.comment : fields.comment?.comments || issue.comments || []).slice(-20).map(comment => plainText(comment.body || comment)).filter(Boolean).map(text => text.slice(0, 3000)),
  };
}

async function fetchJiraContext(reference, dependencies = {}) {
  const key = issueKey(reference);
  const deadline = dependencies.deadline || Date.now() + 90000;
  const remaining = maximum => {
    const timeout = Math.min(maximum, deadline - Date.now());
    if (timeout < 1000) throw new Error('Jira MCP context time budget reached');
    return timeout;
  };
  const provider = dependencies.provider || jiraProviderStatus();
  if (!provider.configured) throw new Error('Jira MCP is not configured. Configure its approved executable/environment or import criteria manually.');
  const client = dependencies.client || new Client({ name: 'review-agent-readonly-jira', version: '0.1.0' }, { capabilities: {} });
  const transport = dependencies.transport || new StdioClientTransport({ command: provider.command, args: provider.args || [],
    env: { ...process.env, ...provider.env, READ_ONLY_MODE: 'true', ENABLED_TOOLS: 'jira_get_issue,jira_search_fields' }, stderr: 'ignore' });
  try {
    await client.connect(transport, { timeout: remaining(15000) });
    const tools = (await client.listTools({}, { timeout: remaining(15000) })).tools;
    const getIssue = tools.find(tool => /(^|_)jira_get_issue$/.test(tool.name));
    if (!getIssue) throw new Error('Jira MCP does not expose the read-only issue tool');
    let acceptanceField = process.env.REVIEW_AGENT_JIRA_AC_FIELD;
    if (!acceptanceField) {
      const search = tools.find(tool => /(^|_)jira_search_fields$/.test(tool.name));
      if (search) {
        try {
          const result = unpackTool(await client.callTool({ name: search.name, arguments: { keyword: 'acceptance' } }, undefined, { timeout: remaining(15000) }));
          const fields = Array.isArray(result) ? result : result.fields || result.results || [];
          const matches = fields.filter(field => /^acceptance[ _-]*criteria$/i.test(field.name || ''));
          if (matches.length === 1) acceptanceField = matches[0].id;
        } catch {}
      }
    }
    const read = async issue => normalizeIssue(unpackTool(await client.callTool({ name: getIssue.name,
      arguments: { issue_key: issue, fields: '*all', comment_limit: 20, update_history: false } }, undefined, { timeout: remaining(30000) })), acceptanceField);
    const root = await read(key);
    const limitations = [];
    const related = [];
    for (const relatedKey of [...new Set([root.parentKey, ...root.linkedKeys].filter(Boolean))].slice(0, 5)) {
      try { related.push(await read(relatedKey)); } catch { limitations.push(`Linked issue ${relatedKey} could not be read.`); }
    }
    if (root.linkedKeys.length > 5) limitations.push('Only the first five related issues were inspected.');
    if (!root.criteria.length) limitations.push('No dedicated acceptance-criteria field was found. Configure REVIEW_AGENT_JIRA_AC_FIELD or enter the exact criteria manually; the description was not converted into invented criteria.');
    const snapshot = { ...root, related, source: 'jira-mcp', fetchedAt: new Date().toISOString(), limitations };
    snapshot.revision = crypto.createHash('sha256').update(JSON.stringify({ ...snapshot, fetchedAt: undefined })).digest('hex').slice(0, 16);
    if (!dependencies.client) {
      const directory = process.env.REVIEW_AGENT_STATE_DIR || path.join(__dirname, '..', '.state');
      fs.mkdirSync(directory, { recursive: true });
      const target = path.join(directory, 'jira-health.json');
      const temporary = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ checkedAt: snapshot.fetchedAt, key, status: 'verified' }));
      fs.renameSync(temporary, target);
    }
    return snapshot;
  } catch (error) {
    if (/^Jira MCP|^No dedicated|^Jira response/.test(error.message)) throw error;
    throw new Error('Jira MCP could not read the issue. Verify its URL, authentication, and permissions in your local environment. No credentials were changed.');
  } finally { await client.close().catch(() => {}); }
}

module.exports = { criteriaFromText, fetchJiraContext, issueKey, jiraProviderStatus, jiraReadHealth, manualRequirements, normalizeIssue, plainText, unpackTool };