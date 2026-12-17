# GitHub feedback adapters (5.2)

`src/adapters/output/github/index.ts` exports the workflow command renderer,
PR Review reporter, injectable REST client, artifact builder and SHA-256 helper.
The engine does not import GitHub types. These adapters do not evaluate policy,
map exit codes, execute source code, read environment secrets, or modify existing
JSON/SARIF files. The optional post-review job runs scripts/post-review.mjs from the trusted base.

## Workflow commands and Job Summary

```ts
const annotations = new GitHubAnnotationsReporter();
annotations.report(findings, gateDecision, changes, {
  command: (text) => process.stdout.write(text),
  summary: (text) => appendFileSync(trustedSummaryPath, text + "\n"),
});
```

Use this command sink only in Actions annotation mode, never alongside JSON or
SARIF stdout. `render()` provides a side-effect-free alternative. Summary text
belongs in a local file / Job Summary, not raw workflow stdout. Console fallback
can use `::notice::${escapeWorkflowCommand(summary)}` to keep untrusted newlines
from becoming executable workflow commands.

All command data and properties escape percent, CR, LF, colon and comma in one
pass. The shared report sanitizer redacts credentials and removes ANSI/control
sequences; Markdown text escapes HTML, formatting and mentions. Severity maps
critical/error → error, warning → warning, info → notice.

Secret discovery includes the supplied FileChange base/target snapshots and
diff hunks. Opaque source credentials are redacted even when ordinary model
findings quote their bare values; PR comments and local fallback summaries use
the same sanitized presentation. No source is read from the worktree.

Only target ranges consisting entirely of additions within one hunk receive
inline anchors. Context lines, mixed ranges, base positions, file/global positions
and paths changed by sanitization go to summary. `findings[].properties` and PR
outcome `fallbacks[].properties` retain sanitized original locations and reasons.
No target line is manufactured for a base deletion.

## PR Review and the trusted boundary

```ts
const binding = { repository, pullRequestNumber, runId, headSha };
const artifact = createGitHubReviewArtifact(findings, gateDecision, binding);
// Capture this digest in the trusted producer, before artifact transport.
const expectedArtifactDigest = githubReviewArtifactDigest(artifact);
const outcome = await new GitHubPRReviewReporter({
  token: explicitlyGrantedToken,
  client: new GitHubRESTReviewClient(),
  summary: (text) => appendFileSync(trustedSummaryPath, text + "\n"),
}).report(artifact, {
  ...binding, expectedArtifactDigest, currentHeadSha,
  gateDecision, changes, canWrite, isFork,
});
// Use the original local gate decision for CI. Publication status is separate.
```

The consumer must obtain context, gate, diff and expected digest from its trusted
job. Never derive the expected digest from an untrusted downloaded artifact, or
accept the artifact's own claims as authority. SHA-256 verifies byte integrity,
not producer identity: a cross-job consumer must authenticate the producer/run
through its workflow artifact provenance before supplying this context.

Before any network call the reporter enforces a 1 MiB default artifact ceiling,
strict schema, digest, repository/PR/run/head binding, matching trusted decision,
and matching event/worktree head. Fork, missing token and read-only contexts
never call the client. A fresh remote PR head is checked immediately before POST.
GitHub provides no atomic compare-and-post operation here: `commit_id` always
binds the submitted review to the analyzed SHA if a push races that check.

Reviews use `event: COMMENT`, never APPROVE or REQUEST_CHANGES. The summary
contains the local PASS/BLOCK/INDETERMINATE result. More than 50 inline comments
or a serialized payload over 60,000 UTF-8 bytes falls back to the complete local
summary rather than posting a partial report. GET/POST have a 15-second timeout,
reject redirects, and are never retried. Missing permissions, 401/403, network,
schema and local-summary-write failures produce bounded diagnostics without
exposing response bodies or changing the supplied gate decision. Publication
outcomes are separate from CI exit codes.

All tests use injected clients or mocked fetch; no live credentials or GitHub
writes are involved. Public GitHub REST is the default client; other hosts can
implement `GitHubReviewClient`.

Protocol references: [workflow commands](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands)
and [Create a review for a pull request](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request).

## Acceptance record — 2026-09-26

Executed with the cached pnpm 10.30.3 launcher (no package download required):

```text
pnpm exec vitest run tests/adapters/output/github
  Test Files  2 passed (2)
       Tests  40 passed (40)

pnpm run typecheck       exit 0
pnpm run lint            exit 0 — Checked 122 files, no fixes
pnpm run format:check    exit 0 — Checked 122 files, no fixes
pnpm run build           exit 0
pnpm run test
  Test Files  38 passed (38)
       Tests  995 passed (995)
```

The 15 annotation cases cover all severity levels, five-character escaping,
injection through each property/data field, Chinese/spaced paths, six fallback
anchor shapes, redaction, ordering and sink separation. The 25 PR/client cases
cover payload shape, read-only/Fork/missing credentials, 401/403/500, local/remote
stale heads, four provenance mismatches, digest tampering, strict schema and gate
mismatch, size limits, deletion fallback, redaction, local write failure,
multiline anchors, malformed JSON, head lookup failure and mock REST transport.
Those tests use mocks. See [PR #2 evidence](ci-integration.md) for the separate live review.
