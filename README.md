# Review Agent

Review Agent is a local assistant for GitHub pull request reviews. It reads a pull request, checks the changes with configurable rules and an optional AI reviewer, collects context from Jira, Confluence and the existing PR discussion, and prepares draft review comments. You edit and check the drafts, then decide what to send. A scheduled reviewer can also go through your review requests every hour.

> **Status: experimental.** Review Agent is released as an open experiment under the MIT License. Anyone is welcome to try it, use it, adapt it and share feedback. It runs on your machine with your own accounts, and publishing to GitHub is off by default. Treat its results as suggestions: a review without findings never proves that a pull request is correct or safe to merge.

## Features

- **One-off private review** of any pull request by URL or `owner/repo#number`. Results stay local until you send them.
- **Structured diff rules** for risky changes such as dynamic code execution, unsanitized HTML, removed exports or API fields, removed access checks and install scripts. Rules are editable in the app, with help, examples and a sandbox.
- **Optional AI review** with personal instructions in any language, using GitHub Copilot CLI or your own adapter.
- **Ticket awareness:** reads Jira acceptance criteria, parent and linked issues, and referenced Confluence pages through a read-only MCP server, and shows evidence for each criterion.
- **Discussion awareness:** compares drafts with existing PR comments and reviews to avoid repeating a concern.
- **Large pull requests:** splits changes into batches, reports coverage per file and compares npm lockfiles structurally.
- **Human control:** drafts are saved locally, nothing is sent without confirmation, and every send rechecks the commit, rules, CI and review threads.
- **Scheduled reviewer** (macOS): hourly scan of your review requests in manual or automatic mode, with configurable conditions and optional automatic approval or an **Approval suggested** mark.
- **Local workspace:** PR history grouped by date, a clear review result, the sources used, AI coverage and comment history.

## Quick Start

Requirements: Node.js 22 or newer, npm, and [GitHub CLI](https://cli.github.com/) signed in with the account that should perform reviews. GitHub Copilot CLI and an Atlassian MCP server are optional.

```sh
git clone https://github.com/MaximusFT/review-agent.git
cd review-agent
npm ci --ignore-scripts
npm run panel:open
```

The workspace opens at http://127.0.0.1:4766 and keeps running in the background. Then:

1. Open **Connections** and check the reported GitHub account.
2. Open **Sandbox**, paste a code sample and see which rules match.
3. Select **New review**, paste a pull request link and choose **Review privately**. The result is saved as local drafts.

Stop the workspace with `npm run panel:stop`. On Windows use `scripts\windows\panel.cmd open` and `scripts\windows\panel.cmd stop`; on macOS you can double-click `scripts/macos/panel.command`.

Before starting the scheduled reviewer, set `org` in [`config/review-agent.config.json`](config/review-agent.config.json) to your GitHub organization or user.

## Documentation

| Document | Contents |
| --- | --- |
| [Setup](docs/SETUP.md) | Installing tools, signing in to GitHub, configuring AI and Jira/Confluence, troubleshooting |
| [User guide](docs/USER-GUIDE.md) | Workspace, one-off reviews, drafts and publishing, scheduled reviewer, rules, personal instructions |
| [Integrations](docs/INTEGRATIONS.md) | Connecting GitHub, Copilot, Jira, Confluence and other MCP servers |
| [AI reviewer and adapter protocol](docs/AI-ADAPTER.md) | Copilot CLI isolation, custom adapter protocol, large PR batching and coverage |
| [Review guidance](docs/REVIEW-GUIDANCE.md) | What a useful review checks, comment style, default rules |
| [Architecture](docs/ARCHITECTURE.md) | Components, runtime contracts and limitations |
| [TODO](TODO.md) | Planned work and known gaps |

## Safety Model

- The workspace listens on loopback only. Its administrative routes are unauthenticated, so never expose it to other hosts.
- Publishing is disabled by default. One-off reviews and sandbox runs never publish.
- Code is sent to an AI model only after explicit confirmation, and AI can always be turned off.
- Jira and Confluence access is read-only. Credentials stay in your local configuration and are never shown in the app.
- Automated reviews are labelled as automated. An automated result is never treated as a human approval.
- A send with an unknown outcome is never retried automatically.

## Configuration

| File | Purpose |
| --- | --- |
| [`config/review-agent.config.json`](config/review-agent.config.json) | Organization, mode, repository filters and scheduled-review defaults |
| [`config/review-rules.json`](config/review-rules.json) | Default review rules; edits made in the app are stored locally in `.state/` |
| [`config/panel.config.json`](config/panel.config.json) | Workspace port and review cycle |

| Environment variable | Purpose |
| --- | --- |
| `REVIEW_AGENT_PANEL_PORT`, `REVIEW_AGENT_CYCLE_MS`, `REVIEW_AGENT_PANEL_CONFIG` | Override the workspace port, review cycle or panel config path |
| `REVIEW_AGENT_CONFIG`, `REVIEW_AGENT_STATE_DIR` | Use another engine config file or local state directory |
| `REVIEW_AGENT_COPILOT_PATH`, `REVIEW_AGENT_AI_MODEL` | Select the Copilot CLI executable and model |
| `REVIEW_AGENT_AI_COMMAND` | Use a custom AI adapter instead of Copilot CLI |
| `REVIEW_AGENT_MCP_CONFIG`, `REVIEW_AGENT_JIRA_MCP_COMMAND`, `REVIEW_AGENT_JIRA_AC_FIELD` | Configure the Atlassian MCP server and the acceptance-criteria field |
| `REVIEW_AGENT_DRY_RUN`, `REVIEW_AGENT_ONLY_PR`, `REVIEW_AGENT_FORCE` | Engine options for non-publishing runs, a single PR, or forcing a recheck |

## Platform Support

| Component | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Workspace (`bin/panel.js`) | Supported | Supported | Works with Node.js; not regularly tested |
| Scheduled reviewer service | Supported (launchd) | Planned | Planned |

## Limitations

- Rules match patterns in the diff; they are signals, not a complete semantic analysis.
- AI findings and Jira assessments are evidence-based proposals, not proofs. Exact numeric limits need a static analyzer.
- Duplicate detection uses markers, text and locations, not a full understanding of the conversation.
- Local drafts are not shared between computers.

## Development

```sh
npm test          # engine and API tests with mocked GitHub calls
npm run check     # syntax check
npm run test:ui   # browser tests in headless Microsoft Edge; requires a running workspace
```

| Directory | Contents |
| --- | --- |
| `src/` | Review engine, adapters, integrations and the workspace server |
| `ui/` | Browser workspace |
| `config/` | Default configuration and rules, without credentials |
| `bin/` | Cross-platform workspace controller |
| `scripts/` | macOS and Windows launchers and the macOS service script |
| `tests/` | Engine, API and browser tests |
| `docs/` | Documentation |

Local state, logs, credentials and review history live in the ignored `.state/` directory and are never committed. Coding agents should read [AGENTS.md](AGENTS.md). Issues and pull requests are welcome; see [TODO.md](TODO.md) for planned work.

## License

[MIT](LICENSE)
