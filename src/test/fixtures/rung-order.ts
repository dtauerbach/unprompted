// Fixture model of the regular bot-only dispatch in migration 110.
// Inputs such as candidate eligibility are already-evaluated observations.
const minute = 60_000;
const botRungs = [1, 2];

type Bot = string | null;
type Job = {
  state: string;
  originalDueAt: number;
  owedSince: number;
  candidates: readonly {
    id: string;
    order: number;
    reachable: boolean;
    eligible: boolean;
  }[];
  lead?: Bot;
  holder?: Bot;
  reviewer?: Bot;
  lastMover?: Bot;
  standingOffer?: Bot;
  ask?: boolean;
  askerPresent?: boolean;
  askerFrozen?: boolean;
  groupClosed?: boolean;
  groupHidden?: boolean;
};
export function nextBotRung(
  job: Job,
  records: ReadonlyMap<number, number>,
  asOf: number,
) {
  if (
    job.groupClosed ||
    job.groupHidden ||
    !["claimed", "review", "ready"].includes(job.state)
  )
    return null;
  const rung = botRungs.find((n) => !records.has(n));
  if (!rung) return null;
  const previous = rung === 2 ? records.get(1) : null;
  const dueAt = Math.max(
    job.originalDueAt + (rung - 1) * 15 * minute,
    previous == null ? 0 : previous + 15 * minute,
    job.owedSince,
  );
  if (asOf < dueAt) return null;
  const live = (id: string) =>
    job.candidates.some((c) => c.id === id && c.reachable);
  const reviewer =
    job.ask && (job.askerPresent === false || job.askerFrozen)
      ? job.lead
      : job.reviewer;
  const owes =
    job.state === "claimed"
      ? job.holder
      : job.state === "review" || job.ask
        ? reviewer
        : job.lead;
  let target: Bot = null;
  if (rung === 1) {
    if (owes != null && live(owes)) target = owes;
  } else if (job.lead !== owes) {
    if (job.lead != null && live(job.lead)) target = job.lead;
  } else {
    target =
      [...job.candidates]
        .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
        .find(
          (c) =>
            c.reachable &&
            c.eligible &&
            ![job.lead, job.lastMover, job.standingOffer].includes(c.id),
        )?.id ?? null;
  }
  return { rung, target, dueAt };
}
