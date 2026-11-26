# AI Reviewer and Adapter Protocol

AI analysis is optional. Structured rules work without it. This document describes the built-in Copilot CLI adapter, the protocol for a custom adapter, and how large pull requests are split and accounted for.

## Copilot CLI and Adapter Connection

The built-in adapter detects the actual executable, not the VS Code installation shim. `REVIEW_AGENT_COPILOT_PATH` selects an explicit executable and `REVIEW_AGENT_AI_MODEL` selects an approved model; otherwise the CLI uses automatic model routing.

The CLI runs with an empty temporary working directory, a dedicated `.state/copilot` profile, custom instructions/memory sync/built-in MCP disabled, no available tools, and explicit deny rules for shell, reads, writes, URL and memory tools. Source is supplied only through stdin; structured JSONL output avoids terminal-wrapped JSON. This is application-level isolation, not an OS sandbox.

If the dedicated profile needs authorization, perform it yourself in your terminal, using `COPILOT_HOME="$PWD/.state/copilot" copilot login` from this repository. Do not send tokens through chat. The panel's **Check AI with sample** uses synthetic code only and records a last-success timestamp. A past successful response is not a guarantee of future model access.

`REVIEW_AGENT_AI_COMMAND` can instead select the absolute path of an approved executable wrapper. Set it before starting the panel. No model call or credential flow is triggered by checking the configured executable alone. Scheduled launchd jobs have a different environment from the panel; verify model access there before unattended use.

The application invokes the wrapper directly, without a shell or arguments, with one JSON request on stdin. The request includes `task`, the original `personalInstructions`, `pullRequest` metadata and selected file patches/full source, and `responseSchema`. [`src/personal-review.js`](../src/personal-review.js) defines the complete protocol. The wrapper must use an approved authenticated model in a noninteractive, tool-disabled mode and output only one JSON object:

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

Older adapters may omit `verificationNotes` and `unreviewedFiles`. Their free-text limitations remain blocking and their batches show unconfirmed coverage; no list of missing files is guessed from prose. Results saved by older versions are never rewritten or promoted to successful, and the panel labels their combined coverage format.

## Large PRs and Coverage

Every batch receives a manifest of all planned chunks, changed file paths and dependency versions from available changed package manifests. Other planned chunks are not labelled missing. Shared metadata is included in request budgeting. Findings are validated independently: an invalid inline position can be repaired only against a unique exact changed-code quote, otherwise a validated general comment is used or the suggestion is excluded. Valid findings survive neighbouring invalid suggestions; exclusions keep the overall result incomplete. Repair/exclusion diagnostics remain visible in the panel.

Manual and automatic reviews use the same context preparation, batch planner, evidence validation and result aggregation. Mode controls publication, not which size limits the analyzer uses. Explicitly disabling AI still bypasses model calls.

Large PRs are not rejected. Context is packed into requests of at most 20 units and approximately 160 KB of serialized request data, including instructions and the response schema. Up to 16 batches and a four-minute AI time budget bound a review. Unprocessed or failed batches remain visible and prevent completion; requests are not silently truncated.

Large source diffs are parsed with `diff` and split into changed hunks with nearby source context. Original diff positions and source offsets are preserved and validated. Split contexts do not prove whole-repository behavior; cross-batch scope assessment remains conservative when Jira criteria are present.

Large `package-lock.json` and `npm-shrinkwrap.json` files, including those without a usable GitHub patch, are compared structurally between the PR base and head. The AI sees before/after package records and root metadata, not hundreds of KB of generated text. Dependency-summary findings are general comments only and must quote actual summary evidence. URL credentials, query strings and fragments are removed from resolved URLs; a one-way fingerprint preserves detection of changes in the original resolution without disclosing those values. This is a declared dependency comparison, not a full-text review of a generated file. Other lockfile formats are not silently treated as supported npm JSON.

The source downloader is bounded to 3 MB per file and 12 MB per review, and can retrieve a Git blob when the Contents endpoint omits inline base64 data. Globally ignored files are listed as intentional exclusions. Potential credential files are never read; binary/unavailable source, malformed diffs, unsupported huge single lines, context-budget limits and failed model batches are explicitly uncovered. This is not a general secret scanner. No approval or automatic publication is allowed on incomplete AI results.

The PR workspace shows **AI review coverage**, batch counts, per-file full-source/fragment/dependency-summary coverage, and uncovered reasons. Reviews saved by older versions keep their original warning until reviewed again; previous PR source is never re-sent to the model in the background. The adapter has a bounded timeout and a one-MB output limit per request. A custom wrapper is trusted operator configuration, not an OS sandbox; never put API tokens in its path or repository.

Model responses may be incomplete or invalid; those states remain visible and cannot authorize automatic approval.
