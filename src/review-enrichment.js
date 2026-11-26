'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { fetchJiraContext, jiraProviderStatus, plainText, unpackTool } = require('./jira-context');

function contextReferences(input) {
  const text = [input.requirements?.key || '', input.title || '', input.branch || '', input.body || '', ...(input.discussion?.issueComments || []).map(comment => comment.body),
    ...(input.discussion?.reviews || []).map(review => review.body)].join('\n');
  const issues = [...new Set(text.match(/\b[A-Z][A-Z0-9_]{1,20}-\d+\b/g) || [])].slice(0, 3);
  const pages = [...new Set([...text.matchAll(/https:\/\/[^\s)]+\.atlassian\.net\/wiki\/[^\s)]*?\/pages\/(\d+)/g)].map(match => match[1]))].slice(0, 4);
  return { issues, pages };
}

async function enrichContext(input, dependencies = {}) {
  const references = contextReferences(input);
  const deadline = Date.now() + 80000;
  const remaining = maximum => {
    const timeout = Math.min(maximum, deadline - Date.now());
    if (timeout < 1000) throw new Error('Context time budget reached');
    return timeout;
  };
  const result = { issues: [], documents: [], limitations: [], fetchedAt: new Date().toISOString() };
  if (input.requirements) result.issues.push(input.requirements);
  for (const key of references.issues.filter(key => !result.issues.some(issue => issue.key === key))) {
    try { result.issues.push(await (dependencies.fetchJira || fetchJiraContext)(key, { deadline })); }
    catch { result.limitations.push(`Jira issue ${key} could not be read. Its requirements are not verified.`); }
  }
  const jiraText = JSON.stringify(result.issues);
  const pageIds = [...new Set([...references.pages, ...[...jiraText.matchAll(/https:\/\/[^\s"\\]+\.atlassian\.net\/wiki\/[^\s"\\]*?\/pages\/(\d+)/g)].map(match => match[1])])].slice(0, 4);
  const provider = dependencies.provider || jiraProviderStatus();
  if (provider.configured && (references.issues.length || pageIds.length)) {
    const client = dependencies.client || new Client({ name: 'review-agent-context-readonly', version: '0.1.0' }, { capabilities: {} });
    const transport = dependencies.transport || new StdioClientTransport({ command: provider.command, args: provider.args || [],
      env: { ...process.env, ...provider.env, READ_ONLY_MODE: 'true', ENABLED_TOOLS: 'confluence_get_page,confluence_search' }, stderr: 'ignore' });
    try {
      await client.connect(transport, { timeout: remaining(15000) });
      const tools = (await client.listTools({}, { timeout: remaining(15000) })).tools;
      const getPage = tools.find(tool => /(^|_)confluence_get_page$/.test(tool.name));
      const search = tools.find(tool => /(^|_)confluence_search$/.test(tool.name));
      if (!search && !pageIds.length) result.limitations.push('The configured MCP server does not expose read-only Confluence search; related Wiki context could not be checked.');
      if (search && !pageIds.length) {
        for (const key of references.issues.slice(0, 2)) {
          const response = unpackTool(await client.callTool({ name: search.name, arguments: { query: `type=page AND text~"${key}"`, limit: 2 } }, undefined, { timeout: remaining(20000) }));
          for (const page of Array.isArray(response) ? response : response.results || []) {
            if (/^\d+$/.test(String(page.id)) && !pageIds.includes(String(page.id))) pageIds.push(String(page.id));
          }
        }
      }
      for (const pageId of pageIds.slice(0, 4)) {
        if (!getPage) { result.limitations.push(`Confluence page ${pageId} could not be read: tool unavailable.`); continue; }
        try {
          const raw = unpackTool(await client.callTool({ name: getPage.name, arguments: { page_id: pageId, include_metadata: true, convert_to_markdown: true } }, undefined, { timeout: remaining(25000) }));
          const page = raw.metadata || raw.page || raw;
          const content = typeof page.content === 'string' ? page.content : page.content?.value || page.body?.markdown?.value || page.body?.storage?.value || '';
          if (!content) { result.limitations.push(`Confluence page ${pageId} returned no usable content.`); continue; }
          result.documents.push({ id: pageId, source: 'confluence-mcp', title: String(page.title || pageId), url: page.url || '',
            version: typeof page.version === 'number' ? page.version : page.version?.number || null, excerpt: plainText(content).slice(0, 3000), truncated: content.length > 3000 });
        } catch { result.limitations.push(`Confluence page ${pageId} could not be read.`); }
      }
      if (result.documents.length && !dependencies.client) {
        const directory = process.env.REVIEW_AGENT_STATE_DIR || path.join(__dirname, '..', '.state');
        fs.mkdirSync(directory, { recursive: true });
        const target = path.join(directory, 'confluence-health.json');
        const temporary = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify({ checkedAt: result.fetchedAt, status: 'verified', pages: result.documents.length }));
        fs.renameSync(temporary, target);
      }
    } catch { result.limitations.push('Relevant Confluence context could not be fetched; no documentation verification is claimed.'); }
    finally { await client.close().catch(() => {}); }
  } else if (pageIds.length) result.limitations.push('Confluence references were found but no read-only MCP configuration is available.');
  return result;
}

function boundedContext(result) {
  const context = { ...result, issues: result.issues.map(issue => ({ key: issue.key, title: issue.title, source: issue.source, fetchedAt: issue.fetchedAt, revision: issue.revision,
    criteria: issue.criteria, description: String(issue.description || '').slice(0, 4000), comments: (issue.comments || []).slice(-6).map(text => String(text).slice(0, 600)),
    related: (issue.related || []).slice(0, 3).map(related => ({ key: related.key, title: related.title, description: String(related.description || '').slice(0, 1000), comments: (related.comments || []).slice(-2).map(text => String(text).slice(0, 400)) })),
    limitations: [...(issue.limitations || []), 'Task context uses bounded excerpts (description, recent comments and up to three related issues); it is not the full Jira history.'] })) };
  context.revision = crypto.createHash('sha256').update(JSON.stringify({ issues: context.issues.map(issue => ({ ...issue, fetchedAt: undefined })), documents: context.documents, limitations: context.limitations })).digest('hex').slice(0, 16);
  return context;
}

function confluenceReadHealth() {
  try { return JSON.parse(fs.readFileSync(path.join(process.env.REVIEW_AGENT_STATE_DIR || path.join(__dirname, '..', '.state'), 'confluence-health.json'), 'utf8')); }
  catch { return null; }
}

function fetchEnrichment(input, dependencies = {}) {
  if (!contextReferences(input).issues.length && !contextReferences(input).pages.length && !input.requirements) return { issues: [], documents: [], limitations: [] };
  try {
    const raw = (dependencies.run || execFileSync)(process.execPath, [__filename], { input: JSON.stringify(input), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 100000, maxBuffer: 1024 * 1024 });
    const result = JSON.parse(raw);
    if (!Array.isArray(result.issues) || !Array.isArray(result.documents) || !Array.isArray(result.limitations)) throw new Error('Invalid enrichment');
    return result;
  } catch { return { issues: input.requirements ? [input.requirements] : [], documents: [], limitations: ['Automatic Jira/Confluence enrichment failed or timed out. Missing context is not verified.'] }; }
}

if (require.main === module) {
  const fs = require('node:fs');
  enrichContext(JSON.parse(fs.readFileSync(0, 'utf8'))).then(result => process.stdout.write(JSON.stringify(boundedContext(result))))
    .catch(() => { process.stderr.write('Context enrichment failed.\n'); process.exitCode = 1; });
}

module.exports = { boundedContext, confluenceReadHealth, contextReferences, enrichContext, fetchEnrichment };