# Customer CSV monthly review (decision 3B, 2026-12-17)

Sam accepted option B via PM. Only preview is enabled. HD-002 still applies.
Run `node server/scripts/previewCustomerFileRetention.js --monthly-review`
from the repository root with the configured read-only database access. The
no-argument command still returns the file list. Neither form reads file
contents, grants approval, changes storage state or schedules deletion.

The review month uses Hong Kong time. Compare the SHA-256 of the ordered
month and candidate list when rechecking a batch. A different digest requires
fresh review. This digest identifies metadata only. It cannot verify file
contents, legal holds, signers, or whether a batch was already executed.

- Import source and result files must be active, from a terminal job without
  a lease and at least max(365, configured retention days) days past completion.
- Export files must be active, completed, past the stored download deadline
  and at least 365 days past completion. Download rules are unchanged.
- Keep job and row evidence, audit, customer records, attachments and backups.
  A hold on any customer in a file covers the whole file and related copies.

Physical deletion is blocked pending written Legal/Compliance confirmation,
Sam naming the retention owner and deputy, and separate authorization for the
designated execution account. The future tool must enforce one signed batch
per month, invalidate it on new holds, recheck each file and its hash, stop on
uncertainty and record the outcome. A hold requires written release before
reassessment. No such tool or permission is included here.
