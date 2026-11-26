# Coding Agent Instructions

## Scope and Architecture

This is a local, experimental PR review application. Read README.md and docs/ before changing runtime behavior. Preserve the distinction between the panel server, the reviewer process, calculated results, and actual human reviews.

Use the existing CommonJS modules, Node.js built-ins, two-space JavaScript indentation, and zsh service scripts. Everything stored in the repository must be written in English: source, comments, UI text, documentation, commit messages, test names, configuration descriptions, and link text. The user may converse in any language; always translate to English before writing into the project. The only exception is deliberate multilingual test data for personal instructions, which must carry a comment saying so. Do not add dependencies or abstractions without a concrete need.

## Safety

- Keep publishing disabled by default. Do not start the reviewer, enable publishing, or call GitHub mutation APIs merely to test or investigate.
- Never treat an automated result as a human approval or claim that no findings means a PR is safe to merge.
- Keep the documented default port (4766) and launchd label (`com.review-agent.scheduler`) unless a change is requested.
- Do not commit `.state/`, PR histories, logs, credentials, personal paths, or environment files. Never commit identifying information about any employer, organization, colleague, internal repository, ticket or URL; use neutral placeholders such as `example`, `PROJ-123` and `YOUR-SITE.atlassian.net`.
- Keep the panel on loopback. Do not expose its unauthenticated administrative routes to other hosts.
- Tests must not require live GitHub access or launch real reviewer services. Mock the CLI for full engine workflows and use temporary state. Keep the engine safe to import.

## Validation

Run `npm test` and `npm run check` after code changes. For changed shell scripts, run `zsh -n <script>` (scripts live in `scripts/macos/`) without executing their service actions. Verify panel-only changes through GET requests; do not click Start or Restart for a smoke test.

The skipped regression tests describe planned capabilities listed in TODO.md. Do not delete them, silently enable publishing, or describe those protections as implemented. When implementing one, remove its skip reason, make the test pass and update TODO.md.

Run `npm run test:ui` with the panel running for frontend changes. The test uses isolated Microsoft Edge and intercepted API requests, not real publication. Review screenshots in `.state/qa/` at desktop and mobile widths.

Keep evaluated SHA, rule revision, draft status, and actual human approval distinct. Hold the shared reviewer lock for state mutations; never publish stale drafts. Unknown delivery outcomes must not be retried automatically. Changes to rules and human edits must not be silently overwritten.

Personal instructions are local, multilingual input to an optional AI layer, not executable structured rules. Do not silently install/authorize a provider or send real PR code to a model for testing. Mock the adapter. Missing, invalid, or incomplete AI results must not permit approval or automatic publication. A configured executable is not proof of working model access, and local prompt storage does not imply local inference.

One-off PR and sandbox jobs must never publish. Preserve explicit AI consent and the ability to disable AI regardless of global instructions. Jira tools are read-only: inspect criteria, parent, links and comments; never invent missing criteria or mark manually edited text as verified Jira data. Model source quotes and criterion IDs require validation. Keep credentials inside local configuration/client processes; never return them in API errors or connection metadata.

Large-PR handling lives in src/review-context.js and is shared by both modes. Keep complete per-file/unit/batch accounting; failed or omitted context cannot authorize approval. Preserve original line offsets when splitting diffs. npm dependency summaries require base/head comparison and general-comment evidence, never fabricated inline locations. Do not rerun previously reviewed real PR code through AI simply to refresh old warnings. Test realistic 32-file inputs and large lockfiles using synthetic content and mocked adapters.

## Delivery

AI response completion, file coverage and informational verification notes are separate. Keep `verificationNotes` visible without turning them into missing files. Unmet requested checks remain in `limitations`; only validated `unreviewedFiles` identify model-reported gaps. Legacy free-text limitations remain conservative and unconfirmed, never regex-filtered into success. Do not rewrite saved results or rerun real PR source to demonstrate this distinction.

External context is collected through the read-only Atlassian client, not unrestricted model tools. Keep bounded excerpts and provenance visible; missing criteria must not erase descriptions or become invented criteria. Treat Wiki search matches as supplementary context. Refresh discussions before publication and require explicit human acknowledgement for a possibly repeated draft. Keep finding markers compatible with existing saved/published drafts. Failed/incomplete AI passes cannot resolve previous concerns or trigger repeated same-SHA model calls automatically.

Document meaningful behavior changes and limitations in README.md or the matching file in docs/. Use focused changes and tests; avoid unrelated cleanup or automatic commits.

## Documentation Voice

Write documentation, comments and UI text in the voice of the product, for developers and users who are meeting it for the first time. Describe what the product does and how to use it. Do not write session notes, status reports, "next steps", handoffs, conversation summaries, or statements such as "this was checked", "now enabled" or "no longer". Record planned work and known gaps as items in TODO.md instead.
