# User Guide

How to use the Review Agent workspace: running reviews, working with drafts, publishing, rules and the scheduled reviewer. For installation, see [SETUP.md](SETUP.md).

## Workspace Layout

- **Left sidebar:** service status and refresh, **New review**, progress of the running job, and the saved PR history. PRs are grouped by when they were last checked (**Today**, **Yesterday**, **Previous 7 days**, **Earlier**) and can be filtered or searched. **Settings**, **Connections** and **Sandbox** are at the bottom.
- **New review:** the PR reference, AI choice, skip conditions, optional ticket requirements and **Recent checks**.
- **Selected PR:** a header with links and **Review again**, then a **Review result** card that always states the outcome, including when there are no comments. The card text is not a merge recommendation. Below it are sections for **Comments**, **Requirements**, **Context** (Jira, Wiki and PR discussion), **AI analysis** (coverage, verification notes, validation and limitations) and **History**. Sections without data are not shown. The review note and send/approve actions stay below the sections.
- **Used in this review:** a side panel listing the rules version, AI status, requirements, Jira issues, Confluence pages and PR discussion. Each source opens its details in the matching section.

## Starting and Stopping the Panel

The panel runs in the background; no terminal window stays open.

| Action | Any OS | Windows | macOS |
| --- | --- | --- | --- |
| Start | `npm run panel` | `scripts\windows\panel.cmd start` | `scripts/macos/panel.command start` |
| Start and open browser | `npm run panel:open` | `scripts\windows\panel.cmd open` | double-click `scripts/macos/panel.command` |
| Stop | `npm run panel:stop` | `scripts\windows\panel.cmd stop` | `scripts/macos/panel.command stop` |
| Status / logs | `npm run panel:status`, `npm run panel:logs` | `panel.cmd status` | `panel.command status` |

`npm run panel:foreground` runs the server attached to the terminal. The controller (`bin/panel.js`) stores the PID in `.state/control-panel.pid` and logs to `.state/control-panel.out.log`.

Open http://127.0.0.1:4766. Starting this server does not start the reviewer. An empty feed is expected on a fresh clone because local state is not committed.

Under **Settings > Scheduled reviewer**, **Start manual** and **Start automatic** start the hourly reviewer service after confirmation. **Stop reviewer** is in the same section, followed by **Service diagnostics**. The sidebar shows service status and workspace refresh only. Starting the panel never starts the reviewer. Stop the panel with `npm run panel:stop`.

The panel uses port `4766` and the launchd service label `com.review-agent.scheduler`. The port and review cycle are read from `config/panel.config.json` (`port`, `cycleMs`); `REVIEW_AGENT_PANEL_PORT`, `REVIEW_AGENT_CYCLE_MS` and `REVIEW_AGENT_PANEL_CONFIG` (alternate config path) override them, and the controller uses the same settings. The host is fixed to loopback and is intentionally not configurable.

## One-Off Review

Select **New review**, enter a GitHub PR URL or `owner/repository#number` and choose whether to include AI. **Review privately** starts a background task without enabling the hourly service. It always disables publication, including when Automatic was selected previously. Closed PRs remain outside this analysis workflow.

Under **Skip this review when**, all three options start unchecked: **CI checks are not passing**, **Review threads are unresolved**, and **PR is a draft**. With the options off, private analysis can proceed before CI is green, with unresolved discussions, or on a draft PR. Checking a condition makes that gate mandatory for this run, including a failure to verify the required state. These choices do not modify scheduled-review configuration, structured rules, or the AI consent setting. An explicit private run still rechecks the supplied PR even if the same SHA was analyzed before.

Launch options never bypass GitHub publication safeguards: sending rechecks the PR state, current commit and CI, and approval still requires resolved threads. Draft PR analysis produces local editable drafts only; mark the PR ready and recheck before publishing. If thread state cannot be fetched while the optional thread gate is off, code analysis is retained with a visible context limitation, not treated as verified approval evidence.

Only one background operation runs at a time. While it is running, review, sandbox, Jira-read, AI-check and scheduled-start buttons remain disabled, with the active task shown in the progress area. The workspace can still be viewed. Refreshing or reopening the page reconnects to an existing running job; temporary polling failures keep new launches blocked until status is verified. The server independently rejects a second worker.

AI runs require explicit confirmation before sending PR source, personal instructions, and any supplied ticket context to the configured model. Clearing **Include AI** really disables model use for that run, even when personal instructions exist. In that case the incomplete personal check remains visible and cannot authorize approval.

Existing manual drafts are preserved and reconciled as in scheduled reviews. No automatic approve, change request, or comment is sent by a one-off job. The model never gets GitHub publishing credentials or tools from the application.

Use **Review again** beside an open saved PR to start a fresh private analysis without retyping the reference. **Recent checks** lists the five latest stored review jobs, including skipped or failed attempts that never produced a saved PR; **Retry** starts the selected target again. Both actions use the current **New review** form's AI choice and unchecked/checked launch gates (summarized beside **Review again**), not the conditions of the old attempt. AI still requires confirmation and retries are disabled while a job is running. Unsaved comment drafts are saved before repeating. When switching to another PR, unrelated optional Jira input is cleared only after confirmation; the selected PR's own saved or automatically discovered context remains available.

## Rule Sandbox

The **Sandbox** tab accepts a repository-relative file path and either code or a unified diff with `@@` headers. Code mode treats every supplied line as added. Diff mode does not imply full-file context. It applies the saved rules without executing the sample or changing any PR. AI is off by default and requires the same explicit confirmation when selected.

Results show the proposed comment and **Why this finding?** evidence, matching rule/pattern, and limitations. Local background-job history is retained under ignored `.state/`; sandbox requests are not published or committed. Do not paste credentials or secrets into sample code.

## Jira Evidence

The optional ticket block accepts a Jira key/URL. **Read Jira** requests all issue fields, up to 20 comments, the parent and up to five related issues, with `update_history: false`. Only read-only MCP tool names are called, and the server is launched with read-only mode enabled.

The application can reuse an existing local Atlassian server from the parent workspace's `.vscode/mcp.json`. `REVIEW_AGENT_MCP_CONFIG` selects another local config; only the selected Atlassian entry is used and its credentials are never displayed. `${env:NAME}` references use the panel environment; unresolved interactive `${input:...}` references are not guessed. Alternatively configure `REVIEW_AGENT_JIRA_MCP_COMMAND` and the server's approved environment before starting the panel.

An exact Acceptance Criteria field is discovered through the MCP field tool when available. `REVIEW_AGENT_JIRA_AC_FIELD` can specify its field ID. Without dedicated criteria, the description remains task context; no criteria are invented. Exact criteria may optionally be entered manually, one per line. Manual criteria are clearly marked unverified against Jira. Editing imported text changes its provenance to manual. Unedited Jira imports are referenced by their completed local job, not trusted as a client-supplied claim.

With AI enabled, every criterion gets one of **supported**, **not-demonstrated**, or **needs-clarification**, a reason, and source evidence where available. Supported criteria require actual source quotes and valid numeric line locations. Scope expansion is a hypothesis requiring evidence, not an automatic product decision. The UI distinguishes this static assessment from acceptance-test results. Automatic approval is withheld when criterion or scope evidence needs human review.

Ticket snapshots show their source and retrieval time. They are not a live synchronization subscription; re-read Jira after requirement changes.

### Automatic Jira and Wiki Context

PR metadata and discussions identify up to three Jira keys. Explicit criteria retain their provenance. Automatically discovered Jira context is refreshed for a new analysis, not silently reused from a stale snapshot. Missing dedicated criteria do not discard descriptions or prevent context-only analysis.

Confluence uses local Atlassian MCP configuration with only `confluence_get_page` and `confluence_search` enabled. Up to four referenced pages are read; without links, up to two exact ticket keys are searched with two results per key. Matches are supplementary context, not additional acceptance criteria. The collector has an 80-second budget; failed reads remain unverified and block approval/automatic publication.

Shared input uses bounded excerpts of descriptions, recent comments, related issues and up to 3000 characters per Wiki page. The panel exposes sources, versions and truncation. This is not full-history retrieval or unrestricted browsing of repositories/library documentation.

## Review Runs and Publishing

Set `org` in `config/review-agent.config.json` to your GitHub organization or user before running scheduled reviews; private one-off reviews do not need it. The file defaults to `mode: manual`, `publishReviews: false`, and `requireAllChecksPassing: true`. The panel stores an explicitly selected runtime mode in ignored `.state/runtime.json`, without changing the committed defaults.

Check your GitHub identity and configure `org`, `allowRepos`, and `ignoreRepos` before running a scan. An empty `allowRepos` includes every matching repository in the configured organization.

```sh
gh api user --jq .login
npm run review:dry
```

This command reads GitHub and writes local tracked state, draft reviews, logs, and reports under `.state/`, but never publishes reviews, even if automatic mode was previously selected. It is not a fully isolated simulation.

`scripts/macos/run-live-once.sh` uses the active configuration. Automatic publication requires both `mode: automatic` and `publishReviews: true`. It allows `APPROVE`, `COMMENT`, and `REQUEST_CHANGES` as the authenticated user; automatic review bodies explicitly identify the result as automated. Starting automatic mode requires a separate confirmation. Switching modes does not publish existing manual drafts on an unchanged SHA.

### Scheduled Reviewer Conditions

**Start manual** and **Start automatic** open a dialog showing the conditions the scheduled reviewer will use. **Settings > Scheduled reviewer > Active conditions** shows the saved choices. They are stored in `.state/runtime.json` as `scheduledOptions`; when none are saved, `includeDrafts` and `requireAllChecksPassing` from the config apply.

| Option | Default | When off |
| --- | --- | --- |
| Skip draft PRs | On | Draft PRs are analyzed, but their results stay as local drafts. Nothing is published to a draft PR. |
| Skip PRs whose CI checks are not passing | On | PRs with failing or pending checks are analyzed. Nothing is published until checks pass. |
| Skip PRs with unresolved review threads | Off | PRs with open threads are analyzed, and approval stays blocked while threads are open. |
| Approve clean PRs automatically (automatic mode only) | On | No approval is published. Comments and change requests are still published automatically. A clean PR shows **Approval suggested** in the list, and you approve it yourself. |

These options decide which PRs are analyzed and whether a clean result is approved. They never relax the checks made before publishing: current commit, rules version, non-draft state and passing CI. Approval also requires resolved threads, complete AI results and verified context.

**Approval suggested** is shown in both modes when the latest analysis of the current commit found nothing to comment on, CI passed, no threads were open, there are no open drafts, and the AI and requirements checks were complete. The result card also states it is not proof that the PR is correct or safe to merge. **Auto-approved** marks an automated approval published by the scheduled reviewer; it is never shown as a human approval.

### Inspecting the Service

On macOS, the service can be inspected or stopped with:

```sh
scripts/macos/agent-service.sh status
scripts/macos/agent-service.sh stop
```

The panel and reviewer are separate processes. Stopping one does not stop the other.

## Manual Review

Each saved PR has a consolidated workspace with its last evaluated SHA, timestamps, branch and file links, drafts, and comment history. Closed and merged PRs remain visible until you remove them from your workspace; their saved reviews are read-only.

### Saved PR List

The list filter provides **Saved PRs**, **Open**, **Closed / merged**, and **Archived**. The default saved list includes open and completed reviews. GitHub state reflects the last scan or explicit private check; changing the filter does not query GitHub or run AI.

Use the **X** on a PR in the sidebar list to remove it from the workspace after confirmation. Removal is a reversible local archive, not deletion of the GitHub PR or published comments. Drafts, human edits, checked-commit state and publication history are preserved. Unsaved draft edits are saved before archiving; if saving fails, the PR is not archived. An unresolved publication outcome remains unresolved in the archive.

Archived PRs are excluded from scheduled review candidates, including PRs still requested in the GitHub reviewer inbox. They cannot publish from a stale browser tab. Use the restore icon under **Archived** to bring a PR back, or explicitly review an open archived PR privately to restore it after a successful new analysis. Closed/merged PRs remain read-only after restoration. Archive/restore actions require the shared local lock and cannot run while a background job is active. Neither action starts the service or sends a review.

### Draft Actions

- Edit a draft, choose inline or general placement and blocking or suggestion classification, and mark it **Checked by me**.
- **Save draft locally** stores the draft on this computer; its status changes from **Unsaved changes** to **Saved locally**. It sends nothing to GitHub. **Send comment to GitHub** is the separate per-comment action.
- **Send comments to GitHub** is the primary action while drafts remain and sends all pending, human-checked drafts for that PR after confirmation. Deleted drafts are excluded and remain visible in history.
- **Send note to GitHub** appears when a general review note has text and sends that note without approving. When no drafts remain, it becomes primary; otherwise **Approve PR** is primary until the PR is already approved.
- With pending drafts, **Approval options** contains the separate **Approve PR** and **Approve with comments** actions. The latter submits optional inline and general comments together in one GitHub approval review. Neither is the default action for a list of draft concerns.
- Approval is blocked by pending blocking drafts, unresolved GitHub review threads, or unavailable patches. No inferred rule result marks a PR as human-reviewed.

The **Comments** section opens by default. AI coverage, verification notes and full limitations are under **AI analysis**; ticket and Wiki sources are under **Context**; requirement evidence is under **Requirements**. Blocking warnings and uncertain delivery are always shown in the **Review result** card. **Service diagnostics** (Activity, Service logs and Last status) is collapsed under **Settings**. These views do not change review status or publication safeguards.

Publication always rechecks the open/non-draft PR state, head SHA, rule revision, reported commit checks, and inline diff locations. An outdated UI cannot publish to a new commit. All manual actions use the authenticated `gh` account and identify the review as human-confirmed.

Requests are journaled before sending. A network error leaves the outcome **unknown**, blocking further publication. **Verify delivery** looks for the request marker in your GitHub reviews without resending. If no matching review is found, the state remains unconfirmed rather than automatically risking a duplicate.

### Existing Review Concerns

Fetched PR comments and reviews are checked using finding markers, located matching text and conservative same-line evidence. A related note is shown with its author and link. Manual publication requires a separate confirmation that a draft raises a materially new concern; automatic publication excludes such drafts. Discussion is refreshed before sending, and failed reads block publication. These checks are not complete semantic conversation understanding.

## Rechecks and Rules

The scanner records `lastEvaluatedHeadSha` separately from published review state. An unchanged SHA and rule revision are not analyzed again, even when drafts are unpublished. New commits or saved rules trigger a fresh full-PR diff analysis, including removals. Unchanged findings keep human edits and deleted/published state; moved pending inline comments get new locations and require human verification again. Disappeared findings are archived, never silently erased.

An incomplete new AI pass cannot resolve an old concern. Previous AI drafts remain in history as **needs-recheck**, preserving human edits; only a completed analysis can archive disappeared concerns. Different AI concerns on identical source evidence retain separate identities.

Default rules live in [`config/review-rules.json`](../config/review-rules.json). Settings provides a list and editor for enabling, adding, changing, removing, and saving rules. Local custom rules are stored in `.state/review-rules.json`; their content hash identifies the rule revision. Saving uses optimistic version checking and is blocked while a scan is running. Regular expressions are length-limited and checked for unsafe repetition, although this is not a formal runtime-complexity guarantee.

Supported conditions: added-line match, removed-line match, removed captured symbol, removed pattern without a replacement, and configurable diff-size thresholds. File and line exclusions are editable. Rule text templates support `{{symbol}}` for removed-symbol rules.

Every rule field has a question-mark help button describing its format, effect, and an example where applicable. Open it by click, touch, or keyboard; Escape closes it. Field labels remain separate from help text for accessible names.

The collapsed **Rule examples** section includes debug-logging and focused-test checks, matching lines, and ways to extend each expression. **Use this example** adds a disabled, unsaved copy with a unique ID. Review and enable it deliberately before saving; using an example never starts a scan or publishes a review.

## Personal Review Instructions

Settings also has one large **Personal review instructions** field. Write preferences in any language, for example checking function length, simplifying complex functions, or focusing on error handling. These instructions add to the existing structured rules; they do not replace them. They are saved in the ignored local rule settings, not Git or another user's profile.

Saving only stores text and changes the review revision. It does not start AI, send source code, or publish a review. When an approved AI adapter is connected, both the original instructions and relevant PR source are sent to its model during a scan. Local storage does not imply on-device model execution.

Without a connected adapter, the UI says that personal instructions are not being applied. Unavailable results block approval and automatic publication; they can be retried when a provider becomes configured. Failed, oversized or incomplete AI passes are not automatically repeated on an unchanged SHA and rule revision; explicitly review privately or change the context. Such failures are not clean reviews.

Exact numerical limits, such as cyclomatic complexity above 15, need verified static-analysis measurements. A model must report missing evidence rather than invent a metric; use an appropriate language analyzer for hard numeric enforcement.

The AI adapter, its isolation and the request protocol are described in [AI-ADAPTER.md](AI-ADAPTER.md).

## Connection Visibility

The **Connections** tab separates local terminal tooling from integrations available only to a VS Code chat session. Opening it or selecting **Check connections** runs read-only checks in the panel process environment: `git --version`, `gh --version`, and `gh api user`. Results include a timestamp and Node runtime information; ordinary checks are cached for one minute, and the explicit check button refreshes them.

- **Git** is a local repository tool; **GitHub CLI** is the authenticated PR/API client. A successful identity check does not prove access to every repository or permission to publish a review.
- **AI reviewer** distinguishes an installed/configured adapter from a past validated model response. Ordinary connection checks never start a model call; **Check AI with sample** is a separate explicit job.
- **Jira MCP** distinguishes available configuration from a successful issue read and its timestamp. Permissions for each ticket are still checked when it is requested.
- **Confluence MCP** distinguishes available local Atlassian configuration from a successful page read. **Figma MCP** remains unconnected to the application; VS Code tools are not automatically inherited by the reviewer.

Checks distinguish missing tools, failed checks, installed-but-unverified authentication, configured-but-unverified AI, and integrations not connected to the app. No install, login, MCP configuration change, review scan, or code transmission is triggered by checking status.
