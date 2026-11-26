'use strict';

const { analyzeWithRules, rulesRevision } = require('./review-rules');
const { reviewPersonalInstructions } = require('./personal-review');

function explainFinding(finding, rules) {
  const rule = rules.rules.find(entry => entry.id === finding.ruleId);
  return { ...finding, explanation: {
    source: finding.source === 'ai' ? 'AI assessment' : 'Structured rule',
    ruleId: finding.ruleId,
    ruleName: rule?.name || (finding.source === 'ai' ? 'Personal AI review' : 'Rule metadata unavailable'),
    reason: finding.rationale || (rule ? `${rule.name}: ${rule.type} condition matched in ${finding.file}.` : finding.message),
    evidence: finding.evidence || '',
    condition: rule?.type || 'model-assessment',
    pattern: rule?.pattern || '',
    limitations: finding.source === 'ai' ? ['Model-generated concern; verify the evidence and impact. No code or acceptance tests were executed.'] : ['Pattern-based heuristic, not a proof of runtime behavior. Check surrounding code before publishing.'],
  } };
}

function sandboxFiles(input) {
  if (typeof input.filename !== 'string' || !input.filename.trim() || input.filename.length > 200 || /(^|\/)\.\.(\/|$)|^\/|[\\\r\n]/.test(input.filename)) throw new Error('Use a repository-relative file path');
  if (typeof input.code !== 'string' || !input.code.trim() || Buffer.byteLength(input.code) > 60000) throw new Error('Provide a code sample or unified diff of at most 60 KB');
  const code = input.code.replaceAll('\r\n', '\n');
  if (input.format === 'diff') {
    if (!/^@@ -\d+/m.test(code)) throw new Error('A unified diff with @@ hunk headers is required');
    return [{ filename: input.filename, patch: code, content: null }];
  }
  if (input.format !== 'code') throw new Error('Choose code or diff mode');
  const lines = code.split('\n');
  return [{ filename: input.filename, patch: `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join('\n')}`, content: code, additions: lines.length, deletions: 0 }];
}

function runSandbox(input, rules, dependencies = {}) {
  const files = sandboxFiles(input);
  const analysis = analyzeWithRules(files, rules);
  const personal = input.includeAI ? (dependencies.reviewPersonalInstructions || reviewPersonalInstructions)(
    { title: 'User-provided sandbox sample', headSha: 'sandbox' }, files,
    rules.personalInstructions?.trim() || 'Review this code for concrete bugs and security risks introduced by the supplied changes.',
  ) : { status: 'not-requested', findings: [], limitations: [] };
  return { rulesRevision: rulesRevision(rules), findings: [...analysis.findings, ...personal.findings].map(finding => explainFinding(finding, rules)),
    personalReview: { status: personal.status, limitations: personal.limitations },
    limitations: ['Sandbox input is never executed or published. Code mode treats every supplied line as added; diff mode has no full-file context.'] };
}

module.exports = { explainFinding, runSandbox, sandboxFiles };