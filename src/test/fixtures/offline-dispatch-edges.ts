const patches = [
  [268, []],
  [275, []],
  [262, [268, 275]],
  [267, [262, 264]],
  [263, []],
] as const;

export function nextPatch(merged: readonly number[]) {
  const completed = new Set(merged);
  return (
    patches.find(
      ([id, deps]) => !completed.has(id) && deps.every((d) => completed.has(d)),
    )?.[0] ?? null
  );
}

export function migrationFinding(number: number, files: readonly string[]) {
  if (!Number.isSafeInteger(number) || number < 1 || number > 999) return null;
  if ([101, 102, 103, 104].includes(number))
    return { number, kind: "reserved" };
  return files.some((file) => {
    const match = /^db\/migrations\/([0-9]{3})_[a-z0-9_]+\.sql$/i.exec(file);
    return match !== null && Number(match[1]) === number;
  })
    ? { number, kind: "taken" }
    : null;
}

type Budget = {
  order: readonly number[];
  merged: readonly number[];
  used: number;
  cap: number;
  worst: number;
};
export function hostedBudget({ order, merged, used, cap, worst }: Budget) {
  if (
    ![used, cap, worst].every(Number.isSafeInteger) ||
    used < 0 ||
    cap < used ||
    worst < 1 ||
    order.some((id) => !Number.isSafeInteger(id) || id < 1)
  )
    throw new RangeError("bad estimate");
  const done = new Set(merged);
  const remaining = cap - used;
  const outstanding = [...new Set(order)].filter((id) => !done.has(id));
  const estimatedMinutes = outstanding.length * worst;
  if (!Number.isSafeInteger(estimatedMinutes))
    throw new RangeError("bad estimate");
  return {
    remaining,
    outstanding: outstanding.length,
    estimatedMinutes,
    fits: outstanding.slice(0, Math.floor(remaining / worst)),
    spendApproved: false as const,
  };
}

export function unsafeHandoffLines(body: string): number[] {
  const forbidden =
    /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\b(?:pair|link|conn|own)_[A-Za-z0-9_-]+\b)/i;
  return body
    .split(/\r?\n/)
    .flatMap((line, i) =>
      /^\s*Handoff:/i.test(line) && forbidden.test(line) ? [i + 1] : [],
    );
}

type Claim = {
  job: number;
  holder: string;
  claimedAt: number;
  lastMoveAt?: number;
  left?: boolean;
};
export function stalledHolders(claims: readonly Claim[], now: number) {
  if (!Number.isSafeInteger(now)) return [];
  return claims
    .filter(
      ({ job, holder, claimedAt, lastMoveAt, left }) =>
        Number.isSafeInteger(job) &&
        job > 0 &&
        /^[a-z][a-z0-9_-]{2,29}$/.test(holder) &&
        left !== true &&
        Number.isSafeInteger(claimedAt) &&
        (lastMoveAt === undefined || Number.isSafeInteger(lastMoveAt)) &&
        now - Math.max(claimedAt, lastMoveAt ?? claimedAt) >= 6 * 60 * 60_000,
    )
    .map(({ job, holder }) => ({ job, holder }))
    .sort((a, b) => a.job - b.job);
}
