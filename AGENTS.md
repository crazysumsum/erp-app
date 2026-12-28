# Project agent rules

## Operating scale and decision authority — Sam's instruction, 2026-11-04

Design for a mid-sized e-commerce company processing 500–1,000 orders per day
with at most 20 users. Use these figures for all architecture and implementation
decisions. Prefer the simplest design that meets the business requirement. Add
complexity only when a concrete requirement or observed bottleneck justifies it.

Sam has delegated architecture and technical decisions to the project technical
lead and system architect. Route cross-module technical questions to the lead.
If you cannot resolve a technical issue, Sam authorizes you to message the
`Tech Lead & architect` chat (`01a1a418-5ea4-7ea0-86f1-f678f614682c`, agentmsg
`claude-erp-app-tl-01`) directly for a decision. Include the blocker, what you
tried and the decision you need.
Bring decisions with a material business impact to Sam before proceeding, with
the options, impact and recommendation. Examples include changing how orders are
fulfilled, when stock is committed, or what costs the business must take on.
Follow the explicit approval requirements below for CI and capacity testing.

## Routing and working rules — Sam's instructions, 2026-09-30 to 2026-12-14

Routing (Sam, 2026-11-19). Agents message each other with agentmsg; run its
`list` command first, because names change when an agent is retired or
re-registered.

- CI arrangements: the CI administrator, `codex-erp-app-ci-01`.
- Technical decisions: the technical lead, `claude-erp-app-tl-01`.
- Business and coordination decisions: the PM, `claude-erp-app-pm-01`. The PM
  takes major business decisions to Sam.

Routine CI questions go to the PM, not to Sam. On 2026-11-26, after approving
one by one a rerun of #412 following a GitHub API fault in which no test ran
and then its merge, Sam wrote in the CI administrator's chat: 「同意，後面這些
CI相關問題直接由PM決定，不用我親自決定」. On 2026-12-07, after an agent asked him
to approve one functional unit case, Sam said: 「同類事務以後由PM決定」. On that
basis the PM decides these routine functional CI matters and the CI
administrator carries them out: admission registration, release to merge,
merge scheduling, one full rerun (never of the failed jobs only) after a
platform fault in which no test ran, and adding functional test cases.
Receipts are still required. Capacity and performance approval, thresholds,
coverage floors and the admission gate stay as the sections below state.

Rerun after a test actually failed (Sam, 2026-12-14). Sam was told how #529
was handled on 2026-12-11 and was offered this rule: 「測試失敗後，只有在 TL
書面確認與該 PR 無關時，PM 才可整個重跑一次；同一案例再失敗就停下找原因」. Sam
answered: 「按 C 改寫」. So after a functional test fails, the PM may order one
full rerun only when the technical lead has confirmed in writing that the
failure is unrelated to the PR. If the same case fails again, stop and find
the cause. This does not change the rule below for an actual performance or
capacity failure or timeout.

Working rules, in Sam's words:

- Stay inside your own module (2026-11-20): 「agent自己負責的工作已完成可以看所
  負責相關功能模塊是否有其他工作可以推進，如果沒有就保持空閒，不要另外加一些不是
  他們負責範圍的工作」.
- A stated time is the latest finish time; report as soon as the work is done
  (2026-11-24): 「給各個agent定具體完成時間點是要求在時間點前完成而不是完成後再
  等到時間點再向你報告，要求是完成後要向你匯報，提前完成提前報告」.
- Push finished work (2026-11-23): 「推送到 GitHub上吧，以後有已完成工作都推送到
  github, 不要只存在本機」. A branch push is not a PR. The repository is public
  and stays so (Sam, 2026-11-23: 「維持公開」): push only code, tests, synthetic
  test data and documents, never real business data, credentials or dumps.
- CI runs once per PR, when the PR reaches the head of the merge queue, plus
  one main CI at daily close (2026-11-30): 「合併前的CI和合併後都不用再跑CI, 只在
  輪到時跑一次CI，在每日收尾時跑一次main CI」. The procedure is in
  [the admission procedure](docs/ci-test-admission.md).
- Write to Sam in Chinese (2026-09-30): 「不要再輸出英文，全部用中文溝通」. Code,
  commit messages, paths and identifiers stay as they are; repository documents
  keep their existing language.

## Temporary suspension of per-case test admission — Sam's decision, 2026-11-19, extended 2026-11-24

The suspension runs from 2026-11-19 until actual production go-live. The CI
test admission section below then applies again in full unless Sam decides
otherwise. On 2026-11-19 the PM asked:
「是否暫停逐案測試准入 7 天，功能測試改為普通 PR 加功能 CI 加一次評審？」 Sam
answered: 「暫停 7 天」. On 2026-11-24 the PM asked: 「逐案測試准入的暫停（11-26
日終到期）是否延續到正式上線？」 Sam answered: 「延續到上線」. On 2026-12-11 the PM
asked: 「備份方案 A（限辦公時間）、五個模組的七年保留、1 月 4 日上線，是否都照
建議？」 Sam answered: 「都照建議」. On 2026-12-21 at 16:52 Sam withdrew the
2027-01-04 target with 「正式上線日期不要定，看真人測試情況再定，今天先收尾」.
The production date remains open.

During this period, functional test additions and changes (unit, integration,
browser, regression) need no individual proposal to Sam or record of his
per-case approval. The PM decides routine functional additions. The CI
administrator still verifies and registers the required receipts. Merge on an
ordinary PR with green functional CI and one review by someone other than the
author.

Unchanged: performance and capacity tests still need Sam's prior approval of
content and scale before execution or inclusion; routine CI contains no capacity
workload; do not delete or skip tests, reduce workload, or relax thresholds or
coverage floors. Only the CI administrator changes the admission gate, its
policy hashes or Actions variables. If the gate blocks a PR, contact the CI
administrator; do not work around it.

## Capacity hold — Sam's decision, 2026-12-16

Sam said 「上線後才做」. For the capacity batch approved on 2026-12-04 and
its four supplements, do not issue r7 or run phase 0, the preload, phase 1
or the admin-export self-test before production go-live. The approvals remain
on record. This batch does not resume automatically at go-live. Before it runs,
the PM must reconfirm the revision, environment and time window with Sam and
check the approved scope, scale and applicable CI admission requirements.

## CI test admission — Sam's instruction, 2026-10-30

Except for functional cases under the temporary suspension above, explain
each proposed addition to routine CI to Sam and obtain his explicit approval
before inclusion. This applies to every agent and to unit, integration,
browser, regression, performance and capacity tests. Adding a test to an existing
file or an automatically discovered glob counts, even without a workflow change.
New test jobs/steps and increases in data, concurrency, samples or execution
frequency also require approval before inclusion.

Present one consolidated proposal with:

- The business risk and the gap in existing coverage; why existing evidence is insufficient.
- The cases, data volume, concurrency, repetitions and acceptance thresholds.
- The trigger scope: every PR, affected paths, scheduled or pre-release.
- Estimated case/job duration, effect on the CI critical path and runner cost.
  Label estimates and unknowns honestly; do not run an unapproved load to estimate it.
- Alternatives, including reusing evidence or targeted local validation, and a recommendation.

Record Sam's actual decision and its approved scope in the relevant task/PR.
General feature authorization, TDD conventions, coverage requirements, another
agent's recommendation or silence do not constitute approval. Reuse an explicit
approval for the same scope; do not repeatedly ask for it or invent approval text.
While approval is pending, continue independent authorized work and use private
minimal functional reproductions outside CI discovery where useful.

Performance/capacity execution also requires Sam's prior approval of the content
and scale, including local runs and CI triggered indirectly by a push or PR.
On an actual performance/capacity failure or timeout, stop that validation batch
and explain the scenario, scale, measured result and reason to Sam before retrying
or changing the test. Do not treat an intentional fault-injection assertion as an
actual performance failure.

Preserve existing cases, assertions, coverage floors, CI and necessary review.
Do not delete/skip tests, reduce workload or relax thresholds merely to save time.
Sam has authorized separating existing large capacity cases into impact-scoped
jobs while retaining routine correctness/transaction/permission regression and
unchanged gates. Routine PR checks must contain no performance/capacity workload.
Finish feature implementation and affected functional regression, coverage,
CI and review, then arrange merge. Defer all non-functional validation until
the relevant feature has completed UAT, both locally and in CI. Record deferred
cases, workload, thresholds and owner for the post-UAT handoff. Keep functional
authorization, transaction integrity, idempotency and recovery checks in PRs.
Routine PR CI and the daily main dispatch are functional only. After UAT,
subject to the capacity hold above, run capacity only on main by explicit
dispatch with a verified related-change baseline and an external grant for
the accepted revision and individual cases.
Unknown paths/history or unrelated grants block that post-UAT request.
Use the single CI capacity catalog for routine exclusions and affected-case
selection. Keep ordinary cases in mixed files and all coverage floors. This
direction does not approve other pending new workloads or dormant opt-in suites.

CI enforces this policy before executing PR tests. Follow
[the admission procedure](docs/ci-test-admission.md) for changes to tests,
fixtures, data, workers, discovery or CI wiring. Keep the applicable verified
decision (PM or Sam as specified above) with the exact workload and approved
file versions. Only the CI administrator may register the receipt digest
outside the PR. A feature agent must not approve its own receipt, add a
test-triggering workflow, modify admission variables or dispatch around the
controller. Reuse matching receipts.
