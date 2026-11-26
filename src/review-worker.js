'use strict';

const { main, loadRules } = require('./review-agent');
const { listJobs } = require('./review-jobs');
const { issueKey } = require('./jira-context');
const { runSandbox } = require('./review-features');
const { fetchJiraContext, manualRequirements } = require('./jira-context');
const { reviewPersonalInstructions } = require('./personal-review');

async function execute(input, dependencies = {}) {
  if (input.type === 'jira') return fetchJiraContext(input.issue);
  if (input.type === 'sandbox') return runSandbox(input, loadRules());
  if (input.type === 'ai-check') {
    const result = (dependencies.reviewPersonalInstructions || reviewPersonalInstructions)({ title: 'Synthetic connection check', headSha: 'synthetic' }, [
      { filename: 'example.js', patch: '@@ -0,0 +1 @@\n+const run = input => eval(input);', content: 'const run = input => eval(input);' },
    ], 'Report the risk in the added eval call only. This is a synthetic connectivity test.');
    if (!['completed', 'incomplete'].includes(result.status)) throw new Error('AI did not return a valid synthetic response. Verify the dedicated Copilot profile login/model access. No real PR code was sent.');
    return { status: result.status, findings: result.findings.length, message: result.status === 'completed'
      ? 'The model returned a validated response for synthetic code. No PR was read or published.'
      : `Model access is verified, but the synthetic assessment is incomplete: ${result.limitations.join(' ')} No PR was read or published.` };
  }
  if (input.type === 'review') {
    let requirements = null;
    if (input.jiraJobId) {
      const source = listJobs().find(job => job.id === input.jiraJobId && job.type === 'jira' && job.status === 'completed');
      if (!source || source.result.key !== issueKey(input.issue)) throw new Error('The saved Jira context does not match this issue. Read it again.');
      requirements = source.result;
    } else if (input.criteria?.trim()) requirements = manualRequirements({ issue: input.issue, criteria: input.criteria });
    else if (input.issue?.trim()) requirements = await fetchJiraContext(input.issue);
    if (requirements && input.includeAI !== true) throw new Error('Comparing Jira criteria requires AI analysis');
    const report = (dependencies.main || main)({ manual: true, target: input.target, force: true, includeAI: input.includeAI, requirements, reviewOptions: input.reviewOptions || {} });
    if (!report) throw new Error('The reviewer is busy. Try again when the active scan completes.');
    const incompleteAI = report.reviewed.some(review => !['not-requested', 'completed'].includes(review.personalReviewStatus));
    const incompleteExternalContext = report.reviewed.some(review => review.externalContextIncomplete);
    return { target: input.target, reviewed: report.reviewed.length, skipped: report.skipped, incompleteAI, incompleteExternalContext,
      message: report.reviewed.length ? incompleteAI
        ? 'Structured analysis finished, but the AI review is incomplete or unavailable. Inspect the PR warning; nothing was published.'
        : incompleteExternalContext ? 'Code analysis finished, but task, Wiki or discussion context could not be fully fetched. Inspect the context sources; nothing was published.'
          : 'Review completed. Drafts are available in the PR workspace; nothing was published.' : 'The PR was not analyzed. Inspect the reported skip reason.' };
  }
  throw new Error('Unsupported job');
}

if (require.main === module) {
  process.once('message', async input => {
    try { const result = await execute(input); process.send({ ok: true, result }, () => process.exit(0)); }
    catch (error) { process.send({ ok: false, error: error.message }, () => process.exit(1)); }
  });
  process.once('disconnect', () => process.exit(1));
}

module.exports = { execute };