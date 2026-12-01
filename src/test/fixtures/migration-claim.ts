// Offline advisory check; this does not reserve a number or read a board.
const alwaysReserved = [101, 102, 103, 104];
type Claim = { number: number; claimant: string; file: string };
type Snapshot = {
  claimant: string;
  existing: readonly string[];
  claims: readonly Claim[];
  floor: number;
  reserved?: readonly number[];
};
type Branch = Snapshot & {
  files: readonly string[];
  openDrafts: readonly { draft: string; files: readonly string[] }[];
};
function migrationNumber(file: string) {
  const base = file.split("/").at(-1);
  const match = /^([0-9]{3})_[a-z0-9_]+\.sql$/i.exec(base ?? "");
  return match ? Number(match[1]) : null;
}

export function checkMigrationClaim({
  file,
  claimant,
  existing,
  claims,
  floor,
  reserved = [],
}: Snapshot & { file: string }) {
  const number = migrationNumber(file);
  const excluded = new Set([...alwaysReserved, ...reserved]);
  if (number == null)
    return { file, number, status: "invalid filename", nextFree: null };
  const taken = new Set(existing.map(migrationNumber).filter((n) => n != null));
  const matching = claims.filter((claim) => claim.number === number);
  const status = excluded.has(number)
    ? "reserved"
    : taken.has(number) ||
        matching.length > 1 ||
        matching.some((x) => x.claimant !== claimant || x.file !== file)
      ? "clash"
      : matching.length === 0
        ? "unclaimed"
        : "claimed";
  if (status === "claimed") return { file, number, status, nextFree: null };
  const unavailable = new Set([
    ...taken,
    ...excluded,
    ...claims.map((x) => x.number),
  ]);
  let nextFree = floor;
  while (unavailable.has(nextFree)) nextFree++;
  return { file, number, status, nextFree: nextFree <= 999 ? nextFree : null };
}

// Check a draft's complete new-file set against other open drafts, still offline.
export function checkMigrationBranch({
  files,
  openDrafts,
  ...snapshot
}: Branch) {
  const otherFiles = openDrafts.flatMap(({ draft, files: paths }) =>
    paths.map((file) => ({ draft, file, number: migrationNumber(file) })),
  );
  const reserved = new Set([
    ...alwaysReserved,
    ...(snapshot.reserved ?? []),
    ...snapshot.existing.map(migrationNumber),
    ...snapshot.claims.map((claim) => claim.number),
    ...otherFiles.map(({ number }) => number),
  ]);
  return files.map((file, index) => {
    const check = checkMigrationClaim({ ...snapshot, file });
    if (check.number == null) return check;
    const conflicts = [
      ...files.flatMap((other, pos) =>
        pos !== index && migrationNumber(other) === check.number
          ? [{ draft: "this draft", file: other }]
          : [],
      ),
      ...otherFiles
        .filter(({ number }) => number === check.number)
        .map(({ draft, file: other }) => ({ draft, file: other })),
    ];
    const siblings = new Set(
      files.flatMap((path, pos) =>
        pos === index ? [] : [migrationNumber(path)],
      ),
    );
    const firstFree = () => {
      let next = snapshot.floor;
      while (reserved.has(next) || siblings.has(next)) next++;
      return next <= 999 ? next : null;
    };
    if (!conflicts.length)
      return {
        ...check,
        nextFree: check.nextFree === null ? null : firstFree(),
      };
    return {
      ...check,
      status: "clash",
      conflicts,
      nextFree: firstFree(),
    };
  });
}

export function parseMigrationPlan(line: string) {
  // One complete pasted plan line, never a claim assembled across lines.
  if (/[\r\n\u2028\u2029]/.test(line)) return { errors: [line] };
  const match =
    /^\s*(?:-\s*)?Migrations:\s*claim the number first\s*\(([^)]+)\)\.?\s*$/i.exec(
      line,
    );
  if (!match) return { errors: [line || "missing Migrations line"] };
  const [nextEntry, reserves, claimList, ...extra] = (match[1] ?? "")
    .split(";")
    .map((x) => x.trim());
  const errors = [...extra];
  const next = /^next free ([0-9]{3})$/i.exec(nextEntry ?? "");
  if (!next) errors.push(nextEntry || "missing next free");
  const ranges = /^([0-9]{3})-([0-9]{3}) reserved$/i.exec(reserves ?? "");
  const reserved = new Set(alwaysReserved);
  if (!ranges || Number(ranges[1]) > Number(ranges[2]))
    errors.push(reserves || "missing reserved range");
  else {
    for (let n = Number(ranges[1]); n <= Number(ranges[2]); n++)
      reserved.add(n);
  }
  const claims = new Map<number, string>();
  for (const entry of (claimList ?? "").split(",").map((x) => x.trim())) {
    const m = /^([0-9]{3})\s+(\S.*)$/.exec(entry);
    if (!m) {
      errors.push(entry || "missing claim entry");
      continue;
    }
    const n = Number(m[1]);
    if (claims.has(n)) {
      errors.push(claims.get(n) ?? entry, entry);
      continue;
    }
    claims.set(n, entry);
  }
  const nextFree = next ? Number(next[1]) : null;
  if (nextFree != null && (reserved.has(nextFree) || claims.has(nextFree)))
    errors.push(nextEntry ?? "missing next free");
  return {
    errors: [...new Set(errors)],
    nextFree,
    reserved: [...reserved],
    claims,
  };
}

// Caller supplies the exact claim label, e.g. "#241". Never infers authority
// merely because a migration number happens to appear on the pasted line.
export function checkMigrationPlanClaim({
  file,
  line,
  claimLabel,
  existing = [],
}: {
  file: string;
  line: string;
  claimLabel: string;
  existing?: readonly string[];
}) {
  const plan = parseMigrationPlan(line);
  if (!plan.claims || plan.nextFree == null || plan.errors.length)
    return { file, status: "invalid plan", entries: plan.errors };
  const claims = [...plan.claims].map(([number, entry]) => {
    const matches = entry.replace(/^[0-9]{3}\s+/, "") === claimLabel;
    return {
      number,
      file: matches ? file : entry,
      claimant: matches ? "self" : "other",
    };
  });
  if (
    existing.some((candidate) => migrationNumber(candidate) === plan.nextFree)
  ) {
    return {
      file,
      status: "invalid plan",
      entries: [`next free ${plan.nextFree}`],
    };
  }
  return checkMigrationClaim({
    file,
    claimant: "self",
    existing,
    claims,
    floor: plan.nextFree,
    reserved: plan.reserved,
  });
}
