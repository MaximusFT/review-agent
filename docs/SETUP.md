# Setup

## 1. Prepare Local Tools

Use your approved installation process. If Node.js and GitHub CLI are already available, keep your existing installation. On macOS with an approved Homebrew setup, the following installs a compatible Node release and `gh`:

```sh
brew install node@24 gh
export PATH="$(brew --prefix node@24)/bin:$PATH"
node --version
npm --version
git --version
gh --version
```

Node must be version 22 or newer. GitHub CLI is separate from Git: Git handles cloning/commits, while `gh` reads PRs, checks and comments and submits explicitly confirmed reviews. The launchd service and convenience launchers require macOS/zsh; on other systems, use the panel only.

## 2. Authorize Your GitHub Account

Perform authentication yourself in your terminal and approved external browser, such as Microsoft Edge. Never put a token into chat, documentation or a shared configuration file.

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

## 3. Configure the AI Reviewer

Install the GitHub Copilot CLI through your approved channel. On macOS with Homebrew:

```sh
brew install --cask copilot-cli
```

If you obtain the CLI through another approved route, use that instead. Verify the actual executable:

```sh
command -v copilot
copilot --version
```

A VS Code launcher that only offers to install Copilot CLI is not the reviewer executable. A working Copilot chat subscription or VS Code session also does not prove that the standalone CLI is authorized. Tested with Copilot CLI 1.0.106. Model availability and account policy depend on your account.

From the project folder, authorize the application's separate CLI profile yourself:

```sh
COPILOT_HOME="$PWD/.state/copilot" copilot login
```

Complete the CLI's approved browser flow. Do not copy another user's `.state/copilot`, credentials or session files. Optional overrides such as `REVIEW_AGENT_COPILOT_PATH` (absolute executable path) and `REVIEW_AGENT_AI_MODEL` must be set in the terminal that starts the panel. The application does not configure VS Code's selected chat model.

After starting the panel, use **Connections > Check AI with sample** deliberately. It sends synthetic code only. Ordinary connection checks do not call a model. A **Ready** timestamp records a past validated response, not a guarantee that every future review will finish or be accurate. You can use structured sandbox checks without AI.

## 4. Configure Jira and Confluence MCP

Step-by-step instructions for every integration, Windows notes, troubleshooting and planned MCP servers are in [INTEGRATIONS.md](INTEGRATIONS.md).

The standalone application does not inherit MCP connections or browser authentication from VS Code. It needs a local **stdio Atlassian MCP server** and your own approved Jira/Confluence credentials. Reuse your approved setup when possible; do not edit another person's configuration or expose their credentials.

If no local server is installed, use your approved Python/`uv` package process. Tested with `mcp-atlassian` 0.21.1. With `uv`:

```sh
uv tool install mcp-atlassian==0.21.1
command -v mcp-atlassian
mcp-atlassian --version
```

`command -v` identifies the executable path to use in configuration. If `uv` or package access is unavailable, follow your organization's installation process; the application must not work around security restrictions. Installing the server alone does not authorize Jira or Confluence.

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

## 5. Run a Safe First Check

```sh
npm run panel
```

Open http://127.0.0.1:4766 in your external browser. Start with **Connections** and check the reported GitHub identity. Jira/Confluence **Configured** means configuration exists; **Ready** requires an actual successful read and still does not prove access to all tickets/pages. Use **Read Jira** on a task you may access. Wiki reads occur for relevant references or exact-ticket searches during an AI-enabled private review. Figma remains unconnected to this standalone app.

Try the **Sandbox** with synthetic code and AI off first. Then, only with the required source-sharing permission, use **New review**, select **Include AI** deliberately and confirm the private review. Inspect drafts, coverage, verification notes and duplicate warnings. For a first try, do not click **Start automatic**; even **Start manual** starts the scheduled reviewer, not just the panel.

The intended first-run state is `STOPPED`, `manual`, publication off, with no scheduled reviewer. Closing the panel does not stop a separately started service. If you change credentials or environment variables, restart only the panel when no job is running; do not use reviewer **Restart** to refresh panel settings. Scheduled launchd runs have a separate environment, so set up unattended runs only after credentials, identity and safeguards are in place.

## Setup Troubleshooting

| Symptom | What to Check |
| --- | --- |
| Private repository or PR is unavailable | Correct account, explicit repository access, organization SSO and SSH key authorization. A ZIP grants none of these. |
| Copilot is missing or only an installation launcher | Approved standalone CLI installation, its absolute path and the panel's `PATH`. |
| Copilot is configured but a sample fails | Dedicated `.state/copilot` login, subscription/model permission and network access. Never copy another person's profile. |
| Jira/Confluence is only configured | Absolute stdio executable, the selected config, approved credentials in the launching environment and permissions for the requested source. |
| Config requires `${input:...}` | Replace interactive variables with an approved noninteractive local credential source; never substitute secret values into shared files. |
| npm installs fail with HTTP 401 | Registry authentication, including the tarball registry path, if you use a private registry. |
| A review is incomplete | Inspect unmet requested checks, specifically unreviewed files and batch failures. Informational verification notes are not failed code coverage. Legacy saved results use their original semantics. |
