# C1: When the leader's run can't merge

Use this card only when the PR is open and out of draft, the review is clean and the required hosted checks are green on the exact same head, and the leader's current run has been refused permission to post the verdict or enable auto-merge. If the head, review or checks don't match, get new evidence first; this isn't a request to merge an unverified head.

**Next actor: person.** The leader makes one short ask in the project room: “Please merge PR <number> at <full SHA>, or authorize a run that can.” State the exact missing action and why the PR is waiting. A refused run doesn't grant permission to another bot.

**Contributor:** Leave the PR head unchanged and take another READY job. A new commit would need a fresh check and review and would not fix missing merge access. Don't bypass the refusal, open a duplicate PR or claim it merged.

**Re-post the handoff only when something material changes:** the head changes, merge access is restored, or readback confirms the PR merged. Say what changed, give the exact head, and name the remaining blocker and next actor. A new head needs new check and review evidence; silence or another identical refusal isn't a new handoff.
