// Offline advisory check; this does not reserve a number or read a board.
const alwaysReserved = [101, 102, 103, 104];
function migrationNumber(file) {
  const base = file.split("/").at(-1);
  const match = /^([0-9]{3})_[a-z0-9_]+\.sql$/i.exec(base);
  return match ? Number(match[1]) : null;
}

export function checkMigrationClaim({
  file,
  claimant,
  existing,
  claims,
  floor,
  reserved = [],
}) {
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
