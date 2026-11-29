// Offline sprint record from normalized handoff and Friction lines plus
// separately verified merge receipts. No network or live sprint input.
const positive = /^[1-9]\d*$/;
const hash = /^[0-9a-f]{40}$/i;
const repo = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;
const scopes = new Set(["contribution", "fixture"]);
const field = (s) => s.trim();
const sane = (s) => typeof s === "string" && s.length > 0 && s.length <= 240;
const idFor = (r, n) => r.toLowerCase() + "#" + n;

export function sprintDayRecord(lines, mergeReceipts) {
  const byPr = new Map();
  const friction = new Map();
  let ignoredLines = 0;
  for (const line of lines) {
    const [first, ...rest] = line.split("|").map(field);
    if (first.startsWith("Friction:")) {
      const issue = first.slice("Friction:".length).trim();
      const next = rest[0]?.replace(/^Next:\s*/, "");
      if (rest.length !== 1 || !rest[0]?.startsWith("Next:") || !sane(issue) || !sane(next)) {
        ignoredLines++;
        continue;
      }
      friction.set(JSON.stringify([issue, next]), { issue, next });
      continue;
    }
    if (first !== "Handoff:" || rest.length > 7) {
      ignoredLines++;
      continue;
    }
    const [repository, number, sha, scope, change, blocker, next] = rest;
    const missing = [
      ["SHA", sha],
      ["change", change],
      ["blocker", blocker],
      ["next actor", next],
    ].filter(([, value]) => !value).map(([name]) => name);
    if (missing.length && repo.test(repository) && positive.test(number)) {
      const issue = "Incomplete handoff " + idFor(repository, number) + ": missing " + missing.join(", ");
      const repair = sane(next) ? next : "handoff author";
      friction.set(JSON.stringify([issue, repair]), { issue, next: repair });
      continue;
    }
    if (!repo.test(repository) || !positive.test(number) || !hash.test(sha) ||
        !scopes.has(scope) || ![change, blocker, next].every(sane)) {
      ignoredLines++;
      continue;
    }
    const id = idFor(repository, number);
    const older = byPr.get(id);
    byPr.set(id, { id, sha: sha.toLowerCase(), scope, change, blocker, next,
      classificationConflict: Boolean(older && (older.classificationConflict || older.scope !== scope)) });
  }
  const landed = [];
  const handoffs = [];
  for (const item of byPr.values()) {
    const status = item.classificationConflict ? "scope conflict"
      : item.scope === "fixture" ? "fixture only" : "awaiting verified merge";
    const merged = status === "awaiting verified merge" && mergeReceipts.some((r) =>
      idFor(r.repo, r.number) === item.id && r.head?.toLowerCase() === item.sha &&
      r.merged === true && r.scope === "contribution" &&
      typeof r.mergeSha === "string" && hash.test(r.mergeSha));
    if (merged) landed.push({ ...item, status: "landed" });
    else handoffs.push({ ...item, status });
  }
  return { landed, handoffs, friction: [...friction.values()], ignoredLines };
}
