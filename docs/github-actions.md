# GitHub Actions gatekeeper template (5.3)

The template is `.github/workflows/ai-gatekeeper.yml`. Commit it together with
the CLI PR routing, `config/ci-review.json`, and lockfile changes. For the first
deployment, these files must already be on the trusted base branch: the workflow
deliberately builds the base version of aigit, never the PR's proposed tool code.
This is a template for repositories containing the aigit source/build layout.
For other repositories, provision a separately pinned trusted tool distribution.

## Jobs and permissions

| Job | Runs for | Permissions | Credentials / cache |
| --- | --- | --- | --- |
| review-trusted | Same-repository PR, excluding Dependabot | contents: read | Optional model secret in review step only; trusted pnpm store cache |
| review-readonly | Fork or Dependabot PR | contents: read | No model secret; no shared dependency cache |
| post-review | Trusted non-draft PR with AIGIT_POST_REVIEW=true | contents: read, pull-requests: write | Base script reruns deterministic review and verifies current head |
| publish-sarif | Trusted PR with explicit upload opt-in and a report | contents: read, security-events: write | GitHub-managed token, no checkout or artifact execution |
| gate | Always, after all preceding jobs | none | Restore original review code |

Only `pull_request` is enabled; there is no `pull_request_target` or privileged
`workflow_run` path. Both checkouts use immutable event SHAs, full history and
`persist-credentials: false`. The root checkout is the base tool; `pr-data` is
only input data. Nothing installs dependencies, runs scripts, tests or hooks
from `pr-data`. pnpm is pinned to 10.30.3; installation uses a frozen lockfile and
ignores lifecycle scripts. Node is 22; GitHub-hosted Ubuntu 24.04 jobs have
bounded timeouts. All external actions use full commits verified against their
official repository tags; CodeQL's annotated tag uses the peeled commit SHA.

## Configuration

1. Add this workflow and its trusted tool version to the base branch.
2. Use `.env.example` for local usage. CLI dotenv loading is explicit with
   `node --env-file=.env`; model/policy/budget settings use `--config` JSON.
3. Optional semantic analysis: set repository variable
   `AIGIT_ENABLE_SEMANTIC=true` and secret `OPENAI_API_KEY`. The supplied config
   targets Zhipu GLM-4-Flash; change model/baseURL in trusted JSON for another
   provider. Enable only after approving transmission of PR code to that provider.
4. Optional Code Scanning: enable the repository feature/license as applicable,
   then set `AIGIT_UPLOAD_SARIF=true`. This upload job is skipped when disabled. Upload
   permission/feature failures retain the artifact and add a summary explanation.
5. Require **aigit gate** in branch protection. This is the final gate status;
   the review jobs intentionally capture 0/1/2 without stopping artifact upload.

`review --base <sha> --head <sha>` requires the runner's trusted
`GITHUB_EVENT_NAME`, `GITHUB_EVENT_PATH`, and `GITHUB_REPOSITORY`. CLI verifies
the supplied SHAs against the PR event via the 5.1 adapter, then compares Git
objects from merge-base to head. Flags are mutually exclusive with `--staged`.
PR input does not execute worktree contents. Missing history is a hard error.

Fork PRs always skip semantic calls, even if a credential is accidentally present.
Same-repository PRs without a key also skip semantics. Both record
`semantic-skipped` diagnostics and unreviewed semantic Coverage. The CI preset
selects **fail-open for soft degradation**, while deterministic blocking findings
still return 1. Choose fail-closed in trusted JSON if incomplete coverage should
block. Explicitly enabled local staged semantics still treat authentication
failure as hard error 2; that prior contract is unchanged.

## Reports and original exit codes

The exact review command is executed from the trusted root:

```sh
node dist/app/cli/main.js review --base "$BASE_SHA" --head "$HEAD_SHA" \
  --cwd pr-data --config config/ci-review.json --format sarif \
  > "$RUNNER_TEMP/aigit-report.sarif"
```

Event values enter through environment variables and quoted arguments, not
interpolated shell programs. Only SARIF goes to the file; diagnostics go to
stderr. `$?` is captured immediately and written to the step output. Codes other
than 0/1/2 become 2. Artifacts run under `always()` and live for seven days; names
include run ID and attempt, so publication consumes only this run's report.

The optional publisher supplies the analyzed head SHA and `refs/pull/N/head`
explicitly, avoiding the runner's synthetic merge SHA. It does not execute any
downloaded code. Upload failures cannot turn a blocked gate into a pass. The final
job waits for publication, restores the captured code, and treats missing outputs,
failed setup or cancelled review jobs as 2. Workflow cancellation can stop jobs
before final execution; GitHub retains a cancelled status, never a successful gate.
This template emits SARIF plus Job Summary; PR Review posting remains an explicit
5.2 reporter integration, with no `pull-requests: write` permission in this template.

## Validation scope

Offline tests parse actual YAML, assert pinned actions/permissions/secrets/cache
boundaries, and execute the actual YAML Bash capture/restore scripts with simulated
0/1/2/7 results and failed/cancelled setup. PR CLI tests build temporary Git
repositories, disable all model networking, validate emitted SARIF against the
local 2.1.0 schema and check fork/missing-key/fail-open/fail-closed/error paths.

[Same-repository runs](ci-integration.md) verified review posting and SARIF import. A real Fork PR remains pending. Deployment owners should
record event, base/head SHA, effective permissions, final code, artifact identity
and Code Scanning import outcome when running those platform checks.

References: [GitHub workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)
and [pinned SARIF action inputs](https://github.com/github/codeql-action/blob/2892aa5e19bbd11bc0cff5427e3b750a04d9e3c2/upload-sarif/action.yml).

## Offline acceptance — 2026-09-27

Commands were run with the cached pnpm 10.30.3 launcher:

```text
pnpm exec vitest run tests/ci/workflow-template.test.ts
  Test Files  1 passed (1)
       Tests  15 passed (15)

pnpm exec vitest run tests/app/cli/review-pr.integration.test.ts tests/ci/workflow-template.test.ts
  Test Files  2 passed (2)
       Tests  22 passed (22)

pnpm run lint          exit 0 — 125 files, no warnings or fixes
pnpm run format:check  exit 0 — 125 files, no fixes
pnpm run typecheck     exit 0
pnpm run build         exit 0
pnpm run test
  Test Files  40 passed (40)
       Tests  1017 passed (1017)
```

The first format check found an indentation-only test change; it was formatted
before the successful final checks. Automated tests made no real provider or
GitHub API requests. Current platform evidence is recorded in [release notes](release.md).
