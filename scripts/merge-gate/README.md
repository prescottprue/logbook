# Merge gate

Lets PRs from the Mastra Factory merge themselves when the Factory's review
approved them and nothing about them needs a person. Everything else is
untouched: human and Renovate PRs get a passing `merge-gate` status and are
merged by hand as before.

| File | Role |
| --- | --- |
| `.github/workflows/merge-gate.yml` | Triggers; always runs the default branch's copy of this script, never PR code |
| `.github/merge-gate.json` | Policy: who counts as Factory/reviewer/approver, size limits, sensitive paths, destructive SQL patterns |
| `scripts/merge-gate/decide.mjs` | Pure decision logic (unit-tested in `decide.test.mjs`) |
| `scripts/merge-gate/run.mjs` | Fetches PR state, sets the status, labels, comments, toggles auto-merge |

## Decision

For a PR authored by a `factoryAuthors` login from a branch in this repo:

1. `do-not-merge` label → **block** (status `failure`).
2. No verdict from a `reviewerLogins` account, or its `Reviewed head:` isn't the
   current head → **pending**. Any push resets this until the Factory re-reviews.
3. Verdict `request changes` → **block**.
4. Escalation reasons: `needs-human` label, any "Needs a decision" item in the
   verdict, more than `maxChangedLines` lines or `maxChangedFiles` files
   (excluding `sizeExclude`), any `sensitivePaths` hit, destructive SQL added
   under `migrationPaths`, or `maxAutomergesPerDay` already merged today.
   With any reason → **escalate** (status `failure`, add `needs-human`,
   request review from `humanApprovers`) unless a `humanApprovers` account's
   latest decisive review is an approval of the current head → **pass**.
5. Otherwise → **pass**: status `success`, and with `AUTOMERGE_ENABLED=true`
   the gate enables squash auto-merge using `MERGE_GATE_TOKEN`.

A gate-added `needs-human` label stays on later pushes, so once a PR is
escalated it needs a human approval of its final head (or the label removed).

## Setup

- Secret `MERGE_GATE_TOKEN`: fine-grained PAT for this repo with Contents,
  Pull requests and Commit statuses read/write. Must not be `GITHUB_TOKEN`:
  merges made with it don't trigger `deploy.yml`.
- Variable `AUTOMERGE_ENABLED`: unset → shadow mode (status always `success`
  prefixed `[shadow]`, labels and a sticky comment show what it would do).
  `true` → live. Unsetting it is the kill switch: on a Factory PR's next
  event the gate disarms any auto-merge already on it. To stop an
  already-armed PR right away, run the workflow by hand (`workflow_dispatch`
  with its PR number).
- Fail-closed: if today's merge count can't be read, the PR escalates instead
  of passing. A deleted verdict comment, an edited review, or a dismissed
  approval re-runs the gate and revokes a pass.
- `main` ruleset: require status checks `lint · typecheck · test` and
  `merge-gate`; squash-only merges.

## Local check

```sh
npx vitest run scripts/merge-gate
# Evaluate a live PR without writing anything:
DRY_RUN=true PR_NUMBER=101 GITHUB_REPOSITORY=prescottprue/logbook \
  GITHUB_TOKEN=<token> node scripts/merge-gate/run.mjs
```
