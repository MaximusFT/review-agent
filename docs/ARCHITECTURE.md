# Architecture and Runtime Contracts

A local, experimental PR review application. It is not a hosted service and makes no production-readiness claim. Product principle: **AI drafts. Engineers decide.** Useful evidence and context matter more than the number of comments.

Read [AGENTS.md](../AGENTS.md) before implementing changes and the [README](../README.md) for setup, workflows and the AI adapter protocol.

## Processes

Keep these distinct. Stopping one does not stop the others.

| Piece | Description |
| --- | --- |
| Panel server | Loopback-only HTTP server (`src/control-panel-server.js`) serving the UI and local API. Controlled by `bin/panel.js`. |
| Reviewer | The review engine (`src/review-agent.js`), run on demand or on a schedule (macOS launchd service). |
| Background jobs | One bounded worker (`src/review-worker.js`) for one-off reviews, sandbox runs and Jira reads. Never publishes. |
| Calculated result | What the engine computed for a given head SHA and rule revision. |
| Editable draft | Local, human-edited comments; saving is not publishing. |
| Human review | The actual review on GitHub. An automated result is never a human approval. |

## Layout

| Path | Responsibility |
| --- | --- |
| `src/control-panel-server.js` | Local HTTP API, workspace data, service controls |
| `ui/control-panel.*`, `ui/workspace-tools.js` | Review workspace, settings, drafts, one-off review, sandbox and job progress UI |
| `src/review-agent.js` | GitHub reads, scheduled review selection, analysis and publication |
| `src/review-rules.js`, `config/review-rules.json` | Default structured rules, validation, matching and rule revision |
| `src/review-context.js` | Source acquisition limits, chunking, npm dependency summaries, batches and coverage |
| `src/personal-review.js`, `src/copilot-adapter.js` | Optional AI request/response contract and isolated CLI adapter |
| `src/review-discussion.js` | Existing PR discussion and conservative duplicate detection |
| `src/review-enrichment.js`, `src/jira-context.js` | Read-only Jira/Wiki context, criteria and provenance |
| `src/review-queue.js` | Draft identity, reconciliation, archival and publication validation |
| `src/review-jobs.js` | Single-job launcher |
| `src/connections.js` | Actual connection visibility for this process |
| `src/review-features.js` | Sandbox checks and finding explanations |
| `bin/panel.js`, `scripts/` | Panel controller and OS launchers |
| `config/` | Defaults without credentials |
| `.state/` | Local runtime state; never committed |

Technology: CommonJS, Node.js 22+ built-ins, no framework.

## Runtime Contracts

### Scheduled and One-Off Analysis

- The scheduled reviewer finds requested reviews in the configured organization and rechecks tracked PRs after a new head SHA.
- Scheduled checks require the configured CI gate. Unchanged SHA plus unchanged rule revision does not trigger another automatic analysis merely because drafts remain unpublished.
- Scheduled conditions (`skipDrafts`, `requirePassingChecks`, `requireResolvedThreads`, `autoApprove`) are saved in `runtime.json` when the reviewer is started. They select which PRs are analyzed and whether a clean result is approved automatically. Draft PRs, failing CI or `autoApprove: false` keep results local; they never relax the checks made before publishing.
- `approvalSuggestion` is recorded only for the evaluated head SHA and rules version, when there are no open drafts, CI passed, no threads are open, and the AI and context checks are complete. It is a suggestion for the human, not an approval.
- A one-off review accepts a PR URL or reference, even without a reviewer request. It always disables publication.
- Launch gates for non-passing CI, unresolved threads and draft status start unchecked. Selecting one makes its verification mandatory for that run. They do not weaken publication gates or change scheduled configuration.
- Only one background operation runs at a time; UI and server both prevent concurrent launches.
- A saved PR can be reversibly archived and restored. Archiving is local, preserves drafts and history, and excludes the PR from scheduled candidates.

### Drafts and Publication

- Local save is not GitHub publication. **Checked by me** is an explicit human action, never inferred.
- Individual comments and all remaining checked comments can be sent separately. Deleted drafts are excluded.
- Approval is a separate action. Optional comments can accompany approval; blocking drafts cannot.
- Publication revalidates current PR state, non-draft status, SHA, rules, checks and valid inline locations. Approval also requires resolved threads.
- Existing discussions are refreshed before publication. A possibly repeated draft needs explicit human acknowledgement; automatic publication excludes it.
- A delivery request is journaled before sending. An unknown outcome blocks further sends and is never retried automatically; **Verify delivery** checks a marker without resending.
- Human edits and deleted/published history survive reconciliation and restart.
- An incomplete AI pass cannot resolve previous concerns.

### Rules and AI

- Structured diff checks work without a model. They are signals, not comprehensive semantic analysis.
- Personal instructions are free text in any language, stored locally, and additive. They are input to the optional AI layer, not executable rules.
- AI requires explicit consent for one-off jobs. Turning AI off bypasses model calls even when personal instructions exist.
- Local prompt storage does not imply local inference: the configured provider receives selected source and context.
- The Copilot adapter has no browsing, shell or publication tools. External context comes from bounded, read-only clients.
- Missing, invalid, incomplete or unverified AI results cannot permit approval or automatic publication.
- `verificationNotes` are informational. `limitations` are unmet checks. `unreviewedFiles` contains only validated, supplied paths.

### Context and Large PRs

- Scheduled and one-off modes share context preparation, validation and coverage accounting.
- Bounds: about 160 KB serialized request data and 20 units per request, up to 16 batches, a four-minute AI budget, and bounded output per request.
- Source reads are limited to 3 MB per file and 12 MB per review. Failed, unsupported or omitted context stays explicitly uncovered.
- Split diff hunks preserve original line offsets and inline locations.
- Large npm JSON lockfiles use base/head structural comparison; findings quote summary evidence and are general comments only. URL credentials and query details are stripped from summaries.
- Jira descriptions, criteria, parents, related issues and comments retain provenance. Missing criteria are never invented. Wiki matches are supplementary context.

## Known Gaps

- Two regression tests are intentionally skipped; they describe missing capabilities, not delivered protections: the legacy attention-item queue schema, and context-specific varied wording. When implementing one, remove its skip reason and make it pass.
- Unpublished drafts can be archived after a completed reanalysis stops reporting them. Retaining them as "not confirmed by recheck" until a human decides is proposed, not implemented.
- Duplicate detection is conservative text/marker/location matching, not semantic understanding.
- The scheduled reviewer service is macOS-only.
- Local drafts are not shared between users or computers.
- No measured accuracy or speed improvement is claimed. Passing tests does not establish accuracy on real PRs.

## Verification

```sh
npm test
npm run check
```

For frontend changes, also run `npm run test:ui` against a panel-only server and review the screenshots in `.state/qa/`. For shell scripts, run `zsh -n <script>` without executing service actions. Never start the reviewer or enable publication merely to validate a change.
