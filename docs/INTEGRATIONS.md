# Integrations Guide

How to connect each external system to Review Agent, and which integrations are planned.

The application runs as a standalone local Node.js process. It does **not** inherit connections, browser sessions or MCP servers from VS Code, Copilot Chat or any other agent host. Every integration below must be configured for this process, using your own approved credentials.

## Rules That Apply to Every Integration

- Authenticate yourself in a terminal or browser. Never paste tokens into chat, issues, screenshots, committed files or shared configuration.
- Keep secrets in your OS secret store or environment variables. The application does not load `.env` files automatically.
- Integrations other than the GitHub CLI are read-only. Do not enable write tools to "make it work".
- Installed does not mean authorized. Use **Connections** in the panel to check status; **Ready** means a real read succeeded in the past, not that every future read will.
- A missing or failed integration must never allow approval or automatic publication. It only adds a visible limitation.
- Panel statuses: `not-connected` / `not-configured` (nothing found), `configured` (found, not yet verified), `ready` (a read succeeded).

## Status Overview

| Integration | Purpose | Transport | Status in this app |
| --- | --- | --- | --- |
| [GitHub CLI](#github-cli-gh) | Read PRs and checks, publish confirmed reviews | `gh` executable | Implemented |
| [Copilot CLI](#copilot-cli-ai-reviewer) | Optional AI analysis | `copilot` executable | Implemented |
| [Custom AI adapter](#custom-ai-adapter) | Alternative AI provider | Executable, JSON on stdin | Implemented |
| [Jira](#jira-via-atlassian-mcp) | Ticket criteria, parent, links, comments | stdio MCP | Implemented, read-only |
| [Confluence](#confluence-via-atlassian-mcp) | Referenced documentation, ticket search | stdio MCP | Implemented, read-only |
| [Figma](#figma-planned) | Design references for UI changes | MCP | Listed in Connections, not implemented |
| Other MCP servers | See [roadmap](#roadmap-of-possible-integrations) | MCP | Not started |

## GitHub CLI (`gh`)

Used for reading pull requests, checks and discussions, and for publishing a review only after explicit human confirmation.

1. Install the GitHub CLI: https://cli.github.com/ (macOS: `brew install gh`; Windows: `winget install --id GitHub.cli`).
2. Log in with the account that should appear as the reviewer:

   ```sh
   gh auth login --hostname github.com --git-protocol ssh --web
   gh auth status --hostname github.com
   gh api user --jq .login
   ```

3. With several accounts, choose the right one: `gh auth switch --hostname github.com --user YOUR_LOGIN`.
4. If the organization enforces SAML SSO, authorize the credential for that organization.
5. Open the panel and check **Connections > GitHub CLI**. The reported login must be the intended account.

Troubleshooting: a successful login does not grant access to every private repository. Check `gh repo view OWNER/REPO` for the repository you want to review.

## Copilot CLI (AI reviewer)

Optional. Without it, structured rule checks still work.

1. Install the standalone Copilot CLI through your approved channel and verify it:

   ```sh
   command -v copilot      # Windows: where copilot
   copilot --version
   ```

   A VS Code extension or Copilot Chat subscription is not the standalone CLI.
2. Authorize the application's separate profile from the project folder:

   ```sh
   COPILOT_HOME="$PWD/.state/copilot" copilot login
   ```

   On Windows PowerShell: `$env:COPILOT_HOME = "$PWD\.state\copilot"; copilot login`.
3. Optional overrides, set in the terminal that starts the panel:

   | Variable | Meaning |
   | --- | --- |
   | `REVIEW_AGENT_COPILOT_PATH` | Absolute path to the `copilot` executable |
   | `REVIEW_AGENT_AI_MODEL` | Model name; defaults to `auto` |

4. In the panel use **Connections > Check AI with sample**. It sends synthetic code only. Never test with real PR code.

The CLI is run with tools, shell, file and network access denied. Do not copy another person's `.state/copilot` directory.

## Custom AI Adapter

For a provider other than Copilot, set `REVIEW_AGENT_AI_COMMAND` to the absolute path of an approved executable. The application calls it directly, without a shell or arguments, and sends one JSON request on stdin. The request and response contract is documented in the [README](../README.md) under the personal-instructions adapter protocol. Prompts are sent to whichever model the adapter uses, so it must be approved for the code you review.

## Jira via Atlassian MCP

Jira and Confluence share one local **stdio Atlassian MCP server**. Setup is done once, in [Atlassian MCP configuration](#atlassian-mcp-configuration) below. Then:

1. Panel **Connections > Jira MCP** should show `configured`.
2. Trigger a deliberate Jira read from **New review > Ticket requirements > Read Jira** with an issue key such as `PROJ-123`. A successful read changes the status to `ready`.
3. The app uses only read-only issue and field tools. Acceptance criteria come from a dedicated field. If your Jira stores them in a custom field, set:

   ```sh
   export REVIEW_AGENT_JIRA_AC_FIELD="customfield_12345"
   ```

   If no criteria field exists, the description is shown as context but is never converted into invented criteria. Criteria can also be entered manually; manual text is never marked as verified Jira data.

Troubleshooting:

| Symptom | Likely cause |
| --- | --- |
| Stays `not-connected` | No MCP config found, or the config has no server whose name contains `atlassian` |
| Stays `configured` after a read attempt | Wrong URL, expired credential, or no permission for that project |
| "requires interactive input or unresolved environment values" | The config uses `${input:...}` or an environment variable that is not set in the panel's environment |

## Confluence via Atlassian MCP

Uses the same server and credentials as Jira. Only the read-only page and search tools are enabled (`confluence_get_page`, `confluence_search`). Referenced pages are read with bounded excerpts and visible provenance. Wiki search results are supplementary context only.

Status becomes `ready` after a successful page read. Access to each page is re-checked on every use.

### Atlassian MCP configuration

1. Install a local stdio Atlassian MCP server through your approved process. This project was verified with `mcp-atlassian` 0.21.1:

   ```sh
   uv tool install mcp-atlassian==0.21.1
   command -v mcp-atlassian       # Windows: where mcp-atlassian
   ```

2. Create a private MCP config **outside the repository**, for example `~/.config/review-agent/mcp.json` (Windows: `%USERPROFILE%\.config\review-agent\mcp.json`):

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

3. Provide the referenced variables through your approved secret mechanism before starting the panel. Use the authentication method your organization allows; API tokens are only an example.
4. Point the application at the config and restart the panel:

   ```sh
   export REVIEW_AGENT_MCP_CONFIG="$HOME/.config/review-agent/mcp.json"
   npm run panel:restart
   ```

   Without this variable the app looks for `.vscode/mcp.json` in the parent of the repository folder.
5. Alternative without a JSON config: set `REVIEW_AGENT_JIRA_MCP_COMMAND` to the absolute executable path and put the server's environment variables in the panel's environment.

Notes:

- Only `${env:NAME}` placeholders are expanded. Interactive `${input:...}` variables are not supported.
- The app does not read `.env` files, browser cookies or a VS Code OAuth session.
- The server entry name must contain `atlassian` (case-insensitive) to be discovered.
- Never commit this file or put real values in it.

## Figma (planned)

The panel lists **Figma MCP** as an optional connection for design references on UI changes, but no Figma client is implemented. It always shows `not-connected`, and a Figma connection in VS Code is not inherited. Instructions will be added here when the integration exists. See the roadmap.

## Adding a New MCP Integration (for contributors)

Follow the Jira/Confluence pattern:

1. Add a context module in `src/` that starts a **stdio** MCP client for one server, enabling only an explicit read-only tool allow-list (for example via `READ_ONLY_MODE` and `ENABLED_TOOLS`).
2. Resolve configuration from a private file or environment variables; expand `${env:NAME}` only. Never return credentials in API responses, errors or connection metadata.
3. Bound the output (size, item count, time) and keep provenance (source, URL, fetch time) with every excerpt.
4. Record a health file in `.state/` only after a real successful read.
5. Register the row in `src/connections.js` with a truthful status and role.
6. Treat a failed or partial result as a visible limitation. It must not permit approval, resolve earlier concerns or trigger automatic repeated calls.
7. Test with a mocked MCP client and synthetic data. Tests must not need network or real credentials.
8. Document setup in this file and update the README source layout.

## Roadmap of Possible Integrations

Ideas only. Nothing here is implemented or committed to, and each needs a read-only design, a data-handling review and explicit consent before use with real code.

| Priority | Integration | Value for reviews | Notes |
| --- | --- | --- | --- |
| High | Figma MCP | Compare UI changes with the linked design | Listed in the panel already; read-only design context and screenshots |
| High | GitHub MCP (read-only) | Replace some `gh` calls; cross-repo code search, workflow run logs | Must not gain write tools; publishing stays behind the existing human-confirmed path |
| Medium | CI / build logs (GitHub Actions, other CI) | Explain failing checks, flaky tests | Read-only logs; redact secrets |
| Medium | Security scanners (Dependabot alerts, code scanning, SonarQube) | Surface known vulnerabilities for changed files | Alerts are evidence, not a verdict |
| Medium | Linear / Azure Boards / other trackers | Same ticket context as Jira for teams not using Jira | Reuse the criteria-provenance model |
| Medium | Slack / Teams (read-only threads) | Design discussion linked from a PR | High privacy risk; explicit per-thread opt-in |
| Low | Notion / SharePoint / other wikis | Documentation beyond Confluence | Same bounded-excerpt rules |
| Low | Observability (Sentry, Datadog) | Check whether touched code relates to production errors | Read-only, aggregated data only |
| Low | Local static-analysis tools (ESLint, Semgrep) | Reliable evidence for complexity and function-length rules | Run locally; not an MCP necessarily |

To propose or start one, add a row here, state the read-only tool allow-list, and describe the failure behavior.
