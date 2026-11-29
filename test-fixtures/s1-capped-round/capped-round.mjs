// Normalized offline model of the locked SQL recheck, not a live clock.
export function cappedRound({ due, recorded, available, allowWake, recordAtCap = false }) {
  const rows = new Map(recorded);
  const wakes = [];
  let capacity = available;
  // No-wake rows go first. Only the two bot rungs are dispatched here.
  for (const row of [...due].sort((a, b) => Number(a.target !== null) - Number(b.target !== null))) {
    if (![1, 2].includes(row.rung)) continue;
    const id = JSON.stringify([row.job, row.rung]);
    if (rows.has(id)) continue;
    // The optional policy is proposed; current main leaves a waking
    // candidate pending when strictly out of budget.
    if (row.target !== null && capacity <= 0 && recordAtCap && allowWake) {
      rows.set(id, { ...row, target: null, woken: false });
      continue;
    }
    if (row.target !== null && (capacity <= 0 || !allowWake)) continue;
    const woken = row.target !== null;
    rows.set(id, { ...row, woken });
    if (woken) {
      capacity--;
      wakes.push(row.target);
    }
  }
  return { rows, wakes, used: available - capacity };
}
