# Review Quality and Comment Guidance

This document describes the product requirements for review quality. It is not a claim that every requirement is implemented, and is not an automatically loaded AI prompt. The structured engine uses [config/review-rules.json](../config/review-rules.json); the optional model protocol is in [src/personal-review.js](../src/personal-review.js). Development instructions remain in [AGENTS.md](../AGENTS.md).

## What a Useful Review Should Check

- Concrete bugs, security concerns, regressions and compatibility of changed contracts.
- Removed functions, exports or fields: investigate relevant callers/consumers where context is available, rather than merely telling the author to search.
- Existing project patterns, reusable components and design tokens before suggesting new equivalents.
- Function structure, excessive complexity and error handling when supported by the supplied source and requested instructions.
- Jira intent and acceptance criteria, without converting missing evidence into invented requirements.
- Existing PR discussion and previously raised concerns, including other reviewers' comments.
- New code and meaningful removals, not just additions or file counts.

These are desired review capabilities. Regex matching cannot establish semantic correctness, whole-repository call-site coverage or exact complexity. A numerical requirement such as complexity above 15 requires actual static-analysis measurements; an AI must report unavailable evidence, not invent a number.

## Finding Quality

1. Identify the changed file and actual evidence.
2. Explain the concrete risk or uncertainty briefly.
3. Offer an actionable suggestion or a focused question.
4. Use a valid changed line for inline feedback. Use a general comment for repository/dependency-level evidence without an inline location.
5. Distinguish an observed defect from a hypothesis or unperformed check.
6. Do not add findings merely to make a demo or review look busy.

Avoid reviews that list generic warnings and leave the author to rediscover the relevant location. A large PR alone is not a defect. Broad size warnings should not become blocking comments without a concrete concern.

Generated GraphQL/schema artifacts can cause false positives. Standard generated paths should be intentional exclusions, while equivalent removals in hand-written public modules still require review. Do not suppress every schema or export change indiscriminately.

## Comment Voice

- Short, natural, specific and collegial; normal engineering language rather than a machine report.
- Avoid repeated canned introductions and identical comments within a PR.
- Do not post ceremonial "Scope: N files" or "Why this matters" sections as substitutes for useful feedback.
- Do not repeat a generic thanks/introduction before every concern.
- Prefer a concrete suggestion over a vague request to "verify everything".
- A clean result does not require a filler comment.
- Keep uncertainty honest; do not claim to have tested a path or inspected unavailable callers.

Illustrative style, not fixed templates or invented findings:

> This export is removed here, but the supplied caller still imports it. Could we migrate that call before removing the export?

> Could this use the existing shared control instead? It would keep the behavior and tokens consistent.

> I cannot confirm the complexity threshold from this source alone. We need the analyzer result before treating that limit as satisfied.

Natural writing does not justify concealing automation. Automatic reviews are identified as automated and manual publication is human-confirmed. Never disguise an automated approval as human review.

The varied-wording regression test remains skipped. These style requirements are desired behavior, not evidence that context-specific wording is fully implemented.

## Continuity Across Reviews

- Remember the evaluated SHA separately from published review state.
- Revisit a tracked PR after new commits even if the reviewer request is not re-added.
- Do not automatically reanalyze unchanged code/rules just because the human has not published drafts yet.
- Compare findings with previous comments/reviews so the same concern is not posted after every push.
- Keep independent concerns distinct even when they quote the same source.
- Preserve effective human approval on the current SHA; do not silently replace it with an automatic change request.
- Preserve edits, deletion decisions and publication history when matching findings across runs.
- Treat missing findings after reanalysis as a reconciliation event, not proof that the issue was fixed.
- Never retry an uncertain send automatically.

The unpublished-draft retention question is still open; see [Known Gaps](ARCHITECTURE.md#known-gaps). Semantic summaries of only the intervening commit range and full legacy attention-queue behavior are not delivered.

## Default Structured Rules

This table describes the current shared default file, not local overrides or comprehensive semantic analysis.

| Rule ID | Default | Signal |
| --- | --- | --- |
| `dynamic-execution` | Enabled, high | Added `eval` or `new Function` |
| `unsafe-html` | Enabled, high | Added `innerHTML` assignment without a matching sanitizer exclusion |
| `process-execution` | Enabled, high | Added matched `child_process` execution calls |
| `removed-export` | Enabled, high | Removed captured public export symbol |
| `contract-removal` | Enabled, high | Removed contract-like field/type in matching API/schema files |
| `lifecycle-script` | Enabled, medium | Added matched npm install lifecycle script |
| `removed-access-check` | Enabled, high | Removed matched guard without visible replacement; test paths excluded |
| `large-diff` | Disabled, medium | Configurable size thresholds; not a semantic defect detector |

The default ignored patterns cover `.generated.` files and standard generated directories. The runtime rule editor supports added/removed-line matches, removed symbols, removal without replacement, size thresholds, file exclusions and `{{symbol}}` templates. Help buttons and disabled, unsaved examples are part of the onboarding UX.

Rules are revisioned and saved with conflict checks; do not silently overwrite another edit or change defaults to bypass an incomplete review.

## Personal Instructions

The agreed UX is one large local field accepting the person's own language. It adds to the structured checks rather than replacing them. Saving text does not run a model or publish anything. Each user owns their local preferences.

An optional starting brief, **not an exact recovered prompt or active configuration**, is:

> Focus on evidence-backed bugs, security, regressions and compatibility. Prefer existing project helpers and components. For removed contracts, examine available callers and state any context gaps. Keep findings short, actionable and tied to actual changed source. Consider supplied Jira criteria and existing discussion without inventing missing evidence or repeating already published concerns. Distinguish local drafts from published discussion. Report unperformed tests and unverified metrics honestly. No findings does not prove that the PR is safe to merge.

Hard numeric limits require an appropriate analyzer. AI-disabled runs must not pretend these personal checks were performed.
