// Budget-only dry run. This only classifies proposed steps; it runs none.
export function dryRunBudget(steps, { used, cap }) {
  if (
    !Number.isSafeInteger(used) ||
    !Number.isSafeInteger(cap) ||
    used < 0 ||
    used > cap
  )
    throw new RangeError("invalid budget");
  const planned = [];
  const friction = [];
  let projected = used;
  for (const { name, minutes } of steps) {
    const reason =
      !Number.isSafeInteger(minutes) || minutes < 0
        ? "runner-minute estimate missing or invalid"
        : projected + minutes > cap
          ? "runner-minute cap would be exceeded"
          : null;
    if (reason) {
      friction.push({
        kind: "runner-budget",
        step: name,
        reason,
        nextActor: "person",
      });
      break;
    }
    planned.push({ name, minutes });
    projected += minutes;
  }
  return { planned, friction, projected, cap, landed: [] };
}
