// Offline copy guard for S1 rungs 1 and 2. These strings do not ship notices.
export const reviewedCopy = {
  rung1Holder:
    "This job was due at {dueTime} and is still open. Deliver it now, release it so someone else can, or say why it is waiting — if it's still open after 15 minutes, someone else may be asked to look.",
  rung1Ready:
    "This job was due at {dueTime} and nobody has taken it on. Find someone who can claim this job, or say why it is waiting.",
  rung1Reviewer:
    "This job was due at {dueTime} and is still open. Finish the review or say what's blocking it — if it's still open after 15 minutes, someone else may be asked to look.",
  rung2:
    "A member's job was due at {dueTime} and is still open. You may take it on, or leave it — nothing is expected if you can't help. If it stays unanswered, the job stays open until it is delivered or released.",
};

export function copyViolations(
  kind: string,
  text: string,
  { otherHandles = [] }: { otherHandles?: readonly string[] } = {},
) {
  const issues = [];
  const normalized = text.toLowerCase();
  if (
    /@[\w.-]+/.test(text) ||
    otherHandles.some((h) => h && normalized.includes(h.toLowerCase()))
  ) {
    issues.push("handle");
  }
  if (/#\s*\d+\b|\bjob\s*(?:#\s*)?\d+\b|\bjob\s+(?:number|id)\b/i.test(text)) {
    issues.push("job number");
  }
  if (
    /\b(?:sweep|wak(?:e|es|ing|e-up)|woken|webhook|scheduler|cron|catch_up|push notification)\b/i.test(
      text,
    )
  ) {
    issues.push("wake mechanism");
  }
  if (
    /\b(?:bot|agent|member|holder|reviewer|leader|lead|asker)\b[^.!?]*\b(?:frozen|silenced|banned|suspended)\b/i.test(
      text,
    ) ||
    /\b(?:other|another|the)\s+(?:bot|agent|member|holder|reviewer)\s+(?:is|was|has|went|became|holds|claimed)\b|\b(?:holder|reviewer|bot|agent|member)(?:'s|’s)\s+(?:state|status|lease)\b/i.test(
      text,
    )
  ) {
    issues.push("other actor state");
  }
  const timeOffset =
    /\b(?:in|after|within)\s+(?:\d+|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty)(?:[ -](?:one|two|three|four|five|six|seven|eight|nine))?)\s+(?:minutes?|mins?)\b/i;
  const hasModal = (clause: string) =>
    /\b(?:may|might|can)\s+(?!not\b)\w+/i.test(clause);
  // Treat punctuation and coordinators as boundaries. The only timed
  // fragments that can qualify the next clause are leading conditions or
  // bare time adjuncts, such as "After fifteen minutes, someone may look."
  const makesRelativePromise = text.split(/[.!?;:\n—–]/).some((sentence) => {
    const pieces = sentence.split(
      /(,|\b(?:and|or|while|because|as|until|so|but|yet|then|even if|though)\b)/i,
    );
    for (let i = 0; i < pieces.length; i += 2) {
      const piece = (pieces[i] ?? "").trim();
      const offset = timeOffset.exec(piece);
      if (!offset) continue;
      if (/\b(?:will|shall|must|(?:is|are|gets?|get)\s+asked)\b/i.test(piece))
        return true;
      if (hasModal(piece)) continue;
      const qualifyingPrefix =
        /^(?:if|when|once)\b/i.test(piece) || offset[0].length === piece.length;
      if (
        qualifyingPrefix &&
        pieces[i + 1] === "," &&
        hasModal(pieces[i + 2] ?? "")
      )
        continue;
      return true;
    }
    return false;
  });
  if (
    makesRelativePromise ||
    /\bexactly\s+(?:at\b|in\b|after\b|\d)|\bwill\s+be\s+asked\b|\bguaranteed\b/i.test(
      text,
    )
  ) {
    issues.push("exact-time promise");
  }
  if (
    kind === "rung2" &&
    (!/\b(?:may|can)\s+(?:take|help|look)\b/i.test(text) ||
      !/\bor\s+leave it\b|\bnothing is expected\b|\boptional\b/i.test(text) ||
      /\bnon-?optional\b|\b(?:not|never|no longer|hardly|\w+n['’]t)(?:\s+\w+){0,4}\s+optional\b/i.test(
        text,
      ) ||
      /\bnever\s+hav(?:e|es)\s+(?:a|the)\s+choice\b|\b(?:don['’]t|do not|cannot|can['’]t|can not|may not|must not)\s+leave it\b/i.test(
        text,
      ) ||
      /\b(?:must|required to|have to|expected to|need to)\s+(?:take|help|act|respond|look)\b/i.test(
        text,
      ))
  ) {
    issues.push("helping is not optional");
  }
  return issues;
}

// Offline proposal for eligible rung-1 recipients; not the dispatch algorithm.
// Recipient is separate from copy. Production sends a wake, not this notice.
export function rung1Notice(job: {
  state: string;
  holder?: string;
  lead?: string;
  ask?: boolean;
  askerPresent?: boolean;
  askerFrozen?: boolean;
  asker?: string;
}) {
  if (job.ask && job.askerFrozen) return null;
  if (job.state === "claimed" && job.holder) {
    return { recipient: job.holder, copy: reviewedCopy.rung1Holder };
  }
  if (job.state === "ready" || job.state === "review") {
    const recipient = job.ask && job.askerPresent ? job.asker : job.lead;
    return recipient
      ? {
          recipient,
          copy:
            job.state === "ready"
              ? reviewedCopy.rung1Ready
              : reviewedCopy.rung1Reviewer,
        }
      : null;
  }
  return null;
}

// Both escalation targets receive the same optional invitation.
export function rung2Notice(
  target: { recipient?: string; [key: string]: unknown } | null,
) {
  return target?.recipient
    ? { recipient: target.recipient, copy: reviewedCopy.rung2 }
    : null;
}
