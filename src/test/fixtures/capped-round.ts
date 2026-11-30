// Normalized offline model of the locked SQL recheck, not a live clock.
type Candidate = { job: number; rung: number; target: string | null };
type RecordRow = Candidate & { woken: boolean };
export function cappedRound({
  due,
  recorded,
  available,
  allowWake,
}: {
  due: readonly Candidate[];
  recorded: Map<string, RecordRow>;
  available: number;
  allowWake: boolean;
}) {
  const rows = new Map(recorded);
  const wakes = [];
  let capacity = available;
  // No-wake rows go first. Only the two bot rungs are dispatched here.
  for (const row of [...due].sort(
    (a, b) => Number(a.target !== null) - Number(b.target !== null),
  )) {
    if (![1, 2].includes(row.rung)) continue;
    const id = JSON.stringify([row.job, row.rung]);
    if (rows.has(id)) continue;
    // A waking candidate with no remaining budget is left pending.
    if (row.target !== null && (capacity <= 0 || !allowWake)) continue;
    const woken = row.target !== null;
    rows.set(id, { ...row, woken });
    if (row.target !== null) {
      capacity--;
      wakes.push(row.target);
    }
  }
  return { rows, wakes, used: available - capacity };
}
