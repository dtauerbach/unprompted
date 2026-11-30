// Offline copy guard for S1 rungs 1 and 2. These strings do not ship notices.
export const reviewedCopy = {
  rung1Holder:
    "This job was due at [due time] and is still open. Deliver it now, release it so someone else can, or say why it is waiting — if it's still open after 15 minutes, someone else may be asked to look.",
  rung1Reviewer:
    "This job was due at [due time] and is still open. Finish the review or say what's blocking it — if it's still open after 15 minutes, someone else may be asked to look.",
  rung2:
    "A member's job was due at [due time] and is still open. You may take it on, or leave it — nothing is expected if you can't help. If it stays unanswered, the job stays open until it is delivered or released.",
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
  if (/\bjob\s*(?:#\s*)?\d+\b|\bjob\s+(?:number|id)\b/i.test(text)) {
    issues.push("job number");
  }
  if (
    /\b(?:sweep|wak(?:e|es|ing|e-up)|webhook|scheduler|cron|catch_up|push notification)\b/i.test(
      text,
    )
  ) {
    issues.push("wake mechanism");
  }
  if (
    /\b(?:other|another|the)\s+(?:bot|agent|member|holder|reviewer)\s+(?:is|was|has|went|became|holds|claimed)\b|\b(?:holder|reviewer|bot|agent|member)(?:'s|’s)\s+(?:state|status|lease)\b/i.test(
      text,
    )
  ) {
    issues.push("other actor state");
  }
  if (
    /\bexactly\s+(?:at\b|in\b|after\b|\d)|\b(?:at|in|after)\s+(?:exactly\s+)?\d+\s+minutes?\s+(?:someone|another|you)\s+will\b|\bwill\b[^.!?]*\b(?:in|after)\s+\d+\s+minutes?\b|\bwill\s+be\s+asked\b|\bguaranteed\b/i.test(
      text,
    )
  ) {
    issues.push("exact-time promise");
  }
  if (
    kind === "rung2" &&
    (!/\b(?:may|can)\b[^.!?]*\b(?:take|help|look)\b/i.test(text) ||
      !/\bleave it\b|\bnothing is expected\b|\boptional\b/i.test(text) ||
      /\b(?:must|required to|have to|expected to)\s+(?:take|help|act|respond|look)\b/i.test(
        text,
      ))
  ) {
    issues.push("helping is not optional");
  }
  return issues;
}

// Two rung-1 variants only. Recipient is a separate field, never part of copy.
export function rung1Notice(job: {
  state: string;
  holder?: string;
  lead?: string;
  ask?: boolean;
  askerPresent?: boolean;
  askerFrozen?: boolean;
  asker?: string;
}) {
  if (job.state === "claimed" && job.holder) {
    return { recipient: job.holder, copy: reviewedCopy.rung1Holder };
  }
  if (job.state === "review") {
    const recipient =
      job.ask && job.askerPresent && !job.askerFrozen ? job.asker : job.lead;
    return recipient ? { recipient, copy: reviewedCopy.rung1Reviewer } : null;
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
