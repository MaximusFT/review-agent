# TODO

Planned work and known gaps. Each item describes the expected behavior. Open an issue or a pull request to discuss or take one.

## Review Engine

- [ ] Supersede older pending decisions for the same pull request with an attention-item queue. Enable the skipped test `supersedes an older pending decision for the same PR` in `tests/review-agent.test.js`.
- [ ] Use stable but context-specific wording in generated comments. Enable the skipped test `uses stable but varied wording across PR contexts`.
- [ ] Keep an unpublished draft marked as "not confirmed by recheck" when a completed reanalysis no longer reports it, until a human decides, instead of archiving it.
- [ ] Summarize the changes made since the previous review, in addition to the full pull request analysis.
- [ ] Integrate a static analyzer for exact numeric limits such as function length or cyclomatic complexity.

## Platforms

- [ ] Scheduled reviewer service for Windows (Task Scheduler) and Linux (systemd user timer), equivalent to `scripts/macos/agent-service.sh`, with service controls in the workspace.

## Workspace

- [ ] Permanently delete an archived pull request and its local history.
- [ ] Export and import local drafts to continue a review on another computer.

## Integrations

- [ ] Figma MCP for design references on UI changes.
- [ ] Further read-only MCP servers listed in the roadmap of [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md#roadmap-of-possible-integrations).
