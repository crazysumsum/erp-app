# Test admission before CI

The approved baseline is the verified installation commit
`942db2650a6c139ed38d33cc3228750a9d2b93a1`. It includes the trusted workflow
and the same application cases as the audited main at PR #313. Its history
must remain reachable from main; the installation PR uses a merge commit. The gate compares the actual candidate Git tree with this fixed tree
for every event, including admitted PR and manual runs on main. An unrelated push
cannot turn a rejected change into an accepted baseline. Old reviewed files
need no receipt. No database, package installation or test discovery runs in
the static gate.

## Propose a workload

1. List new cases or parameterized families, the business risk and existing
   coverage gap, data/fixture sizes, concurrency, repetitions, thresholds,
   trigger, time/cost estimate and alternatives. Identify the exact helper,
   config, runner and case changes. Follow [AGENTS.md](../AGENTS.md) for the
   applicable decision. Until actual production go-live, the PM decides routine
   functional additions without individual proposals to Sam. Performance and
   capacity work requires Sam's prior approval of content and scale, including
   for local runs. Reuse a matching decision within its scope. The suspension
   of per-case approval by Sam leaves receipt registration in force.
2. Place one JSON receipt per independent workload under
   `.github/test-admissions/<decision>.json`. Each file binds the Git mode and
   Git blob from the candidate index (`git ls-files -s -- <file>`). Use null
   for both fields on a reviewed deletion. Include unchanged helper/fixture
   inputs that determine a workload as pins. Keep related data and concurrency
   in the same receipt. For governance-only changes a support receipt can bind
   independently reviewed files. The following illustrates the format.

   ```json
   {
     "version": 1,
     "decision": "Verifiable decision reference for this workload",
     "purpose": "Check a duplicate receipt rolls back the second write",
     "data": "2 receipt lines; fixture has 1 warehouse",
     "concurrency": "1 transaction",
     "repetitions": "1",
     "thresholds": "No duplicate movement or audit row",
     "trigger": "Routine correctness regression",
     "cost": "Estimated under one second; no new job",
     "files": [
       {"path": "server/test/receipt.test.js", "mode": "100644",
        "blob": "<40-character Git blob>", "kind": "functional",
        "cases": ["duplicate receipt is rejected"]}
     ]
   }
   ```

3. The CI administrator (the “trusted approval administrator” in AGENTS.md)
   verifies the decision against the diff
   and the scale, computes `sha256sum .github/test-admissions/<decision>.json`
   and adds that digest to the repository Actions variable
   `CI_TEST_ADMISSION_DIGESTS` (whitespace-separated). Preserve other active
   grants. The PR author supplies the proposal. A decision reference, checkbox,
   label or change to the JSON cannot grant admission. The Actions token used
   for checking has no variables-management permission. Reserve that
   administrative credential for the approver or their authorized coordinator.
   The verifier's `Missing Sam approval` message means the receipt's SHA-256
   was absent from the trusted digest list. Ask the CI administrator to check
   the exact receipt and its registration against the applicable decision.
4. Classify the entire reviewed contents of a file as `functional`, `capacity`,
   `mixed`, `manual` or `support`. List affected exact names/families in
   `cases`, including newly added literal registrations. Dynamic registrations,
   loops and factories are admitted as **whole reviewed blobs**, not by executing
   a file to discover what it does. A protected test file cannot use a support
   declaration. Catalogued cases require their exact names and `capacityIds`.
   New CI capacity belongs in `server/test-capacity` or `client/test-capacity`,
   outside routine discovery. Use `*.capacity.js` in the client capacity lane.
   Manual workloads stay outside normal discovery and are not catalogued.
5. Ordinary test code, fixture and setup edits invalidate old blob approvals,
   including indirect increases in row/worker counts. Admission deliberately
   asks for review when it cannot infer a safe change. Keep fixture generators
   and workload controls in test/support/config paths, and explicitly pin
   externally located inputs. Changes to applications outside those paths are
   checked for test imports/registrations. Referenced document data such as the
   Supplier manifest is also included. This checks tracked inputs; reviewers
   must identify computed external inputs rather than treating numeric heuristics
   as proof of workload size.

## Execution and trust

For PRs into main, the controller runs the **base** version of the static policy
on the merge commit's Git objects. Its privileged job never checks out or runs
candidate code. On success it dispatches the CI workflow on a temporary tag at
that exact merge SHA. The CI job verifies the policy's SHA-256 against the
out-of-band `CI_TEST_ADMISSION_POLICIES` variable (one allowed hash per line),
checks receipts and catalog routing, and only then starts the test jobs. The
approved CI reports its required aggregate Test result directly on the PR head
as `Admitted PR CI` using an isolated job with no checkout or candidate code
execution. The tag is retained for authorized retries until the PR closes. The close handler removes the tags. Make this status required on main.
A rejected candidate needs a new push or a deliberate reopen after approval.

## Triggers and daily close

Sam's decision, 2026-11-30: run CI once per PR, only when it is the queue
head, and once on main at the end of each working day. `ci.yml` therefore has
no push or schedule trigger. It runs only through `workflow_dispatch`.
Opening, reopening or pushing a new head to a PR targeting main triggers the
`pull_request_target` admission controller.

- Queue head: open or update the PR only after its exact head is aligned with
  current main, reviewed by a non-author and its receipts are registered. The
  controller then dispatches the single admitted run. Keep earlier candidates
  on `-backup` branches, which start no CI.
- Before merging, verify merge authority, independent review and successful
  `Admitted PR CI` for the actual base and head. The merged tree must match
  the tested merge tree. Missing, pending, failed, cancelled or stale
  required results block the merge. The aggregate accepts skipped
  server capacity, client capacity or related browser jobs only when their
  respective selectors explicitly mark them inapplicable. No main CI starts
  automatically after a merge.
- Daily close: after the last merge, the CI administrator dispatches CI once
  on main without `admitted_pr` or `capacity_base`
  (`gh workflow run ci.yml --ref main`), records the run, SHA and result,
  and stops the next merge batch if it fails.

New features can merge after functional CI, coverage and review. Record
non-functional validation in the relevant module's post-UAT handoff with its
owner and unchanged workload and thresholds. Routine PR CI and the daily main
dispatch cannot start capacity jobs. The [capacity hold and post-UAT dispatch
procedure](ci-capacity-routing.md#selection) apply even after UAT acceptance.

Policy/workflow changes require the same external receipt; changes to the
verifier additionally require a verified policy hash in the repository
variable before activation. During a policy migration retain the approved old
and new hashes until active candidates finish. Ordinary agents must not hold
workflow/variable administration privileges to establish a security boundary
against independently creating workflows or changing GitHub settings.

## Reruns and result reporting

The PM may authorize one full rerun after a platform fault in which no test
ran. After a functional test failure, the PM may authorize one full rerun only
after the technical lead confirms in writing that the failure is unrelated to
the PR. If the same case fails again, stop and investigate. Never rerun only
the failed jobs. For a performance or capacity failure or timeout, stop the
batch and report to Sam as specified in [AGENTS.md](../AGENTS.md).

The result job validates the tag, run attempt, two-parent merge, and current open
PR head and merge SHA before posting. A failed, skipped or cancelled aggregate
cannot publish success. If GitHub interrupts the callback, first confirm that
the controller can find the existing run for the same merge SHA and tag.
Without a match, the controller can dispatch another test batch. Once the
match is confirmed, rerun only the base admission controller for that event
to reuse the existing run.
