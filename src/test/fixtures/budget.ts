// Budget-only dry run. This only classifies proposed steps; it runs none.
type Step = { name: string; minutes?: number };
export function dryRunBudget(
  steps: readonly Step[],
  { used, cap }: { used: number; cap: number },
) {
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
      typeof minutes !== "number" ||
      !Number.isSafeInteger(minutes) ||
      minutes < 0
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
    if (minutes === undefined) throw new Error("unreachable estimate");
    planned.push({ name, minutes });
    projected += minutes;
  }
  return { planned, friction, projected, cap, landed: [] };
}

export function dryRunFromUsageLine(steps: readonly Step[], pasted: unknown) {
  const candidates =
    typeof pasted === "string"
      ? pasted.split(/\r?\n/).filter((line) => /^\s*H4 usage\b/i.test(line))
      : [];
  const text = candidates.length === 1 ? (candidates[0] ?? "") : "";
  const match =
    /^\s*H4 usage(?:\s*\([0-9]+\))?:\s*([0-9]+)\s*\/\s*([0-9]+)\s+runner-min(?=$|[,.\s])/i.exec(
      text,
    );
  const used = match ? Number(match[1]) : null;
  const cap = match ? Number(match[2]) : null;
  const reason =
    candidates.length === 0
      ? "H4 usage line missing"
      : !match ||
          used === null ||
          cap === null ||
          !Number.isSafeInteger(used) ||
          !Number.isSafeInteger(cap)
        ? "H4 usage line malformed or ambiguous"
        : used > cap
          ? "H4 usage already exceeds approved cap"
          : null;
  if (reason)
    return {
      planned: [],
      landed: [],
      projected: null,
      cap: null,
      friction: [
        {
          kind: "runner-budget",
          step: "before first step",
          reason,
          nextActor: "person",
        },
      ],
    };
  if (used === null || cap === null) throw new Error("unreachable usage");
  return dryRunBudget(steps, { used, cap });
}
