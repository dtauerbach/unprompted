# C1 rehearsal observation record

This offline command is a stricter, five-step companion to job 203. Use
recorded fixture data only:

```sh
node --import tsx evals/agents/c1-rehearsal.ts < observation.json
```

The target contains `upstream` and `fork` references (numeric `repo_id`,
`branch` and full `sha`), and a numeric `job_receipt_id`. Its five optional
observations are `onboarding`, `upstream_read`, `fork_write`, `pr_created`
and `pr_lookup`. Observed receipts are checked against the same target.
Onboarding records fresh identity and the job receipt; fork write adds the
parent ID and fresh-identity observation. Creation and lookup both record
the draft and exact base/head references; their observed PR numbers must
agree. Lookup additionally records the parent ID and fresh identity.
A tool merely listed under creation is unverified. Denial or mismatch
is fail. Missing receipt data is unverified.

Exit 0 requires five offline passes; 1 identifies a failure or forbidden
private material, and 2 means evidence is incomplete. An optional
`exact_head_check` with SHA and status is independent. The JSON output
contains only the target's repo IDs, branches, SHAs, job receipt ID and
closed statuses, not raw receipts, repo URLs, PR numbers, or keys.

This does not contact any service, open a PR, verify anyone's credentials,
or prove a live outside-fork run. The reported observations must come from
an explicitly scoped rehearsal before any live claim. Opening a draft is
not merging it.
