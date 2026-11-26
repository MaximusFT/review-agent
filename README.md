# GitHub Review Agent

A local, experimental pull request review assistant. It runs on your machine, drafts reviews for a human to check, and never publishes anything unless you enable it. This repository contains source code only: no hosted deployment, credentials or review history.

## Project Documentation

Start with the [documentation index](docs/README.md): [architecture and runtime contracts](docs/ARCHITECTURE.md), [integrations guide](docs/INTEGRATIONS.md) and [review guidance](docs/REVIEW-GUIDANCE.md). This README is the setup and runtime reference; [AGENTS.md](AGENTS.md) is the coding-agent entry point.

## Current Behavior

- Finds PRs in the configured organization where the authenticated GitHub account is requested as reviewer.
- Rechecks tracked PRs after their head SHA changes.
- Requires the configured head-check gate before analyzing a PR.
- Applies rule-based diff checks for potential security and compatibility concerns.
- Calculates an approval, comment, or change-request result. Manual mode is the default.
- Prevents a calculated approval when unresolved review threads exist.
- Displays activity and tracked commit state in a local control panel.
- Reviews an explicitly supplied PR privately, even when the account was not requested as reviewer.
- Tests saved rules against pasted code or a diff in a sandbox without executing the sample.
- Reads PR descriptions and existing general comments, inline comments and reviews before AI analysis; checks fetched notes again before publication.
- Finds Jira references in PR metadata/discussion and reads descriptions, criteria, parent/linked issues and comments through read-only MCP.
- Reads referenced Confluence pages or performs bounded exact-ticket Wiki searches using local Atlassian configuration.
- Explains findings using rule names, matching conditions, evidence, AI rationale and limitations.

Structured checks do not use an LLM. AI analysis uses the installed Copilot CLI or an explicitly configured approved adapter. This checkout has passed real model checks using synthetic code; that does not prove correctness on a real PR. External context is collected for scheduled scans and AI-enabled private reviews, without giving the model browsing or publication tools. A result with no findings is not proof that a PR is correct or ready to merge.

## Requirements

### Status

This is a work-in-progress local prototype, not a hosted app or an unattended-production recommendation. Each user supplies their own GitHub, Copilot and Atlassian configuration; no authentication or review history is bundled. A fresh workspace starts with an empty feed and publication disabled. Follow the first-time setup below before trying a real PR.

Start with a sandbox sample or a private PR review. AI requires explicit consent before source is sent to the approved provider. Do not start Automatic for an initial evaluation. Useful feedback includes finding usefulness/false positives, clarity of coverage and caveats, and usability of editing and duplicate acknowledgement. Passing local tests does not establish real-PR accuracy; human review is still required.

- Node.js 22 or newer and npm.
- GitHub CLI (`gh`), authenticated with the account that should perform reviews.
- The panel runs on macOS and Windows through `bin/panel.js` (Node only). The hourly reviewer service (launchd, `scripts/macos/agent-service.sh`) is macOS-only for now; a Windows equivalent is not implemented.
- Optional GitHub Copilot CLI with approved model access for AI reviews.

Install dependencies with `npm ci --ignore-scripts`. Runtime dependencies provide regex validation, local Lucide icons, and the official MCP client SDK. Playwright is used only for browser tests. Never place tokens or other secrets in this repository.

## First-Time Setup

### 1. Prepare Local Tools

Use your approved installation process. If Node.js and GitHub CLI are already available, do not replace your existing installation merely for this prototype. On macOS with an approved Homebrew setup, the following installs a compatible Node release and `gh`:

```sh
brew install node@24 gh
export PATH="$(brew --prefix node@24)/bin:$PATH"
node --version
npm --version
git --version
gh --version
```

Node must be version 22 or newer. GitHub CLI is separate from Git: Git handles cloning/commits, while `gh` reads PRs, checks and comments and submits explicitly confirmed reviews. The launchd service and convenience launchers require macOS/zsh; use the panel-only workflow for your first evaluation.

### 2. Authorize Your GitHub Account

Perform authentication yourself in your terminal and approved external browser, such as Microsoft Edge. Never put a token into chat, this README or a shared configuration file.

```sh
gh auth login --hostname github.com --git-protocol ssh --web
gh auth status --hostname github.com
gh api user --jq .login
```

Check that the reported login is the account that should perform reviews. If multiple accounts are configured, select the right one using `gh auth switch --hostname github.com --user YOUR_LOGIN`; do not unintentionally use a different publishing identity. Repository access and, where an organization enforces it, SSO authorization must also be granted to that account. An installed CLI or successful login does not establish access to every private repository.

Private repositories may require SSH. Use your existing approved SSH key, registered with your account and authorized for organization SSO where required. Never share the private key. Test the connection yourself with `ssh -T git@github.com`: GitHub's successful greeting can still return exit code 1 because it provides no shell.

Clone and check access, or extract a source ZIP into a separate folder:

```sh
git clone https://github.com/MaximusFT/review-agent.git
cd review-agent
gh repo view MaximusFT/review-agent
npm ci --ignore-scripts
```

For an existing clone, check `git status` before pulling; preserve your own changes. A ZIP does not grant access to private PRs that you want to review. If your environment uses a private npm registry that returns HTTP 401 for tarball downloads, authenticate to that registry yourself with the method your registry owner approves.

```sh
npm login --registry=https://YOUR-REGISTRY.example/ --auth-type=legacy
```

The npm registry and GitHub use separate authentication. Supply secrets only through the terminal's direct authentication flow; do not paste them into an agent conversation.

### 3. Configure the AI Reviewer

Install the approved GitHub Copilot CLI. On an approved macOS Homebrew setup, this prototype used the `copilot-cli` cask:

```sh
brew install --cask copilot-cli
```

If you obtain the CLI through another approved route, use that instead. Verify the actual executable:

```sh
command -v copilot
copilot --version
```

A VS Code launcher that only offers to install Copilot CLI is not the reviewer executable. A working Copilot chat subscription or VS Code session also does not prove that the standalone CLI is authorized. This prototype was checked with Copilot CLI 1.0.106; model availability and account policy still apply to each user.

From the project folder, authorize the application's separate CLI profile yourself:

```sh
COPILOT_HOME="$PWD/.state/copilot" copilot login
```

Complete the CLI's approved browser flow. Do not copy another user's `.state/copilot`, credentials or session files. Optional overrides such as `REVIEW_AGENT_COPILOT_PATH` (absolute executable path) and `REVIEW_AGENT_AI_MODEL` must be set in the terminal that starts the panel. The application does not configure VS Code's selected chat model.

After starting the panel, use **Connections > Check AI with sample** deliberately. It sends synthetic code only. Ordinary connection checks do not call a model. A **Ready** timestamp records a past validated response, not a guarantee that every future review will finish or be accurate. You can use structured sandbox checks without AI.

### 4. Configure Jira and Confluence MCP

Step-by-step instructions for every integration, Windows notes, troubleshooting and the roadmap of planned MCP servers are in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

The standalone application does not inherit MCP connections or browser authentication from VS Code. It needs a local **stdio Atlassian MCP server** and your own approved Jira/Confluence credentials. Reuse your approved setup when possible; do not edit another person's configuration or expose their credentials.

If no local server is installed, use your approved Python/`uv` package process. The version used for this prototype is `mcp-atlassian` 0.21.1; for an approved `uv` installation:

```sh
uv tool install mcp-atlassian==0.21.1
command -v mcp-atlassian
mcp-atlassian --version
```

`command -v` identifies the executable path to use in configuration. If `uv` or package access is unavailable, follow your organization's installation process; the prototype must not work around security restrictions. Installing the server alone does not authorize Jira or Confluence.

The application reads the parent workspace's `.vscode/mcp.json` by default. Alternatively, keep a private config outside the repository, for example `$HOME/.config/review-agent/mcp.json`, and set its absolute path before starting the panel:

```sh
export REVIEW_AGENT_MCP_CONFIG="$HOME/.config/review-agent/mcp.json"
```

Example configuration structure, with no secret values included:

```json
{
	"servers": {
		"mcp-atlassian": {
			"type": "stdio",
			"command": "/absolute/path/to/mcp-atlassian",
			"args": [],
			"env": {
				"READ_ONLY_MODE": "true",
				"JIRA_URL": "https://YOUR-SITE.atlassian.net",
				"JIRA_USERNAME": "${env:JIRA_USERNAME}",
				"JIRA_API_TOKEN": "${env:JIRA_API_TOKEN}",
				"CONFLUENCE_URL": "https://YOUR-SITE.atlassian.net/wiki",
				"CONFLUENCE_USERNAME": "${env:CONFLUENCE_USERNAME}",
				"CONFLUENCE_API_TOKEN": "${env:CONFLUENCE_API_TOKEN}"
			}
		}
	}
}
```

Replace only the executable path and use the authentication method approved for your account and MCP server. For API-token authentication, provision the named credential variables through your approved local secret manager/environment before starting the panel. No token is provided by this repository. Do not enter tokens into shell commands that retain history, screenshots, committed files or chat. If your approved setup uses another supported authentication method, reuse its server configuration rather than assuming API tokens are permitted.

`${env:NAME}` is expanded from the panel process environment. Interactive VS Code `${input:...}` variables cannot be resolved by this noninteractive client. The app does **not** automatically load `.env` files, reuse Edge cookies or inherit a VS Code OAuth session. Its clients enable only read-only Jira issue/field tools and Confluence page/search tools.

If your installation uses only environment-based server configuration, `REVIEW_AGENT_JIRA_MCP_COMMAND` can specify its absolute executable path instead of a JSON config. Jira and Confluence then use the environment of the launching process. Optional `REVIEW_AGENT_JIRA_AC_FIELD` selects a verified acceptance-criteria field ID; absence of that field does not justify inventing criteria.

### 5. Run a Safe First Check

```sh
npm run panel
```

Open http://127.0.0.1:4766 in your external browser. Start with **Connections** and check the reported GitHub identity. Jira/Confluence **Configured** means configuration exists; **Ready** requires an actual successful read and still does not prove access to all tickets/pages. Use **Read Jira** on a task you may access. Wiki reads occur for relevant references or exact-ticket searches during an AI-enabled private review. Figma remains unconnected to this standalone app.

Try the **Sandbox** with synthetic code and AI off first. Then, only with the required source-sharing permission, use **New review**, select **Include AI** deliberately and confirm the private review. Inspect drafts, coverage, verification notes and duplicate warnings. Do not click **Start automatic** for an initial evaluation; even **Start manual** starts the scheduled reviewer rather than just the panel.

The intended first-run state is `STOPPED`, `manual`, publication off, with no scheduled reviewer. Closing the panel does not stop a separately started service. If you change credentials or environment variables, restart only the panel when no job is running; do not use reviewer **Restart** to refresh panel settings. Scheduled launchd runs have a separate environment, so defer unattended setup until credentials, identity and safeguards are agreed.

### Setup Troubleshooting

| Symptom | What to Check |
| --- | --- |
| Private repository or PR is unavailable | Correct account, explicit repository access, organization SSO and SSH key authorization. A ZIP grants none of these. |
| Copilot is missing or only an installation launcher | Approved standalone CLI installation, its absolute path and the panel's `PATH`. |
| Copilot is configured but a sample fails | Dedicated `.state/copilot` login, subscription/model permission and network access. Never copy another person's profile. |
| Jira/Confluence is only configured | Absolute stdio executable, the selected config, approved credentials in the launching environment and permissions for the requested source. |
| Config requires `${input:...}` | Replace interactive variables with an approved noninteractive local credential source; never substitute secret values into shared files. |
| npm installs fail with HTTP 401 | Registry authentication, including the tarball registry path, if you use a private registry. |
| A review is incomplete | Inspect unmet requested checks, specifically unreviewed files and batch failures. Informational verification notes are not failed code coverage. Legacy saved results use their original semantics. |

## Workspace Layout

- **Left sidebar:** service status and refresh, **New review**, progress of the running job, and the saved PR history. PRs are grouped by when they were last checked (**Today**, **Yesterday**, **Previous 7 days**, **Earlier**) and can be filtered or searched. **Settings**, **Connections** and **Sandbox** are at the bottom.
- **New review:** the PR reference, AI choice, skip conditions, optional ticket requirements and **Recent checks**.
- **Selected PR:** a header with links and **Review again**, then a **Review result** card that always states the outcome, including when there are no comments. The card text is not a merge recommendation. Below it are sections for **Comments**, **Requirements**, **Context** (Jira, Wiki and PR discussion), **AI analysis** (coverage, verification notes, validation and limitations) and **History**. Sections without data are not shown. The review note and send/approve actions stay below the sections.
- **Used in this review:** a side panel listing the rules version, AI status, requirements, Jira issues, Confluence pages and PR discussion. Each source opens its details in the matching section.

## Start the Panel Only

The panel runs in the background; no terminal window stays open.

| Action | Any OS | Windows | macOS |
| --- | --- | --- | --- |
| Start | `npm run panel` | `scripts\windows\panel.cmd start` | `scripts/macos/panel.command start` |
| Start and open browser | `npm run panel:open` | `scripts\windows\panel.cmd open` | double-click `scripts/macos/panel.command` |
| Stop | `npm run panel:stop` | `scripts\windows\panel.cmd stop` | `scripts/macos/panel.command stop` |
| Status / logs | `npm run panel:status`, `npm run panel:logs` | `panel.cmd status` | `panel.command status` |

`npm run panel:foreground` runs the server attached to the terminal. The controller (`bin/panel.js`) stores the PID in `.state/control-panel.pid` and logs to `.state/control-panel.out.log`.

Open http://127.0.0.1:4766. Starting this server does not start the reviewer. An empty feed is expected on a fresh clone because local state is not committed.

Under **Settings > Scheduled reviewer**, **Start manual** and **Start automatic** start the hourly reviewer service immediately after confirmation. **Stop reviewer** is in the same section, followed by **Service diagnostics**. The sidebar shows service status and workspace refresh only. Do not start a service for a panel-only demonstration. Close the server terminal with Ctrl+C to stop the panel.

The panel uses port `4766` and the launchd service label `com.github.review-agent.team`. The port and review cycle are read from `config/panel.config.json` (`port`, `cycleMs`); `REVIEW_AGENT_PANEL_PORT`, `REVIEW_AGENT_CYCLE_MS` and `REVIEW_AGENT_PANEL_CONFIG` (alternate config path) override them, and the controller uses the same settings. The host is fixed to loopback and is intentionally not configurable.

## Private One-Off Review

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

Rules live in `config/review-rules.json`. Settings provides a list and editor for enabling, adding, changing, removing, and saving rules. Local custom rules are stored in `.state/review-rules.json`; their content hash identifies the rule revision. Saving uses optimistic version checking and is blocked while a scan is running. Regular expressions are length-limited and checked for unsafe repetition, although this is not a formal runtime-complexity guarantee.

Supported conditions: added-line match, removed-line match, removed captured symbol, removed pattern without a replacement, and configurable diff-size thresholds. File and line exclusions are editable. Rule text templates support `{{symbol}}` for removed-symbol rules.

Every rule field has a question-mark help button describing its format, effect, and an example where applicable. Open it by click, touch, or keyboard; Escape closes it. Field labels remain separate from help text for accessible names.

The collapsed **Rule examples** section includes debug-logging and focused-test checks, matching lines, and ways to extend each expression. **Use this example** adds a disabled, unsaved copy with a unique ID. Review and enable it deliberately before saving; using an example never starts a scan or publishes a review.

## Personal Review Instructions

Settings also has one large **Personal review instructions** field. Write preferences in any language, for example checking function length, simplifying complex functions, or focusing on error handling. These instructions add to the existing structured rules; they do not replace them. They are saved in the ignored local rule settings, not Git or another user's profile.

Saving only stores text and changes the review revision. It does not start AI, send source code, or publish a review. When an approved AI adapter is connected, both the original instructions and relevant PR source are sent to its model during a scan. Local storage does not imply on-device model execution.

Without a connected adapter, the UI says that personal instructions are not being applied. Unavailable results block approval and automatic publication; they can be retried when a provider becomes configured. Failed, oversized or incomplete AI passes are not automatically repeated on an unchanged SHA and rule revision; explicitly review privately or change the context. Such failures are not clean reviews.

Exact numerical limits, such as cyclomatic complexity above 15, need verified static-analysis measurements. A model must report missing evidence rather than invent a metric; use an appropriate language analyzer for hard numeric enforcement.

### Copilot CLI and Adapter Connection

Copilot CLI 1.0.106 was installed through Homebrew for the approved implementation. The built-in adapter detects the actual executable, not the VS Code installation shim. `REVIEW_AGENT_COPILOT_PATH` selects an explicit executable and `REVIEW_AGENT_AI_MODEL` selects an approved model; otherwise the CLI uses automatic model routing.

The CLI runs with an empty temporary working directory, a dedicated `.state/copilot` profile, custom instructions/memory sync/built-in MCP disabled, no available tools, and explicit deny rules for shell, reads, writes, URL and memory tools. Source is supplied only through stdin; structured JSONL output avoids terminal-wrapped JSON. This is application-level isolation, not an OS sandbox.

If the dedicated profile needs authorization, perform it yourself in your terminal, using `COPILOT_HOME="$PWD/.state/copilot" copilot login` from this repository. Do not send tokens through chat. The panel's **Check AI with sample** uses synthetic code only and records a last-success timestamp. A past successful response is not a guarantee of future model access.

`REVIEW_AGENT_AI_COMMAND` can instead select the absolute path of an approved executable wrapper. Set it before starting the panel. No model call or credential flow is triggered by checking the configured executable alone. Scheduled launchd jobs have a different environment from the panel; verify model access there before unattended use.

The application invokes the wrapper directly, without a shell or arguments, with one JSON request on stdin. The request includes `task`, the original `personalInstructions`, `pullRequest` metadata and selected file patches/full source, and `responseSchema`. `src/personal-review.js` defines the complete protocol. The wrapper must use an approved authenticated model in a noninteractive, tool-disabled mode and output only one JSON object:

```json
{
	"version": 1,
	"complete": true,
	"limitations": [],
	"verificationNotes": ["Tests were not executed; this is static code review."],
	"unreviewedFiles": [],
	"findings": [
		{
			"file": "src/code.js",
			"line": 12,
			"severity": "low",
			"message": "Function may be doing too much",
			"comment": "Could we separate this validation from the persistence logic?",
			"evidence": "const result = validateAndSave(input);",
			"rationale": "The changed call combines validation and persistence; confirm that this matches the requested boundary."
		}
	]
}
```

Use `line: null` for a general comment. Findings must cite an actual changed line; inline locations must be valid added diff lines. `verificationNotes` holds informational caveats, such as tests not executed or excerpted discussion. `limitations` holds unmet requested checks and keeps the result incomplete even if `complete` is true. `unreviewedFiles` names only supplied files that could not be analyzed, each with a `file` and `reason`; paths are validated. File coverage and requested-check completion are separate. Notes do not claim tests passed, and completing static review does not prove correctness.

Legacy adapters may omit the new fields. Unknown free-text limitations remain blocking, but no longer fabricate a list of missing files; those batches have unconfirmed coverage. Historical saved results are not rewritten or silently promoted to successful. The panel labels their older combined coverage semantics explicitly.

### Large PRs and Coverage

Every batch receives a manifest of all planned chunks, changed file paths and dependency versions from available changed package manifests. Other planned chunks are not labelled missing. Shared metadata is included in request budgeting. Findings are validated independently: an invalid inline position can be repaired only against a unique exact changed-code quote, otherwise a validated general comment is used or the suggestion is excluded. Valid findings survive neighbouring invalid suggestions; exclusions keep the overall result incomplete. Repair/exclusion diagnostics remain visible in the panel.

Manual and automatic reviews use the same context preparation, batch planner, evidence validation and result aggregation. Mode controls publication, not which size limits the analyzer uses. Explicitly disabling AI still bypasses model calls.

The former whole-PR limits of 20 files, 150 KB per file and 300 KB total no longer reject ordinary large PRs. Context is packed into requests of at most 20 units and approximately 160 KB of serialized request data, including instructions and the response schema. Up to 16 batches and a four-minute AI time budget bound a review. Unprocessed or failed batches remain visible and prevent completion; requests are not silently truncated.

Large source diffs are parsed with `diff` and split into changed hunks with nearby source context. Original diff positions and source offsets are preserved and validated. Split contexts do not prove whole-repository behavior; cross-batch scope assessment remains conservative when Jira criteria are present.

Large `package-lock.json` and `npm-shrinkwrap.json` files, including those without a usable GitHub patch, are compared structurally between the PR base and head. The AI sees before/after package records and root metadata, not hundreds of KB of generated text. Dependency-summary findings are general comments only and must quote actual summary evidence. URL credentials, query strings and fragments are removed from resolved URLs; a one-way fingerprint preserves detection of changes in the original resolution without disclosing those values. This is a declared dependency comparison, not a full-text review of a generated file. Other lockfile formats are not silently treated as supported npm JSON.

The source downloader is bounded to 3 MB per file and 12 MB per review, and can retrieve a Git blob when the Contents endpoint omits inline base64 data. Globally ignored files are listed as intentional exclusions. Potential credential files are never read; binary/unavailable source, malformed diffs, unsupported huge single lines, context-budget limits and failed model batches are explicitly uncovered. This is not a general secret scanner. No approval or automatic publication is allowed on incomplete AI results.

The PR workspace shows **AI review coverage**, batch counts, per-file full-source/fragment/dependency-summary coverage, and uncovered reasons. Historical saved reviews retain their old warning until explicitly reviewed again; no background migration sends previous PR source to the model. The adapter has a bounded timeout and a one-MB output limit per request. A custom wrapper is trusted operator configuration, not an OS sandbox; never put API tokens in its path or repository.

Real model analysis has been checked on synthetic `eval` code with a non-English instruction, a synthetic criterion/function pair, and 33 synthetic files with a roughly 758 KB npm lockfile processed in two complete batches. No real PR source was sent to the model for validation. Model responses may still be incomplete or invalid; those states remain visible and cannot authorize automatic approval.

On macOS, the service can be inspected or stopped with:

```sh
scripts/macos/agent-service.sh status
scripts/macos/agent-service.sh stop
```

The panel and reviewer are separate processes. Stopping one does not stop the other.

## Connection Visibility

The **Connections** tab separates local terminal tooling from integrations available only to a VS Code chat session. Opening it or selecting **Check connections** runs read-only checks in the panel process environment: `git --version`, `gh --version`, and `gh api user`. Results include a timestamp and Node runtime information; ordinary checks are cached for one minute, and the explicit check button refreshes them.

- **Git** is a local repository tool; **GitHub CLI** is the authenticated PR/API client. A successful identity check does not prove access to every repository or permission to publish a review.
- **AI reviewer** distinguishes an installed/configured adapter from a past validated model response. Ordinary connection checks never start a model call; **Check AI with sample** is a separate explicit job.
- **Jira MCP** distinguishes available configuration from a successful issue read and its timestamp. Permissions for each ticket are still checked when it is requested.
- **Confluence MCP** distinguishes available local Atlassian configuration from a successful page read. **Figma MCP** remains unconnected to the application; VS Code tools are not automatically inherited by the reviewer.

Checks distinguish missing tools, failed checks, installed-but-unverified authentication, configured-but-unverified AI, and integrations not connected to the app. No install, login, MCP configuration change, review scan, or code transmission is triggered by checking status.

## Validation

```sh
npm test
npm run check
npm run test:ui
```

Unit/integration tests use mocked GitHub calls and temporary state, including complete scheduled runs. Browser tests require the panel to be running and use an isolated headless Microsoft Edge with all API calls intercepted; they never use your browser profile or real PRs. Screenshots are written to ignored `.state/qa/`.

Two historical regression assertions remain explicitly skipped: the legacy attention-item schema and varied wording. They remain unmet historical requirements. The older-review duplicate-detection assertion is now enabled.

Known limitations include:

- No semantic prose summary of changes since the previous review; AI findings and Jira assessments remain evidence-backed proposals, not proofs.
- Jira snapshots may omit criteria or related context, and model limits may prevent full analysis. Neither absence of findings nor a supported criterion replaces human review or tests.
- Full-PR diffs are re-analyzed on changes rather than only the intervening commit range. This retains relevant unresolved concerns and catches removals.
- Existing reviews/comments are fetched for duplicate detection; this does not reconstruct a complete legacy attention queue or semantic conversation history.
- Local drafts, including uncertain deliveries, survive restarts but are not shared between users or computers.
- The local panel is an unauthenticated administrative interface. Keep it bound to loopback; do not expose it through a tunnel or shared host.

These limitations are reasons to keep publishing disabled, not claims that the prototype is ready for unattended use.

## Source Layout

| Directory | Contents |
| --- | --- |
| `src/` | Engine, review logic, adapters and the panel HTTP server |
| `ui/` | Browser assets served by the panel |
| `config/` | Default configuration, rules and panel settings (no credentials) |
| `bin/` | Cross-platform panel controller |
| `scripts/macos/`, `scripts/windows/` | OS launchers and the launchd service script |
| `tests/` | Engine and browser tests |
| `docs/` | Handoff, decisions, guidance and presentation material |
| `.state/` | Local runtime state; never committed |

| File | Purpose |
| --- | --- |
| `src/review-agent.js` | Rule-based review engine and GitHub integration |
| `config/review-agent.config.json` | Shared defaults; no credentials |
| `tests/review-agent.test.js` | Mocked workflow tests and retained historical requirements |
| `config/review-rules.json` / `src/review-rules.js` | Default rules, validation, and diff matching |
| `src/review-context.js` | Bounded source fragments, npm dependency summaries, batch planning and coverage |
| `src/review-queue.js` | Draft reconciliation and publication validation |
| `src/review-discussion.js` | Read-only PR discussions and existing-concern detection |
| `src/review-enrichment.js` | Bounded automatic Jira/Wiki context and provenance |
| `src/personal-review.js` | Optional personal AI request protocol, result validation, and provider state |
| `src/connections.js` | Read-only CLI/identity checks and explicit app integration availability |
| `src/copilot-adapter.js` | Isolated Copilot CLI invocation and structured response parsing |
| `src/jira-context.js` | Read-only MCP issue context and exact criterion provenance |
| `src/review-features.js` | Sandbox matching and finding explanations |
| `src/review-jobs.js` / `src/review-worker.js` | Bounded local background tasks, always non-publishing |
| `ui/workspace-tools.js` | One-off review, Jira context, sandbox and job progress UI |
| `tests/control-panel.test.js` | Mocked desktop/mobile Edge workflows |
| `src/control-panel-server.js` | Loopback HTTP server and service controls |
| `bin/panel.js` | Start/stop/status controller for the panel (macOS and Windows) |
| `config/panel.config.json` | Panel port and review cycle |
| `scripts/windows/panel.cmd`, `scripts/macos/panel.command` | Launchers for `bin/panel.js` |
| `ui/control-panel.html` / `.css` / `.js` | Local review workspace and settings |
| `scripts/macos/agent-service.sh` | macOS launchd management |
| `scripts/macos/run-dry-once.sh` | Non-publishing scan |
| `scripts/macos/run-live-once.sh` | Scan using the active configuration |
| `AGENTS.md` | Instructions for coding agents |

`.state/`, logs, dependencies, and environment files are excluded from Git. Share sanitized examples rather than personal PR histories or local state.

## Next Steps

The local implementation is available for human review; no live publishing or automatic service start is part of validation. Choose a real pilot PR, inspect result quality with a human, and agree on an approved publishing identity before expanding unattended use.
