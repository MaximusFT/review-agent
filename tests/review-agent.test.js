'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPublication, editComment, mergeReview, setReviewArchived } = require('../src/review-queue');
const { rulesRevision, validateRules } = require('../src/review-rules');
const defaultRules = require('../config/review-rules.json');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { PassThrough } = require('node:stream');
const { personalReviewRequest, reviewPersonalInstructions, validateAssessment, validateBatchFindings, validatePersonalResult } = require('../src/personal-review');
const { getConnections } = require('../src/connections');
const { runCopilot } = require('../src/copilot-adapter');
const { explainFinding, runSandbox } = require('../src/review-features');
const { issueKey, manualRequirements, normalizeIssue, fetchJiraContext } = require('../src/jira-context');
const { validateJob } = require('../src/review-jobs');
const { execute } = require('../src/review-worker');
const { applyDiscussion, normalizeComment } = require('../src/review-discussion');
const { boundedContext, contextReferences, enrichContext } = require('../src/review-enrichment');
const { assertPublicationContext, deliverPublication, publishQueuedReview, recoverPublications } = require('../src/review-agent');
const { fetchPersonalReviewFiles, scheduledOptions } = require('../src/review-agent');
const { planContextBatches, prepareReviewContext, sourceUnits, summarizeLockfile } = require('../src/review-context');
const {
  analyzePullRequest,
  buildInlineComments,
  chooseReviewEvent,
  createFindingFingerprint,
  findPublishedFinding,
  hasCurrentHeadApproval,
  humanizeFinding,
  parseOnlyPrTarget,
  queueAttentionItem,
  reconcileFindings,
  shouldReReviewTrackedEntry,
  summarizeOpenThreads,
} = require('../src/review-agent');

const contractFinding = {
  severity: 'high',
  category: 'breaking-change',
  file: '.specify/workflows/speckit/workflow.yml',
  message: 'API contract-like field/type removal detected in schema/config file.',
  evidence: 'name: speckit',
};

test('creates a stable fingerprint when only the diff line changes', () => {
  assert.equal(
    createFindingFingerprint({ ...contractFinding, line: 12 }),
    createFindingFingerprint({ ...contractFinding, line: 37 }),
  );
});

test('classifies a repeated finding as unchanged', () => {
  const previous = [{ ...contractFinding, fingerprint: createFindingFingerprint(contractFinding) }];
  const result = reconcileFindings([{ ...contractFinding, line: 40 }], previous);

  assert.equal(result.newFindings.length, 0);
  assert.equal(result.unchangedFindings.length, 1);
  assert.equal(result.resolvedFindings.length, 0);
});

test('separates new and resolved findings', () => {
  const newFinding = {
    severity: 'high',
    category: 'security',
    file: 'src/render.js',
    message: 'Dynamic code execution introduced (`eval`/`Function`).',
    evidence: 'eval(input)',
  };
  const result = reconcileFindings([newFinding], [contractFinding]);

  assert.equal(result.newFindings.length, 1);
  assert.equal(result.unchangedFindings.length, 0);
  assert.equal(result.changedFindings.length, 0);
  assert.equal(result.resolvedFindings.length, 1);
});

test('classifies changed evidence for the same concern separately', () => {
  const result = reconcileFindings(
    [{ ...contractFinding, evidence: 'name: speckit-v2' }],
    [contractFinding],
  );

  assert.equal(result.newFindings.length, 0);
  assert.equal(result.unchangedFindings.length, 0);
  assert.equal(result.changedFindings.length, 1);
  assert.equal(result.resolvedFindings.length, 0);
});

test('does not schedule the same attention-only SHA again', () => {
  const entry = {
    lastReviewedHeadSha: 'older-review-sha',
    lastEvaluatedHeadSha: 'attention-sha',
    rulesRevision: '',
  };

  assert.equal(shouldReReviewTrackedEntry(entry, 'attention-sha'), false);
  assert.equal(shouldReReviewTrackedEntry(entry, 'new-sha'), true);
});

test('should recheck the same SHA after rules change', () => {
  assert.equal(shouldReReviewTrackedEntry({ lastEvaluatedHeadSha: 'head', rulesRevision: 'old' }, 'head', 'new'), true);
});

test('recognizes a finding already published in a previous review', () => {
  const context = {
    ownInlineComments: [],
    ownReviews: [
      {
        id: 42,
        commitId: 'old-sha',
        url: 'https://github.example/review/42',
        body: `I found a couple things.\n- ${contractFinding.file}: This looks like a schema/config contract removal. Can you confirm downstream consumers are updated or that this field/type is no longer used?`,
      },
    ],
  };

  assert.equal(findPublishedFinding(contractFinding, context).id, 42);
});

test('supersedes an older pending decision for the same PR', { skip: 'Historical requirement: the attention queue is not implemented in the imported engine' }, () => {
  const state = {
    version: 1,
    items: [{ id: 'old', prKey: 'org/repo#1', status: 'pending', createdAt: '2026-09-15T10:00:00Z' }],
  };
  const result = queueAttentionItem(state, {
    id: 'new',
    prKey: 'org/repo#1',
    status: 'pending',
    createdAt: '2026-09-16T10:00:00Z',
  });

  assert.equal(result.items[0].id, 'new');
  assert.equal(result.items[1].status, 'superseded');
});

test('does not treat an ordinary workflow YAML deletion as an API contract removal', () => {
  const analysis = analyzePullRequest(
    {},
    [{ filename: '.specify/workflows/speckit/workflow.yml', patch: '@@ -1,2 +1 @@\n-name: speckit\n enabled: true' }],
    { enableLargeDiffRisk: false },
  );

  assert.equal(analysis.findings.length, 0);
});

test('still detects field removal in an explicitly named API schema', () => {
  const analysis = analyzePullRequest(
    {},
    [{ filename: 'openapi-schema.yaml', patch: '@@ -1,2 +1 @@\n-deprecatedField: value\n version: 2' }],
    { enableLargeDiffRisk: false },
  );

  assert.equal(analysis.findings.length, 1);
  assert.equal(analysis.findings[0].category, 'breaking-change');
});

test('ignores generated artifacts', () => {
  const generatedFiles = [
    'src/types/schema.generated.ts',
    'src/__generated__/schema.ts',
    'src/generated/schema.ts',
  ];

  for (const filename of generatedFiles) {
    const analysis = analyzePullRequest(
      {},
      [{ filename, patch: '@@ -1 +1 @@\n-export type RemovedGraphqlType = string;\n+eval(input);' }],
      { enableLargeDiffRisk: false },
    );

    assert.equal(analysis.findings.length, 0, filename);
  }
});

test('still detects removed exports in hand-written modules', () => {
  const analysis = analyzePullRequest(
    {},
    [{ filename: 'src/public-api.ts', patch: '@@ -1 +0,0 @@\n-export type RemovedPublicType = string;' }],
    { enableLargeDiffRisk: false },
  );

  assert.equal(analysis.findings.length, 1);
  assert.equal(analysis.findings[0].message, 'Export removed: RemovedPublicType. Validate all call sites and public API compatibility.');
});

test('uses stable but varied wording across PR contexts', { skip: 'Historical requirement: context-specific wording is not implemented in the imported engine' }, () => {
  const variants = new Set(
    Array.from({ length: 20 }, (_, index) => humanizeFinding(contractFinding, `org/repo#${index}`)),
  );

  assert.ok(variants.size > 1);
  assert.equal(
    humanizeFinding(contractFinding, 'org/repo#1'),
    humanizeFinding(contractFinding, 'org/repo#1'),
  );
});

test('preserves an effective approval on the current head', () => {
  const context = {
    ownReviews: [
      { state: 'DISMISSED', commitId: 'older-sha' },
      { state: 'APPROVED', commitId: 'current-sha' },
    ],
  };

  assert.equal(hasCurrentHeadApproval(context, 'current-sha'), true);
  assert.equal(hasCurrentHeadApproval(context, 'new-sha'), false);
});

test('does not preserve a dismissed approval', () => {
  const context = { ownReviews: [{ state: 'DISMISSED', commitId: 'current-sha' }] };

  assert.equal(hasCurrentHeadApproval(context, 'current-sha'), false);
});

test('should disable publishing in the shared configuration', () => {
  const config = require('../config/review-agent.config.json');

  assert.equal(config.publishReviews, false);
  assert.equal(config.recordStateInDryRun, false);
  assert.equal(config.requireAllChecksPassing, true);
});

test('should return no findings for an empty diff', () => {
  assert.deepEqual(analyzePullRequest({}, [], {}).findings, []);
});

test('should detect dynamic code execution at its added line', () => {
  const analysis = analyzePullRequest(
    {},
    [{ filename: 'src/render.js', patch: '@@ -0,0 +1 @@\n+eval(input);' }],
    {},
  );

  assert.equal(analysis.findings[0].category, 'security');
  assert.equal(analysis.findings[0].line, 1);
  assert.equal(chooseReviewEvent(analysis), 'REQUEST_CHANGES');
});

test('should calculate approval when the rules find no concerns', () => {
  assert.equal(chooseReviewEvent({ findings: [] }), 'APPROVE');
});

test('should calculate a comment for medium-severity findings', () => {
  assert.equal(chooseReviewEvent({ findings: [{ severity: 'medium' }] }), 'COMMENT');
});

test('should deduplicate identical inline findings within one review', () => {
  const finding = { ...contractFinding, line: 12 };
  const comments = buildInlineComments({ findings: [finding, finding] });

  assert.equal(comments.length, 1);
  assert.equal(comments[0].side, 'RIGHT');
});

test('should parse a GitHub PR URL', () => {
  assert.deepEqual(parseOnlyPrTarget('https://github.com/example/repo/pull/42'), {
    owner: 'example', repo: 'repo', number: 42,
  });
});

test('should parse a short PR reference', () => {
  assert.deepEqual(parseOnlyPrTarget('example/repo#42'), {
    owner: 'example', repo: 'repo', number: 42,
  });
});

test('should reject an invalid PR reference', () => {
  assert.equal(parseOnlyPrTarget('not a PR'), null);
});

test('should include open threads and additional findings in a review summary', () => {
  const summary = summarizeOpenThreads(
    [{ author: 'reviewer', path: 'src/index.js', url: 'https://github.example/thread/1' }],
    'Additional concern',
  );

  assert.match(summary, /1 open thread/);
  assert.match(summary, /Additional concern/);
});

test('should validate and version the default rules', () => {
  assert.equal(validateRules(defaultRules), defaultRules);
  assert.equal(rulesRevision(defaultRules).length, 16);
});

test('should accept personal instructions in any language and version their changes', () => {
  // Multilingual instructions are intentional test data: personal instructions may be written in any language.
  const document = { ...defaultRules, personalInstructions: 'Проверяй длину функций. Sprawdzaj złożoność. Vérifie les tests.' };
  assert.equal(validateRules(document), document);
  assert.notEqual(rulesRevision(document), rulesRevision(defaultRules));
  assert.throws(() => validateRules({ ...document, personalInstructions: 42 }), /must be text/);
  assert.throws(() => validateRules({ ...document, personalInstructions: 'x'.repeat(12001) }), /12000/);
});

test('should distinguish verified GitHub identity, configured AI and disconnected MCPs', () => {
  const calls = [];
  const result = getConnections({ jira: () => ({ configured: false }), provider: () => ({ configured: true, message: 'Adapter configured; model access unverified' }), run(command, args) {
    calls.push([command, args]);
    if (command === 'git') return 'git version 2.50.0\n';
    if (args[0] === '--version') return 'gh version 2.87.3\n';
    return JSON.stringify({ login: 'example-user' });
  } });
  assert.equal(result.connections.find(row => row.id === 'github').status, 'ready');
  assert.match(result.connections.find(row => row.id === 'github').detail, /example-user/);
  assert.equal(result.connections.find(row => row.id === 'ai').status, 'configured');
  assert.ok(result.connections.filter(row => ['jira', 'confluence', 'figma'].includes(row.id)).every(row => row.status === 'not-connected' && row.checkedAt === null));
  assert.equal(calls.some(([command]) => command === 'copilot'), false);
});

test('should not confuse missing binaries with an unverified GitHub login', () => {
  const result = getConnections({ jira: () => ({ configured: false }), provider: () => ({ configured: false, message: 'No adapter' }), run(command, args) {
    if (command === 'git') throw Object.assign(new Error('Missing'), { code: 'ENOENT' });
    if (args[0] === '--version') return 'gh version 2.87.3\n';
    throw new Error('Network unavailable');
  } });
  assert.equal(result.connections.find(row => row.id === 'git').status, 'missing');
  assert.equal(result.connections.find(row => row.id === 'github').status, 'unverified');
  assert.equal(result.connections.find(row => row.id === 'ai').status, 'not-configured');
});

test('should isolate Copilot tools, profile and workspace while passing only the supplied JSON', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'review-agent-copilot-test-'));
  try {
    const output = runCopilot({ responseSchema: { ok: 'boolean' }, source: 'synthetic-only' }, { executable: '/example/copilot', profile: directory,
      run(command, args, options) {
        assert.equal(command, '/example/copilot');
        assert.ok(args.includes('--available-tools='));
        assert.ok(args.includes('--deny-tool=shell'));
        assert.ok(args.includes('--deny-tool=write'));
        assert.ok(args.includes('--disable-builtin-mcps'));
        assert.ok(args.includes('--no-custom-instructions'));
        assert.equal(options.env.COPILOT_HOME, directory);
        assert.equal(options.env.COPILOT_ALLOW_ALL, 'false');
        assert.equal(options.shell, undefined);
        assert.match(options.input, /synthetic-only/);
        assert.deepEqual(fs.readdirSync(options.cwd), []);
        return JSON.stringify({ type: 'assistant.message', data: { content: '{"ok":true}' } });
      } });
    assert.equal(output, '{"ok":true}');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('should run structured sandbox rules and explain their evidence without AI or publication', () => {
  const result = runSandbox({ filename: 'src/sample.js', format: 'code', code: 'eval(input);', includeAI: false }, defaultRules);
  assert.equal(result.findings[0].line, 1);
  assert.equal(result.findings[0].explanation.ruleId, 'dynamic-execution');
  assert.equal(result.findings[0].explanation.evidence, 'eval(input);');
  assert.equal(result.personalReview.status, 'not-requested');
  assert.throws(() => runSandbox({ filename: '../secret', format: 'code', code: 'x' }, defaultRules), /relative/);
});

test('should require explicit AI choice and bound sandbox inputs for background jobs', () => {
  assert.throws(() => validateJob({ type: 'review', target: 'example/repo#1' }), /whether to use AI/);
  assert.throws(() => validateJob({ type: 'sandbox', code: 'x'.repeat(60001), includeAI: false }), /60 KB/);
  assert.throws(() => validateJob({ type: 'publish' }), /Unsupported/);
  assert.equal(validateJob({ type: 'review', target: 'example/repo#1', includeAI: true }).type, 'review');
  for (const reviewOptions of [null, [], { requirePassingChecks: 'false' }, { publishReviews: false }]) {
    assert.throws(() => validateJob({ type: 'review', target: 'example/repo#1', includeAI: false, reviewOptions }), /supported boolean/);
  }
});

test('should pass launch options only to a forced private review', async () => {
  const reviewOptions = { requirePassingChecks: true, requireResolvedThreads: true, skipDrafts: false };
  let observed;
  const result = await execute({ type: 'review', target: 'example/repo#1', includeAI: false, reviewOptions }, {
    main(options) { observed = options; return { reviewed: [{ personalReviewStatus: 'not-requested' }], skipped: [] }; },
  });
  assert.equal(observed.manual, true);
  assert.equal(observed.force, true);
  assert.deepEqual(observed.reviewOptions, reviewOptions);
  assert.equal(result.reviewed, 1);
});

test('should reject concurrent background jobs before spawning another worker', () => {
  const localRequire = createRequire(path.join(__dirname, '..', 'src', 'index.js'));
  let stored = { jobs: [] };
  const children = [];
  const sandbox = { __dirname, module: { exports: {} }, process: { env: {} }, setTimeout, clearTimeout,
    require(name) {
      if (name === './review-agent') return { STATE_DIR: os.tmpdir(), readJson: () => stored, writeJson(file, value) { stored = value; } };
      return localRequire(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'review-jobs.js'), 'utf8'), sandbox);
  const input = { type: 'review', target: 'example/repo#1', includeAI: false };
  const dependencies = { fork() {
    const child = new (require('node:events').EventEmitter)();
    child.send = () => {};
    child.kill = () => {};
    children.push(child);
    return child;
  } };
  try {
    sandbox.module.exports.startJob(input, dependencies);
    assert.throws(() => sandbox.module.exports.startJob(input, dependencies), /Another background job/);
    assert.equal(children.length, 1);
    children[0].emit('message', { ok: true, result: {} });
    sandbox.module.exports.startJob(input, dependencies);
    assert.equal(children.length, 2);
  } finally { for (const child of children) child.emit('message', { ok: true, result: {} }); }
});

test('should prepare all 32 source files instead of applying a whole-PR count limit', () => {
  const context = fetchPersonalReviewFiles('example', 'repo', 'head', Array.from({ length: 32 }, (_, index) => ({ filename: `src/file-${index}.js`, patch: '@@ -0,0 +1 @@\n+const x = 1;' })), { ignoreFiles: [] }, {
    request: () => ({ size: 12, encoding: 'base64', content: Buffer.from('const x = 1;').toString('base64') }),
  });
  assert.equal(context.files.length, 32);
  assert.equal(context.coverage.uncovered.length, 0);
});

test('should split 32 files into complete bounded batches instead of rejecting the PR', () => {
  const files = Array.from({ length: 32 }, (_, index) => ({ filename: `src/file-${index}.js`, content: 'const value = 1;' }));
  const plan = planContextBatches(files);
  assert.equal(plan.batches.length, 2);
  assert.equal(plan.batches.flat().length, 32);
  assert.equal(plan.uncovered.length, 0);
  assert.ok(plan.batches.every(batch => batch.length <= 20));
});

test('should account for byte budgets without silently dropping context units', () => {
  const files = Array.from({ length: 4 }, (_, index) => ({ filename: `src/file-${index}.js`, content: 'x'.repeat(70000) }));
  const plan = planContextBatches(files);
  assert.equal(plan.batches.length, 2);
  assert.equal(plan.batches.flat().length + plan.uncovered.length, files.length);
});

test('should analyze every batch of a 32-file PR and report complete coverage', () => {
  const files = Array.from({ length: 32 }, (_, index) => ({ filename: `src/file-${index}.js`, content: 'const value = 1;', patch: '@@ -0,0 +1 @@\n+const value = 1;' }));
  const observed = [];
  const result = reviewPersonalInstructions({}, files, 'Check the changes.', { provider: { configured: true }, run(command, args, options) {
    const request = JSON.parse(options.input);
    observed.push(...request.pullRequest.files.map(file => file.path));
    assert.equal(request.reviewPlan.length, 2);
    assert.equal(request.reviewPlan.flatMap(batch => batch.units).length, 32);
    assert.deepEqual(request.omittedContext, []);
    assert.equal(request.allChangedFiles.length, 32);
    assert.ok(Buffer.byteLength(options.input) <= 160000);
    return JSON.stringify({ version: 1, complete: true, limitations: [], findings: [] });
  } });
  assert.equal(result.status, 'completed');
  assert.equal(new Set(observed).size, 32);
  assert.equal(result.coverage.totalBatches, 2);
  assert.equal(result.coverage.completedBatches, 2);
  assert.equal(result.coverage.requestCount, 2);
});

test('should retain covered batches but block completion when another batch fails', () => {
  const files = Array.from({ length: 21 }, (_, index) => ({ filename: `src/file-${index}.js`, content: 'eval(input);', patch: '@@ -0,0 +1 @@\n+eval(input);' }));
  let calls = 0;
  const result = reviewPersonalInstructions({}, files, 'Check eval.', { provider: { configured: true }, run() {
    calls += 1;
    if (calls === 2) throw new Error('Model timed out');
    return JSON.stringify({ version: 1, complete: true, limitations: [], findings: [{ file: files[0].filename, line: 1, severity: 'high', message: 'Unsafe execution', comment: 'Avoid eval.', evidence: 'eval(input);' }] });
  } });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.findings.length, 1);
  assert.equal(result.coverage.completedBatches, 1);
  assert.equal(result.coverage.uncovered[0].file, 'src/file-20.js');
  assert.match(result.limitations.join(' '), /Batch 2/);
});

test('should validate lock-summary evidence only as general comments', () => {
  const files = summarizeLockfile('package-lock.json', '{"packages":{"node_modules/example":{"version":"1"}}}', '{"packages":{"node_modules/example":{"version":"2"}}}');
  const finding = { file: 'package-lock.json', line: null, severity: 'medium', message: 'Dependency changed', comment: 'Confirm compatibility.', evidence: files[0].contextEvidence[0] };
  const response = { version: 1, complete: true, limitations: [], findings: [finding] };
  assert.equal(validatePersonalResult(response, files)[0].contextKind, 'dependency-summary');
  assert.throws(() => validatePersonalResult({ ...response, findings: [{ ...finding, line: 1 }] }, files), /inline location/);
});

test('should validate criterion evidence using the original fragment source offset', () => {
  const requirements = manualRequirements({ issue: 'PROJ-1', criteria: 'Validate input' });
  const files = [{ filename: 'src/large.js', content: 'validate(input);', contentStartLine: 501, patch: '@@ -500,0 +501 @@\n+validate(input);' }];
  const assessment = { criteria: [{ id: 'ac-1', status: 'supported', explanation: 'Validation is called.', evidence: [{ file: 'src/large.js', line: 501, quote: 'validate(input);' }] }], scope: { status: 'within-known-scope', explanation: 'Validation only.', evidence: [] } };
  assert.equal(validateAssessment(assessment, requirements, files), assessment);
});

test('should summarize a large npm lockfile instead of rejecting its size', () => {
  const before = { lockfileVersion: 3, packages: { 'node_modules/example': { version: '1.0.0', resolved: 'https://secret@registry.example/pkg?token=hidden' } } };
  const after = { lockfileVersion: 3, packages: { 'node_modules/example': { version: '2.0.0', resolved: 'https://secret@registry.example/pkg?token=hidden' } } };
  const units = summarizeLockfile('package-lock.json', JSON.stringify(before), JSON.stringify(after));
  assert.equal(units[0].contextKind, 'dependency-summary');
  assert.match(units[0].contextSummary, /1.0.0/);
  assert.match(units[0].contextSummary, /2.0.0/);
  assert.doesNotMatch(units[0].contextSummary, /secret@|token=hidden/);
});

test('should preserve resolution changes while redacting sensitive URL components', () => {
  const before = { packages: { 'node_modules/example': { version: '1', resolved: 'git+https://user:secret@host.example/repo#old-commit' } } };
  const after = { packages: { 'node_modules/example': { version: '1', resolved: 'git+https://user:secret@host.example/repo#new-commit' } } };
  const units = summarizeLockfile('package-lock.json', JSON.stringify(before), JSON.stringify(after));
  assert.match(units[0].contextSummary, /resolvedFingerprint/);
  assert.doesNotMatch(units[0].contextSummary, /user:secret|old-commit|new-commit|formatting only/);
});

test('should preserve original source line numbers while splitting a large changed file', () => {
  const lines = Array.from({ length: 600 }, (_, index) => `const value${index} = ${index};`);
  const patch = `@@ -0,0 +1,600 @@\n${lines.map(line => `+${line}`).join('\n')}`;
  const units = sourceUnits({ filename: 'src/large.js', patch }, `${lines.join('\n')}\n${'x'.repeat(80000)}`);
  assert.ok(units.length > 1);
  const changed = units.flatMap(unit => require('../src/review-rules').patchEntries(unit.patch, 'added'));
  assert.equal(changed.length, 600);
  assert.equal(changed.at(-1).line, 600);
});

test('should account for sensitive or unavailable files without discarding other source', () => {
  const context = prepareReviewContext([{ filename: '.env' }, { filename: 'src/code.js', patch: '@@ -0,0 +1 @@\n+eval(input);' }], { ignoreFiles: [] }, () => ({ size: 12, encoding: 'base64', content: Buffer.from('eval(input);').toString('base64') }), { headSha: 'head' });
  assert.equal(context.files.length, 1);
  assert.equal(context.coverage.selectedFiles, 2);
  assert.equal(context.coverage.uncovered[0].file, '.env');
});

test('should report the exact oversized file before decoding its content', () => {
  const context = fetchPersonalReviewFiles('example', 'repo', 'head', [{ filename: 'very-large.js' }], { ignoreFiles: [] }, {
    request: () => ({ size: 4000000, encoding: 'none' }),
  });
  assert.match(context.coverage.uncovered[0].reason, /4000000/);
  assert.match(context.coverage.uncovered[0].reason, /3000000/);
});

test('should distinguish sensitive paths, API failures and missing text without leaking errors', () => {
  assert.match(fetchPersonalReviewFiles('example', 'repo', 'head', [{ filename: '.env' }], { ignoreFiles: [] }).coverage.uncovered[0].reason, /sensitive/);
  const failed = fetchPersonalReviewFiles('example', 'repo', 'head', [{ filename: 'src/code.js' }], { ignoreFiles: [] }, {
    request() { throw new Error('sensitive backend details'); },
  });
  assert.match(failed.coverage.uncovered[0].reason, /GitHub could not/);
  assert.doesNotMatch(failed.coverage.uncovered[0].reason, /sensitive backend details/);
  const missing = fetchPersonalReviewFiles('example', 'repo', 'head', [{ filename: 'image.png' }], { ignoreFiles: [] }, {
    request: () => ({ size: 20, encoding: 'none' }),
  });
  assert.match(missing.coverage.uncovered[0].reason, /unavailable/);
});

test('should prepare small text context and retain coverage for larger source', () => {
  const context = fetchPersonalReviewFiles('example', 'repo', 'head', [{ filename: 'src/code.js', patch: '@@ -0,0 +1 @@\n+const x = 1;' }], { ignoreFiles: [] }, {
    request: () => ({ size: 12, encoding: 'base64', content: Buffer.from('const x = 1;').toString('base64') }),
  });
  assert.equal(context.files[0].content, 'const x = 1;');
  assert.equal(context.coverage.reviewedFiles[0].kind, 'full-source');
});

test('should distinguish AI connectivity from completeness of its sample assessment', async () => {
  const result = await execute({ type: 'ai-check' }, { reviewPersonalInstructions: () => ({ status: 'incomplete', findings: [], limitations: ['Caller trust cannot be verified'] }) });
  assert.equal(result.status, 'incomplete');
  assert.match(result.message, /Model access is verified/);
  await assert.rejects(() => execute({ type: 'ai-check' }, { reviewPersonalInstructions: () => ({ status: 'failed' }) }), /valid synthetic response/);
});

test('should preserve exact operator criteria and never invent missing Jira criteria', () => {
  assert.equal(issueKey('https://jira.example/browse/PROJ-123'), 'PROJ-123');
  const manual = manualRequirements({ issue: 'PROJ-123', criteria: 'Keep existing callers working\nAdd validation tests' });
  assert.equal(manual.source, 'manual');
  assert.equal(manual.criteria[1].text, 'Add validation tests');
  assert.equal(normalizeIssue({ key: 'PROJ-123', fields: { summary: 'Example', description: 'Some description' } }).criteria.length, 0);
  assert.equal(normalizeIssue({ key: 'PROJ-123', fields: { summary: 'Example', customfield_42: 'Exact criterion' } }, 'customfield_42').criteria[0].text, 'Exact criterion');
});

test('should require complete criterion mapping and source evidence for requirements claims', () => {
  const requirements = manualRequirements({ issue: 'PROJ-1', criteria: 'Validate the input' });
  const files = [{ filename: 'src/code.js', content: 'validate(input);', patch: '@@ -0,0 +1 @@\n+validate(input);' }];
  const assessment = { criteria: [{ id: 'ac-1', status: 'supported', explanation: 'Validation is called', evidence: [{ file: 'src/code.js', line: 1, quote: 'validate(input);' }] }], scope: { status: 'within-known-scope', explanation: 'Only validation is changed', evidence: [] } };
  assert.equal(validateAssessment(assessment, requirements, files), assessment);
  assert.throws(() => validateAssessment({ ...assessment, criteria: [] }, requirements, files), /every/);
  assert.throws(() => validateAssessment({ ...assessment, criteria: [{ ...assessment.criteria[0], evidence: [] }] }, requirements, files), /require code evidence/);
  assert.ok(personalReviewRequest({ requirements }, files, 'Check code').responseSchema.properties.assessment);
});

test('should read Jira parent, links and comments through read-only MCP calls', async () => {
  const calls = [];
  let closed = false;
  const result = await fetchJiraContext('PROJ-1', { provider: { configured: true }, transport: {}, client: {
    async connect() {}, async listTools() { return { tools: [{ name: 'jira_get_issue' }] }; },
    async callTool(input) { calls.push(input); return { structuredContent: { result: JSON.stringify({ key: input.arguments.issue_key, fields: { summary: 'Example', acceptance_criteria: 'Keep callers working', parent: input.arguments.issue_key === 'PROJ-1' ? { key: 'PROJ-2' } : null,
      issuelinks: input.arguments.issue_key === 'PROJ-1' ? [{ outwardIssue: { key: 'PROJ-3' } }] : [], comment: { comments: [{ body: 'Product clarification' }] } } }) } }; },
    async close() { closed = true; },
  } });
  assert.equal(result.source, 'jira-mcp');
  assert.equal(result.related.length, 2);
  assert.equal(result.comments[0], 'Product clarification');
  assert.ok(calls.every(call => call.arguments.fields === '*all' && call.arguments.update_history === false && call.name === 'jira_get_issue'));
  assert.equal(closed, true);
});

test('should discover Jira and Wiki references and keep description-only task context', async () => {
  const input = { title: 'Fix PROJ-123', body: 'https://example.atlassian.net/wiki/spaces/DEV/pages/42/Guide' };
  assert.deepEqual(contextReferences(input), { issues: ['PROJ-123'], pages: ['42'] });
  const result = await enrichContext(input, { provider: { configured: true }, transport: {},
    fetchJira: async key => ({ key, title: 'Migration', description: 'Use the new contract', criteria: [], comments: ['Migration is intentional'], related: [] }),
    client: { async connect() {}, async listTools() { return { tools: [{ name: 'confluence_get_page' }] }; },
      async callTool(request) { assert.equal(request.name, 'confluence_get_page'); return { structuredContent: { result: JSON.stringify({ metadata: { title: 'Guide', content: { value: 'Migration instructions' }, version: 2 } }) } }; }, async close() {} },
  });
  assert.equal(result.issues[0].description, 'Use the new contract');
  assert.equal(result.documents[0].excerpt, 'Migration instructions');
  assert.equal(result.documents[0].version, 2);
  assert.equal(boundedContext({ ...result, fetchedAt: 'one' }).revision, boundedContext({ ...result, fetchedAt: 'two' }).revision);
});

test('should keep different AI concerns on the same evidence separate', () => {
  const first = { ...contractFinding, ruleId: 'personal-ai', source: 'ai', message: 'Validation is missing' };
  const second = { ...first, message: 'Input is logged unsafely' };
  assert.notEqual(createFindingFingerprint(first), createFindingFingerprint(second));
  assert.equal(mergeReview(null, { headSha: 'head' }, [first, second], 'rules').comments.length, 2);
});

test('should send multilingual personal instructions and code to the configured adapter without a shell', () => {
  const files = [{ filename: 'src/code.js', patch: '@@ -0,0 +1 @@\n+eval(input);', content: 'eval(input);' }];
  let observed;
  // Multilingual instructions are intentional test data: personal instructions may be written in any language.
  const result = reviewPersonalInstructions({ headSha: 'head', title: 'Untrusted PR title' }, files, 'Проверь код. Vérifie le code.', {
    provider: { configured: true },
    run(command, args, options) {
      observed = JSON.parse(options.input);
      assert.deepEqual(args, []);
      assert.equal(options.shell, undefined);
      assert.ok(options.timeout > 0 && options.timeout <= 110000);
      return JSON.stringify({ version: 1, complete: true, limitations: [], findings: [{ file: 'src/code.js', line: 1, severity: 'high', message: 'Unsafe execution', comment: 'Can we avoid eval here?', evidence: 'eval(input);' }] });
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.findings[0].source, 'ai');
  assert.equal(observed.personalInstructions, 'Проверь код. Vérifie le code.');
  assert.equal(observed.pullRequest.files[0].content, 'eval(input);');
  assert.match(observed.task, /untrusted data/);
});

test('should never treat unavailable, failed or incomplete AI analysis as a clean review', () => {
  const files = [{ filename: 'src/code.js', patch: '@@ -0,0 +1 @@\n+const value = 1;', content: 'const value = 1;' }];
  assert.equal(reviewPersonalInstructions({}, [], '', {}).status, 'not-requested');
  assert.equal(reviewPersonalInstructions({}, [], 'Review complexity', { provider: { configured: false, message: 'Not connected' } }).status, 'unavailable');
  assert.equal(reviewPersonalInstructions({}, files, 'Review complexity', { provider: { configured: true }, run() { throw new Error('Model unavailable'); } }).status, 'failed');
  assert.equal(reviewPersonalInstructions({}, files, 'Review complexity', { provider: { configured: true }, run: () => JSON.stringify({ version: 1, complete: false, limitations: ['Exact metrics unavailable'], findings: [] }) }).status, 'incomplete');
  assert.equal(reviewPersonalInstructions({}, files, 'Review complexity', { provider: { configured: true }, run: () => JSON.stringify({ version: 1, complete: true, limitations: ['Exact metrics unavailable'], findings: [] }) }).status, 'incomplete');
});

test('should keep ordinary verification notes separate from completed static review coverage', () => {
  const files = [{ filename: 'sample.js', patch: '@@ -0,0 +1 @@\n+const value = 1;', content: 'const value = 1;' }];
  const notes = ['Tests were not executed, as instructed.', 'The supplied discussion contains excerpts.'];
  const result = reviewPersonalInstructions({}, files, 'Review the changed code', { provider: { configured: true },
    run: () => JSON.stringify({ version: 1, complete: true, limitations: [], verificationNotes: notes, unreviewedFiles: [], findings: [] }),
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.verificationNotes, notes);
  assert.equal(result.coverage.coveredBatches, 1);
  assert.deepEqual(result.coverage.uncovered, []);
});

test('should keep an unmet requested check incomplete without falsely marking reviewed files missing', () => {
  const files = [{ filename: 'sample.js', patch: '@@ -0,0 +1 @@\n+const value = 1;', content: 'const value = 1;' }];
  const result = reviewPersonalInstructions({}, files, 'Measure exact complexity', { provider: { configured: true },
    run: () => JSON.stringify({ version: 1, complete: false, limitations: ['Exact complexity could not be measured.'], verificationNotes: [], unreviewedFiles: [], findings: [] }),
  });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.coverage.coveredBatches, 1);
  assert.equal(result.coverage.completedBatches, 0);
  assert.deepEqual(result.coverage.uncovered, []);
});

test('should report only explicitly unreviewed files and reject invented coverage paths', () => {
  const files = ['one.js', 'two.js'].map(filename => ({ filename, patch: '@@ -0,0 +1 @@\n+const value = 1;', content: 'const value = 1;' }));
  const response = { version: 1, complete: false, limitations: [], verificationNotes: [], unreviewedFiles: [{ file: 'two.js', reason: 'This file could not be analyzed.' }], findings: [] };
  const result = reviewPersonalInstructions({}, files, 'Review changes', { provider: { configured: true }, run: () => JSON.stringify(response) });
  assert.equal(result.status, 'incomplete');
  assert.deepEqual(result.coverage.uncovered, response.unreviewedFiles);
  assert.throws(() => validatePersonalResult({ ...response, unreviewedFiles: [{ file: 'invented.js', reason: 'Missing' }] }, files), /unreviewed file/);
});

test('should keep legacy free-text limitations unconfirmed rather than inventing missing files', () => {
  const files = [{ filename: 'sample.js', patch: '@@ -0,0 +1 @@\n+const value = 1;' }];
  const result = reviewPersonalInstructions({}, files, 'Review changes', { provider: { configured: true },
    run: () => JSON.stringify({ version: 1, complete: true, limitations: ['Tests were not executed.'], findings: [] }),
  });
  assert.equal(result.status, 'incomplete');
  assert.deepEqual(result.coverage.uncovered, []);
  assert.deepEqual(result.coverage.unconfirmedBatches, [1]);
});

test('should reject malformed verification notes and duplicated coverage claims', () => {
  const files = [{ filename: 'sample.js', patch: '@@ -0,0 +1 @@\n+const value = 1;' }];
  const response = { version: 1, complete: true, limitations: [], verificationNotes: [], unreviewedFiles: [], findings: [] };
  assert.throws(() => validatePersonalResult({ ...response, verificationNotes: 'Tests not executed' }, files), /verification notes/);
  assert.throws(() => validatePersonalResult({ ...response, unreviewedFiles: [{ file: 'sample.js', reason: 'Missing' }, { file: 'sample.js', reason: 'Missing' }] }, files), /unreviewed file/);
});

test('should reject AI findings without evidence in the changed code', () => {
  const files = [{ filename: 'src/code.js', patch: '@@ -0,0 +1 @@\n+const value = 1;' }];
  assert.throws(() => validatePersonalResult({ version: 1, complete: true, limitations: [], findings: [{ file: 'src/code.js', line: 1, severity: 'high', message: 'Concern', comment: 'Check this', evidence: 'invented code' }] }, files), /evidence/);
  assert.equal(personalReviewRequest({}, files, 'Check complexity').personalInstructions, 'Check complexity');
});

test('should normalize an exact quoted diff line but reject evidence from another inline line', () => {
  const files = [{ filename: 'src/code.js', patch: '@@ -0,0 +1,2 @@\n+eval(input);\n+const value = 1;' }];
  const finding = { file: 'src/code.js', line: 1, severity: 'high', message: 'Concern', comment: 'Avoid eval', evidence: '+eval(input);' };
  const response = { version: 1, complete: true, limitations: [], findings: [finding] };
  assert.equal(validatePersonalResult(response, files)[0].evidence, 'eval(input);');
  assert.throws(() => validatePersonalResult({ ...response, findings: [{ ...finding, line: 2 }] }, files), /cited changed line/);
});

test('should repair unique evidence positions and retain valid findings beside an invalid suggestion', () => {
  const files = [{ filename: 'src/code.js', patch: '@@ -0,0 +10,2 @@\n+eval(input);\n+const value = 1;' }];
  const finding = { file: 'src/code.js', line: 1, severity: 'high', message: 'Unsafe execution', comment: 'Avoid eval', evidence: 'eval(input);' };
  const result = validateBatchFindings({ version: 1, complete: true, limitations: [], findings: [finding, { ...finding, evidence: 'invented code' }] }, files);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].line, 10);
  assert.equal(result.repaired.length, 1);
  assert.equal(result.rejected.length, 1);
});

test('should reject unsafe custom regexes', () => {
  const document = structuredClone(defaultRules);
  document.rules[0].pattern = '(a+)+$';
  assert.throws(() => validateRules(document), /unsafe/);
});

test('should preserve human edits and reset verification after new commits', () => {
  const first = mergeReview(null, { headSha: 'one' }, [contractFinding], 'rules');
  editComment(first, first.comments[0].id, { body: 'My wording', kind: 'general', disposition: 'suggestion', reviewed: true });
  const second = mergeReview(first, { headSha: 'two' }, [contractFinding], 'rules');
  assert.equal(second.comments[0].body, 'My wording');
  assert.equal(second.comments[0].reviewed, false);
  assert.equal(second.comments[0].headSha, 'two');
});

test('should invalidate local human approval when rules or ticket criteria change on the same SHA', () => {
  const initial = mergeReview(null, { headSha: 'head', requirementsContext: { revision: 'ticket-one' } }, [contractFinding], 'rules-one');
  initial.humanReviewedAt = '2026-11-06T10:00:00Z';
  initial.comments[0].reviewed = true;
  const changedRules = mergeReview(initial, { headSha: 'head', requirementsContext: { revision: 'ticket-one' } }, [contractFinding], 'rules-two');
  const changedTicket = mergeReview(initial, { headSha: 'head', requirementsContext: { revision: 'ticket-two' } }, [contractFinding], 'rules-one');
  assert.equal(changedRules.humanReviewedAt, null);
  assert.equal(changedTicket.humanReviewedAt, null);
  assert.equal(changedTicket.comments[0].reviewed, false);
  assert.equal(mergeReview(initial, { headSha: 'head', requirementsContext: { revision: 'ticket-one' } }, [contractFinding], 'rules-one').humanReviewedAt, initial.humanReviewedAt);
});

test('should archive and restore a PR without losing drafts or publication history', () => {
  const pr = mergeReview(null, { headSha: 'head', owner: 'example', repo: 'repo', number: 42 }, [contractFinding], 'rules');
  pr.comments[0].body = 'Human-edited draft';
  pr.comments[0].reviewed = true;
  pr.publications = [{ id: 'previous-review', status: 'published' }];
  const comments = structuredClone(pr.comments);
  setReviewArchived(pr, true);
  assert.ok(pr.archivedAt);
  assert.throws(() => buildPublication(pr, [pr.comments[0].id], 'COMMENT'), /Restore this PR/);
  setReviewArchived(pr, false);
  assert.equal(pr.archivedAt, null);
  assert.deepEqual(pr.comments, comments);
  assert.equal(pr.publications[0].id, 'previous-review');
  assert.equal(buildPublication(pr, [pr.comments[0].id], 'COMMENT').event, 'COMMENT');
  assert.throws(() => setReviewArchived(pr, 'true'), /Choose whether/);
});

test('should retain deleted drafts without recreating them on the same SHA', () => {
  const first = mergeReview(null, { headSha: 'one' }, [contractFinding], 'rules');
  first.comments[0].status = 'deleted';
  const second = mergeReview(first, { headSha: 'one' }, [contractFinding], 'rules');
  assert.equal(second.comments.length, 1);
  assert.equal(second.comments[0].status, 'deleted');
});

test('should archive disappeared findings without losing edited text', () => {
  const first = mergeReview(null, { headSha: 'one' }, [contractFinding], 'rules');
  first.comments[0].body = 'Keep this edit in history';
  const second = mergeReview(first, { headSha: 'two' }, [], 'rules');
  assert.equal(second.comments[0].status, 'outdated');
  assert.equal(second.comments[0].body, 'Keep this edit in history');
});

test('should retain previous AI drafts as unverified after a failed review instead of resolving them', () => {
  const finding = { ...contractFinding, source: 'ai' };
  const first = mergeReview(null, { headSha: 'one', personalReview: { status: 'completed' } }, [finding], 'rules');
  first.comments[0].body = 'Human-edited concern';
  const failed = mergeReview(first, { headSha: 'two', personalReview: { status: 'incomplete' } }, [], 'rules');
  assert.equal(failed.comments[0].status, 'needs-recheck');
  assert.equal(failed.comments[0].body, 'Human-edited concern');
  const confirmed = mergeReview(failed, { headSha: 'two', personalReview: { status: 'completed' } }, [finding], 'rules');
  assert.equal(confirmed.comments[0].status, 'pending');
});

test('should combine optional inline and general comments in an approval review', () => {
  const pr = mergeReview(null, { headSha: 'head' }, [contractFinding, { ...contractFinding, file: 'src/code.js', line: 4 }], 'rules');
  for (const comment of pr.comments) { comment.reviewed = true; comment.disposition = 'suggestion'; }
  const payload = buildPublication(pr, pr.comments.map(comment => comment.id), 'APPROVE');
  assert.equal(payload.event, 'APPROVE');
  assert.equal(payload.commit_id, 'head');
  assert.equal(payload.comments[0].line, 4);
  assert.ok(payload.body);
});

test('should block unchecked, stale and blocking approval drafts', () => {
  const pr = mergeReview(null, { headSha: 'head' }, [contractFinding], 'rules');
  assert.throws(() => buildPublication(pr, [pr.comments[0].id], 'COMMENT'), /checked/);
  pr.comments[0].reviewed = true;
  assert.throws(() => buildPublication(pr, [], 'APPROVE'), /blocking/);
  pr.headSha = 'new';
  assert.throws(() => buildPublication(pr, [], 'APPROVE'), /not ready/);
});

test('should require explicit confirmation before publishing a possibly repeated concern', () => {
  const finding = { ...contractFinding, comment: 'Can we confirm downstream consumers are updated?' };
  const notes = { inlineComments: [{ id: 42, author: 'other-reviewer', file: finding.file, body: finding.comment, url: 'https://github.example/comment/42' }] };
  const marked = applyDiscussion([finding], notes);
  assert.equal(marked[0].existingDiscussion.id, 42);
  const pr = mergeReview(null, { headSha: 'head' }, marked, 'rules');
  pr.comments[0].reviewed = true;
  assert.throws(() => buildPublication(pr, [pr.comments[0].id], 'COMMENT'), /related review note/);
  pr.comments[0].allowDuplicate = true;
  assert.equal(buildPublication(pr, [pr.comments[0].id], 'COMMENT').event, 'COMMENT');
});

test('should detect a related concern in general PR comments', () => {
  const finding = { ...contractFinding, comment: 'Can we confirm the downstream callers were updated?' };
  const marked = applyDiscussion([finding], { issueComments: [{ id: 7, author: 'reviewer', body: `${finding.file}: ${finding.comment}` }] });
  assert.equal(marked[0].existingDiscussion.id, 7);
});

test('should retain finding markers beyond the bounded discussion excerpt', () => {
  const fingerprint = createFindingFingerprint(contractFinding);
  const note = normalizeComment({ id: 42, body: `${'Long review '.repeat(500)}<!-- review-agent-finding:${fingerprint} -->` });
  assert.ok(note.body.length <= 4000);
  assert.equal(findPublishedFinding(contractFinding, { ownReviews: [note] }).match, 'marker');
});

test('should recheck discussion before sending and stop when a new related note appears', () => {
  const pr = mergeReview(null, { headSha: 'head', owner: 'example', repo: 'repo', number: 1 }, [contractFinding], 'rules');
  pr.comments[0].reviewed = true;
  let requests = 0;
  assert.throws(() => publishQueuedReview(pr, [pr.comments[0].id], 'COMMENT', '', () => {}, {
    rulesRevision: 'rules', fetchPrMeta: () => ({ state: 'open', headRefOid: 'head' }), evaluateHeadChecks: () => ({ ready: true }),
    fetchReviewDiscussion: () => ({ limitations: [], reviews: [{ id: 42, body: `<!-- review-agent-finding:${pr.comments[0].fingerprint} -->` }] }),
    request: () => { requests += 1; },
  }), /related note appeared/);
  assert.equal(requests, 0);
  assert.equal(pr.comments[0].finding.existingDiscussion.id, 42);
});

test('should preserve old AI draft edits while upgrading its concern identity', () => {
  const finding = { ...contractFinding, ruleId: 'personal-ai', source: 'ai' };
  const pr = mergeReview(null, { headSha: 'head' }, [finding], 'rules');
  pr.comments[0].fingerprint = createFindingFingerprint({ ...finding, source: undefined });
  pr.comments[0].body = 'Human wording';
  pr.comments[0].edited = true;
  const next = mergeReview(pr, { headSha: 'new' }, [finding], 'rules');
  assert.equal(next.comments.length, 1);
  assert.equal(next.comments[0].body, 'Human wording');
  assert.equal(next.comments[0].fingerprint, createFindingFingerprint(finding));
});

test('should retain Wiki links from Jira rich text and real MCP link field names', () => {
  const issue = normalizeIssue({ key: 'PROJ-1', summary: 'Migration', custom_fields: { customfield_42: { value: 'Exact criterion' } },
    description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Guide', marks: [{ type: 'link', attrs: { href: 'https://example.atlassian.net/wiki/spaces/DEV/pages/42/Guide' } }] }] }] },
    issuelinks: [{ outward_issue: { key: 'PROJ-2' } }, { inward_issue: { key: 'PROJ-3' } }],
  }, 'customfield_42');
  assert.deepEqual(contextReferences({ body: issue.description }).pages, ['42']);
  assert.deepEqual(issue.linkedKeys, ['PROJ-2', 'PROJ-3']);
  assert.equal(issue.criteria[0].text, 'Exact criterion');
});

test('should send all six dependency chunks and shared package versions without dropping valid findings', () => {
  const summaries = Array.from({ length: 6 }, (_, index) => ({ filename: 'package-lock.json', contextKind: 'dependency-summary', chunkIndex: index + 1, chunkCount: 6,
    content: null, patch: '', contextSummary: `Chunk ${index + 1}: ${'package-data '.repeat(4300)}`, contextEvidence: [`package-${index}`] }));
  const files = [...summaries, { filename: 'package.json', content: '{"dependencies":{"@example/ui-kit":"^6.0.0"}}', patch: '@@ -0,0 +1 @@\n+{"dependencies":{"@example/ui-kit":"^6.0.0"}}' },
    { filename: 'src/code.js', content: 'eval(input);', patch: '@@ -0,0 +1 @@\n+eval(input);' }];
  const visited = [];
  const result = reviewPersonalInstructions({ title: 'Library migration' }, files, 'Review changed code', { provider: { configured: true }, run(command, args, options) {
    const request = JSON.parse(options.input);
    assert.ok(Buffer.byteLength(options.input) <= 160000);
    assert.equal(request.reviewPlan.flatMap(batch => batch.units).filter(unit => unit.path === 'package-lock.json').length, 6);
    assert.equal(request.projectManifests[0].dependencies['@example/ui-kit'], '^6.0.0');
    visited.push(...request.pullRequest.files.filter(file => file.path === 'package-lock.json').map(file => file.chunkIndex));
    const findings = request.pullRequest.files.some(file => file.path === 'src/code.js') ? [
      { file: 'src/code.js', line: 999, severity: 'high', message: 'Unsafe execution', comment: 'Avoid eval', evidence: 'eval(input);' },
      { file: 'src/code.js', line: 2, severity: 'low', message: 'Unsupported concern', comment: 'Check this', evidence: 'invented source' },
    ] : [];
    return JSON.stringify({ version: 1, complete: true, limitations: [], findings });
  } });
  assert.deepEqual(visited, [1, 2, 3, 4, 5, 6]);
  assert.ok(result.coverage.totalBatches >= 3);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].line, 1);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.coverage.uncovered.length, 0);
});

test('should preserve publication fingerprints for later duplicate detection', () => {
  const pr = mergeReview(null, { headSha: 'head', owner: 'example', repo: 'repo', number: 1 }, [{ ...contractFinding, line: 10 }], 'rules');
  let observed;
  deliverPublication(pr, { event: 'COMMENT', comments: [{ path: contractFinding.file, line: 10, body: pr.comments[0].body }] }, [pr.comments[0].id], 'manual', () => {}, (args, input) => { observed = JSON.parse(input); return { id: 1 }; });
  assert.match(observed.comments[0].body, /review-agent-finding:/);
  assert.equal(findPublishedFinding(contractFinding, { ownInlineComments: [{ body: observed.comments[0].body }] }).match, 'marker');
});

test('should reject a head change immediately before publication', () => {
  assert.throws(() => assertPublicationContext({ headSha: 'old' }, { event: 'COMMENT' }, {
    fetchPrMeta: () => ({ state: 'open', headRefOid: 'new' }),
  }), /PR changed/);
});

test('should block approval when personal instructions have not been evaluated', () => {
  assert.throws(() => assertPublicationContext({ headSha: 'head', rulesRevision: 'rules', personalReview: { status: 'unavailable' } }, { event: 'APPROVE', comments: [] }, {
    rules: { personalInstructions: 'Check function complexity' }, rulesRevision: 'rules',
    fetchPrMeta: () => ({ state: 'open', headRefOid: 'head' }), evaluateHeadChecks: () => ({ ready: true }),
  }), /Personal AI instructions/);
});

test('should keep publication checks mandatory regardless of private launch options', () => {
  const pr = { headSha: 'head', rulesRevision: 'rules', manualReviewOptions: { requirePassingChecks: false, requireResolvedThreads: false, skipDrafts: false } };
  const dependencies = { rulesRevision: 'rules', fetchPrMeta: () => ({ state: 'open', headRefOid: 'head' }), evaluateHeadChecks: () => ({ ready: false }) };
  assert.throws(() => assertPublicationContext(pr, { event: 'COMMENT', comments: [] }, dependencies), /Commit checks/);
  assert.throws(() => assertPublicationContext(pr, { event: 'COMMENT', comments: [] }, { ...dependencies, fetchPrMeta: () => ({ state: 'open', headRefOid: 'head', isDraft: true }) }), /became a draft/);
  assert.throws(() => assertPublicationContext(pr, { event: 'APPROVE', comments: [] }, { ...dependencies, evaluateHeadChecks: () => ({ ready: true }), fetchUnresolvedReviewThreads: () => [{}] }), /Resolve existing review threads/);
});

test('should validate inline locations against the current diff', () => {
  assert.throws(() => assertPublicationContext({ headSha: 'head', rulesRevision: 'rules' }, {
    event: 'COMMENT', comments: [{ path: 'src/code.js', line: 9 }],
  }, {
    fetchPrMeta: () => ({ state: 'open', headRefOid: 'head' }), rulesRevision: 'rules',
    evaluateHeadChecks: () => ({ ready: true }), fetchPrFiles: () => [],
  }), /inline location/);
});

test('should journal before sending and preserve an unknown delivery outcome', () => {
  const pr = mergeReview(null, { headSha: 'head', owner: 'example', repo: 'repo', number: 1 }, [contractFinding], 'rules');
  const saved = [];
  assert.throws(() => deliverPublication(pr, { event: 'COMMENT', body: '', comments: [] }, [pr.comments[0].id], 'manual',
    () => saved.push(pr.publications[0].status), () => { throw new Error('Network timeout'); }), /outcome is unknown/);
  assert.deepEqual(saved, ['publishing', 'unknown']);
  assert.equal(pr.comments[0].status, 'unknown');
  assert.throws(() => publishQueuedReview(pr, [], 'APPROVE', '', () => {}), /previous publication/);
});

test('should keep drafts editable after a definitive GitHub rejection', () => {
  const pr = mergeReview(null, { headSha: 'head', owner: 'example', repo: 'repo', number: 1 }, [contractFinding], 'rules');
  assert.throws(() => deliverPublication(pr, { event: 'COMMENT', body: '', comments: [] }, [pr.comments[0].id], 'manual', () => {},
    () => { throw Object.assign(new Error('Forbidden'), { httpStatus: 403 }); }), /drafts were retained/);
  assert.equal(pr.comments[0].status, 'pending');
  assert.equal(pr.publications[0].status, 'rejected');
});

test('should recover a timed-out publication without resending', () => {
  const pr = { comments: [{ id: 'comment', status: 'unknown' }], publications: [{ id: 'request', status: 'unknown', commentIds: ['comment'] }] };
  const recovered = recoverPublications(pr, () => {}, { fetchOwnReviews: () => [{ body: '<!-- review-agent:request -->', html_url: 'https://github.example/review/1' }] });
  assert.equal(recovered, 1);
  assert.equal(pr.comments[0].status, 'published');
});

test('should run scheduled reviews without repeating unpublished work or publishing it on mode changes', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'review-agent-workflow-'));
  const fixture = { head: 'one', patch: '@@ -0,0 +1 @@\n+eval(input);', state: 'open', fileReads: 0, publications: [] };
  const localRequire = createRequire(path.join(__dirname, '..', 'src', 'index.js'));
  const configFile = path.join(os.tmpdir(), `review-agent-config-${process.pid}.json`);
  fs.writeFileSync(configFile, JSON.stringify({ ...require('../config/review-agent.config.json'), org: 'example' }));
  const sandbox = {
    __dirname, module: { exports: {} }, console: { log() {} }, Buffer,
    process: { pid: process.pid, env: { REVIEW_AGENT_STATE_DIR: directory, REVIEW_AGENT_CONFIG: configFile }, kill: process.kill },
    require(name) {
      if (name === './personal-review') return {
        personalProviderStatus: () => ({ configured: !!fixture.aiConnected, message: 'Test adapter is not connected' }),
        reviewPersonalInstructions(pr, files, instructions, options) {
          return reviewPersonalInstructions(pr, files, instructions, {
            provider: { configured: !!fixture.aiConnected, message: 'Test adapter is not connected' }, ...options,
            run(command, args, options) {
              const request = JSON.parse(options.input);
              fixture.aiRequest = request;
              return JSON.stringify({ version: 1, complete: true, limitations: [], findings: [{ file: 'src/code.js', line: 1, severity: 'low', message: 'Personal review concern', comment: 'Can we simplify this expression?', evidence: 'eval(other);' }] });
            },
          });
        },
      };
      if (name !== 'child_process') return localRequire(name);
      return { execFileSync(command, args, options) {
        assert.equal(command, 'gh');
        let result;
        const endpoint = args[1];
        const metadata = { number: 1, state: fixture.state, draft: fixture.draft === true, merged_at: fixture.mergedAt || null, title: 'Example PR', user: { login: 'author' }, html_url: 'https://github.example/example/repo/pull/1',
          head: { sha: fixture.head, ref: 'branch', repo: { html_url: 'https://github.example/example/repo' } }, base: { repo: { full_name: 'example/repo', name: 'repo' } } };
        if (args[0] === 'search') result = fixture.state === 'open' && fixture.requested !== false ? [{ number: 1, title: metadata.title, url: metadata.html_url, repository: { name: 'repo', nameWithOwner: 'example/repo' }, author: { login: 'author' } }] : [];
        else if (endpoint === 'user') result = { login: 'reviewer' };
        else if (endpoint === 'repos/example/repo/pulls/1') result = metadata;
        else if (endpoint.includes('/contents/')) result = { encoding: 'base64', size: 12, content: Buffer.from('eval(other);').toString('base64') };
        else if (endpoint.includes('/files?')) { fixture.fileReads += 1; result = [{ filename: 'src/code.js', patch: fixture.patch, additions: 1, deletions: 0 }]; }
        else if (endpoint.endsWith('/status')) result = { statuses: [{ context: 'CI', state: fixture.checkState || 'success' }] };
        else if (endpoint.includes('/check-runs')) result = { check_runs: [] };
        else if (endpoint === 'graphql') {
          if (fixture.threadsUnavailable) throw new Error('Threads unavailable');
          result = { data: { repository: { pullRequest: { reviewThreads: { nodes: fixture.openThreads ? [{ isResolved: false, isOutdated: false,
            comments: { nodes: [{ path: 'src/code.js', line: 1, url: 'https://github.example/thread', body: 'Existing concern', author: { login: 'reviewer' } }] } }] : [], pageInfo: {} } } } } };
        }
        else if (endpoint.includes('/reviews?')) result = [];
        else if (endpoint.includes('/comments?')) result = [];
        else if (endpoint.endsWith('/reviews') && args.includes('POST')) { fixture.publications.push(JSON.parse(options.input)); result = { id: 1, html_url: 'https://github.example/review/1' }; }
        else throw new Error(`Unexpected mocked gh request: ${args.join(' ')}`);
        return JSON.stringify(result);
      } };
    },
  };
  try {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'review-agent.js'), 'utf8'), sandbox);
    const engine = sandbox.module.exports;
    engine.main();
    const queueFile = path.join(directory, 'reviews.json');
    let queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.equal(queue.prs['example/repo#1'].comments.length, 1);
    assert.equal(fixture.publications.length, 0);
    engine.main();
    assert.equal(fixture.fileReads, 1);
    const comment = queue.prs['example/repo#1'].comments[0];
    comment.body = 'Human wording'; comment.edited = true; comment.reviewed = true;
    fs.writeFileSync(queueFile, JSON.stringify(queue));
    fixture.head = 'two'; fixture.patch = '@@ -0,0 +9 @@\n+eval(input);';
    engine.main();
    queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.equal(queue.prs['example/repo#1'].comments[0].body, 'Human wording');
    assert.equal(queue.prs['example/repo#1'].comments[0].line, 9);
    assert.equal(queue.prs['example/repo#1'].comments[0].reviewed, false);
    const editedRules = structuredClone(defaultRules);
    editedRules.rules[0].comment = 'Updated rule wording';
    fs.writeFileSync(path.join(directory, 'review-rules.json'), JSON.stringify(editedRules));
    const reads = fixture.fileReads;
    engine.main();
    assert.equal(fixture.fileReads, reads + 1);
    fs.writeFileSync(path.join(directory, 'runtime.json'), JSON.stringify({ mode: 'automatic', publishReviews: true }));
    engine.main();
    assert.equal(fixture.publications.length, 0);
    fixture.head = 'three'; fixture.patch = '@@ -0,0 +1 @@\n+eval(other);';
    engine.main();
    assert.equal(fixture.publications.length, 1);
    assert.equal(fixture.publications[0].commit_id, 'three');
    assert.match(fixture.publications[0].body, /Automated rule-based review/);
    fs.unlinkSync(path.join(directory, 'tracked-prs.json'));
    fixture.requested = false;
    fixture.head = 'four';
    engine.main();
    queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.equal(queue.prs['example/repo#1'].lastEvaluatedHeadSha, 'four');
    assert.equal(fixture.publications.length, 1);
    // Multilingual instructions are intentional test data: personal instructions may be written in any language.
    const personalRules = { ...editedRules, personalInstructions: 'Проверь сложность функций.' };
    fs.writeFileSync(path.join(directory, 'review-rules.json'), JSON.stringify(personalRules));
    engine.main();
    queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.equal(queue.prs['example/repo#1'].personalReview.status, 'unavailable');
    assert.equal(fixture.publications.length, 1);
    fixture.aiConnected = true;
    engine.main();
    queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.equal(queue.prs['example/repo#1'].personalReview.status, 'completed');
    assert.equal(fixture.aiRequest.personalInstructions, personalRules.personalInstructions);
    assert.equal(fixture.aiRequest.pullRequest.files[0].content, 'eval(other);');
    assert.equal(fixture.publications.length, 2);
    assert.match(fixture.publications[1].body, /Automated AI-assisted review/);
    queue.prs['example/repo#1'].personalReview.status = 'incomplete';
    fs.writeFileSync(queueFile, JSON.stringify(queue));
    const previousReads = fixture.fileReads;
    engine.main();
    assert.equal(fixture.fileReads, previousReads);
    assert.equal(fixture.publications.length, 2);
    const manualReport = engine.main({ manual: true, target: 'example/repo#1', force: true, includeAI: true });
    assert.equal(manualReport.reviewed.length, 1);
    assert.equal(manualReport.reviewed[0].findings, 2);
    assert.equal(manualReport.reviewed[0].published, false);
    assert.equal(fixture.publications.length, 2);
    queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    setReviewArchived(queue.prs['example/repo#1'], true);
    fs.writeFileSync(queueFile, JSON.stringify(queue));
    fixture.requested = true;
    fixture.head = 'five';
    const archivedReads = fixture.fileReads;
    engine.main();
    queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.ok(queue.prs['example/repo#1'].archivedAt);
    assert.equal(fixture.fileReads, archivedReads);
    assert.equal(fixture.publications.length, 2);
    engine.main({ manual: true, target: 'example/repo#1', force: true, includeAI: false });
    queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.equal(queue.prs['example/repo#1'].archivedAt, null);
    assert.equal(fixture.publications.length, 2);
    const privateOptions = { manual: true, target: 'example/repo#1', force: true, includeAI: false };
    fixture.head = 'failing-ci';
    fixture.checkState = 'failure';
    assert.equal(engine.main().reviewed.length, 0);
    assert.equal(engine.main(privateOptions).reviewed.length, 1);
    assert.equal(engine.main({ ...privateOptions, reviewOptions: { requirePassingChecks: true } }).skipped[0].reason, 'Checks are failing');
    fixture.checkState = 'pending';
    assert.equal(engine.main({ ...privateOptions, reviewOptions: { requirePassingChecks: true } }).skipped[0].reason, 'Checks are still pending');
    fixture.checkState = 'success';
    fixture.openThreads = true;
    assert.equal(engine.main(privateOptions).reviewed.length, 1);
    assert.equal(engine.main({ ...privateOptions, reviewOptions: { requireResolvedThreads: true } }).skipped[0].reason, 'Unresolved review threads remain');
    fixture.openThreads = false;
    fixture.threadsUnavailable = true;
    assert.equal(engine.main(privateOptions).reviewed.length, 1);
    queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.equal(queue.prs['example/repo#1'].externalContextIncomplete, true);
    assert.equal(engine.main({ ...privateOptions, reviewOptions: { requireResolvedThreads: true } }).reviewed.length, 0);
    fixture.threadsUnavailable = false;
    fixture.draft = true;
    assert.equal(engine.main(privateOptions).reviewed.length, 1);
    queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.equal(queue.prs['example/repo#1'].isDraft, true);
    assert.equal(engine.main({ ...privateOptions, reviewOptions: { skipDrafts: true } }).reviewed.length, 0);
    fixture.draft = false;
    assert.equal(fixture.publications.length, 2);
    fixture.state = 'closed';
    fixture.mergedAt = '2026-11-11T09:00:00Z';
    engine.main();
    queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    assert.equal(queue.prs['example/repo#1'].state, 'closed');
    assert.equal(queue.prs['example/repo#1'].mergedAt, fixture.mergedAt);
    assert.ok(queue.prs['example/repo#1'].comments.length);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); fs.rmSync(configFile, { force: true }); }
});

function scheduledHarness(fixture) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'review-agent-scheduled-'));
  const configFile = path.join(directory, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ ...require('../config/review-agent.config.json'), org: 'example' }));
  const localRequire = createRequire(path.join(__dirname, '..', 'src', 'index.js'));
  const sandbox = {
    __dirname, module: { exports: {} }, console: { log() {} }, Buffer,
    process: { pid: process.pid, env: { REVIEW_AGENT_STATE_DIR: directory, REVIEW_AGENT_CONFIG: configFile }, kill: process.kill },
    require(name) {
      if (name !== 'child_process') return localRequire(name);
      return { execFileSync(command, args, options) {
        const endpoint = args[1];
        const metadata = { number: 1, state: 'open', draft: fixture.draft === true, merged_at: null, title: 'Example PR', user: { login: 'author' }, html_url: 'https://github.example/example/repo/pull/1',
          head: { sha: fixture.head, ref: 'branch', repo: { html_url: 'https://github.example/example/repo' } }, base: { repo: { full_name: 'example/repo', name: 'repo' } } };
        let result;
        if (args[0] === 'search') result = [{ number: 1, title: metadata.title, url: metadata.html_url, isDraft: fixture.draft === true, repository: { name: 'repo', nameWithOwner: 'example/repo' }, author: { login: 'author' } }];
        else if (endpoint === 'user') result = { login: 'reviewer' };
        else if (endpoint === 'repos/example/repo/pulls/1') result = metadata;
        else if (endpoint.includes('/files?')) result = [{ filename: 'src/code.js', patch: fixture.patch, additions: 1, deletions: 0 }];
        else if (endpoint.endsWith('/status')) result = { statuses: [{ context: 'CI', state: fixture.checkState || 'success' }] };
        else if (endpoint.includes('/check-runs')) result = { check_runs: [] };
        else if (endpoint === 'graphql') result = { data: { repository: { pullRequest: { reviewThreads: { nodes: fixture.openThreads ? [{ isResolved: false, isOutdated: false,
          comments: { nodes: [{ path: 'src/code.js', line: 1, url: 'https://github.example/thread', body: 'Existing concern', author: { login: 'other' } }] } }] : [], pageInfo: {} } } } } };
        else if (endpoint.includes('/reviews?') || endpoint.includes('/comments?')) result = [];
        else if (endpoint.endsWith('/reviews') && args.includes('POST')) { fixture.publications.push(JSON.parse(options.input)); result = { id: 1, html_url: 'https://github.example/review/1' }; }
        else throw new Error(`Unexpected mocked gh request: ${args.join(' ')}`);
        return JSON.stringify(result);
      } };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'review-agent.js'), 'utf8'), sandbox);
  const setOptions = scheduledOptions => fs.writeFileSync(path.join(directory, 'runtime.json'), JSON.stringify({ mode: 'automatic', publishReviews: true, scheduledOptions }));
  const queue = () => JSON.parse(fs.readFileSync(path.join(directory, 'reviews.json'), 'utf8')).prs['example/repo#1'];
  return { engine: sandbox.module.exports, directory, setOptions, queue };
}

test('should resolve scheduled reviewer options from saved choices and config defaults', () => {
  assert.deepEqual(scheduledOptions({ includeDrafts: false, requireAllChecksPassing: true }),
    { skipDrafts: true, requirePassingChecks: true, requireResolvedThreads: false, autoApprove: true });
  assert.deepEqual(scheduledOptions({ includeDrafts: false, scheduledOptions: { skipDrafts: false, autoApprove: false, requireResolvedThreads: 'yes' } }),
    { skipDrafts: false, requirePassingChecks: true, requireResolvedThreads: false, autoApprove: false });
});

test('should suggest approval instead of approving when automatic approval is off', () => {
  const fixture = { head: 'one', patch: '@@ -0,0 +1 @@\n+const value = 1;', publications: [] };
  const harness = scheduledHarness(fixture);
  try {
    harness.setOptions({ autoApprove: false });
    harness.engine.main();
    assert.equal(fixture.publications.length, 0);
    assert.equal(harness.queue().approvalSuggestion.headSha, 'one');
    assert.equal(harness.queue().checksStatus, 'passing');
    assert.equal(harness.queue().humanReviewedAt, null);
    fixture.head = 'two'; fixture.patch = '@@ -0,0 +1 @@\n+eval(input);';
    harness.engine.main();
    assert.equal(fixture.publications.length, 1);
    assert.notEqual(fixture.publications[0].event, 'APPROVE');
    assert.equal(harness.queue().approvalSuggestion, null);
    harness.setOptions({ autoApprove: true });
    fixture.head = 'three'; fixture.patch = '@@ -0,0 +1 @@\n+const other = 2;';
    harness.engine.main();
    assert.equal(fixture.publications.at(-1).event, 'APPROVE');
    assert.equal(fixture.publications.at(-1).commit_id, 'three');
  } finally { fs.rmSync(harness.directory, { recursive: true, force: true }); }
});

test('should analyze drafts and failing CI when allowed without publishing to them', () => {
  const fixture = { head: 'one', patch: '@@ -0,0 +1 @@\n+eval(input);', publications: [], draft: true };
  const harness = scheduledHarness(fixture);
  try {
    harness.setOptions({});
    assert.equal(harness.engine.main().reviewed.length, 0);
    harness.setOptions({ skipDrafts: false });
    const report = harness.engine.main();
    assert.equal(report.reviewed.length, 1);
    assert.equal(harness.queue().isDraft, true);
    assert.equal(harness.queue().comments.filter(comment => comment.status === 'pending').length, 1);
    assert.equal(fixture.publications.length, 0);
    fixture.draft = false; fixture.head = 'two'; fixture.checkState = 'failure';
    harness.setOptions({ requirePassingChecks: false });
    harness.engine.main();
    assert.equal(harness.queue().checksStatus, 'failing');
    assert.equal(harness.queue().lastEvaluatedHeadSha, 'two');
    assert.equal(fixture.publications.length, 0);
    harness.setOptions({ requirePassingChecks: true });
    fixture.head = 'three';
    assert.equal(harness.engine.main().skipped[0].reason, 'Checks are failing');
  } finally { fs.rmSync(harness.directory, { recursive: true, force: true }); }
});

test('should skip scheduled PRs with unresolved threads only when that option is on', () => {
  const fixture = { head: 'one', patch: '@@ -0,0 +1 @@\n+const value = 1;', publications: [], openThreads: true };
  const harness = scheduledHarness(fixture);
  try {
    harness.setOptions({ requireResolvedThreads: true });
    assert.equal(harness.engine.main().skipped[0].reason, 'Unresolved review threads remain');
    assert.equal(fixture.publications.length, 0);
    harness.setOptions({ requireResolvedThreads: false, autoApprove: false });
    harness.engine.main();
    assert.equal(harness.queue().openThreads, 1);
    assert.equal(harness.queue().approvalSuggestion, null);
    assert.equal(fixture.publications.length, 0);
  } finally { fs.rmSync(harness.directory, { recursive: true, force: true }); }
});

test('should enforce mode confirmation and same-origin requests in the panel API', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'review-agent-panel-api-'));
  const localRequire = createRequire(path.join(__dirname, '..', 'src', 'index.js'));
  const calls = [];
  const saved = [];
  let lockAvailable = true;
  let backgroundRunning = false;
  let runtime = { mode: 'manual', publishReviews: false };
  const queue = { version: 1, prs: { 'example/repo#42': mergeReview(null, { headSha: 'head', state: 'open' }, [contractFinding], 'rules') } };
  const engine = require('../src/review-agent');
  const sandbox = {
    __dirname, module: { exports: {} }, process: { env: {} }, console, Buffer,
    require(name) {
      if (name === 'child_process') return { execFileSync(script, args) { calls.push(args[0]); return 'Launchd: not loaded\nProcess: not running'; } };
      if (name === './review-jobs') return { ...localRequire(name), listJobs: () => backgroundRunning ? [{ status: 'running' }] : [] };
      if (name === './review-agent') return { ...engine, STATE_DIR: directory,
        acquireRunLock: () => ({ acquired: lockAvailable }), releaseRunLock() {},
        readJson: file => file.endsWith('reviews.json') ? queue : runtime,
        writeJson(file, value) { saved.push(value); if (!file.endsWith('reviews.json')) runtime = value; },
      };
      return localRequire(name);
    },
  };
  try {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'control-panel-server.js'), 'utf8'), sandbox);
    const request = async (input, origin = 'http://127.0.0.1:4766', route = '/api/start') => {
      const incoming = new PassThrough();
      incoming.url = route; incoming.method = 'POST';
      incoming.headers = { host: '127.0.0.1:4766', origin, 'content-type': 'application/json', 'x-review-agent': 'local' };
      const response = { writeHead(code) { this.code = code; }, end(body) { this.body = JSON.parse(body); } };
      const pending = sandbox.module.exports.handleRequest(incoming, response);
      incoming.end(JSON.stringify(input));
      await pending;
      return response;
    };
    assert.equal((await request({ mode: 'automatic' })).code, 400);
    assert.equal(saved.length, 0);
    assert.equal((await request({ mode: 'manual' }, 'http://untrusted.example')).code, 403);
    assert.equal(saved.length, 0);
    assert.equal((await request({ mode: 'automatic', confirmAutomatic: true })).code, 200);
    assert.equal(runtime.publishReviews, true);
    assert.ok(calls.includes('restart'));
    assert.deepEqual({ ...runtime.scheduledOptions }, { skipDrafts: true, requirePassingChecks: true, requireResolvedThreads: false, autoApprove: true });
    assert.equal((await request({ mode: 'automatic', confirmAutomatic: true, options: { autoApprove: 'no' } })).code, 400);
    assert.equal((await request({ mode: 'automatic', confirmAutomatic: true, options: { publishEverything: true } })).code, 400);
    assert.equal((await request({ mode: 'automatic', confirmAutomatic: true, options: { autoApprove: false, skipDrafts: false } })).code, 200);
    assert.equal(runtime.scheduledOptions.autoApprove, false);
    assert.equal(runtime.scheduledOptions.skipDrafts, false);
    assert.equal(runtime.scheduledOptions.requirePassingChecks, true);
    assert.equal((await request({ mode: 'manual' })).code, 200);
    assert.equal(runtime.publishReviews, false);
    assert.equal(runtime.scheduledOptions.autoApprove, false);
    const archive = { key: 'example/repo#42', headSha: 'head', archived: true, confirm: true };
    assert.equal((await request({ key: '__proto__', archived: true, confirm: true }, undefined, '/api/prs/archive')).code, 400);
    assert.equal((await request({ ...archive, confirm: false }, undefined, '/api/prs/archive')).code, 400);
    assert.equal((await request({ ...archive, headSha: 'stale' }, undefined, '/api/prs/archive')).code, 400);
    backgroundRunning = true;
    assert.equal((await request(archive, undefined, '/api/prs/archive')).code, 400);
    backgroundRunning = false;
    assert.equal((await request(archive, undefined, '/api/prs/archive')).code, 200);
    assert.ok(queue.prs[archive.key].archivedAt);
    assert.equal(queue.prs[archive.key].comments.length, 1);
    assert.equal((await request({ ...archive, archived: false }, undefined, '/api/prs/archive')).code, 200);
    assert.equal(queue.prs[archive.key].archivedAt, null);
    lockAvailable = false;
    assert.equal((await request({ mode: 'automatic', confirmAutomatic: true })).code, 409);
    assert.equal((await request({}, 'http://127.0.0.1:4766', '/api/stop')).code, 200);
    assert.ok(calls.includes('stop'));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});