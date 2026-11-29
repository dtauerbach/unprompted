import { parseHandoffFields } from "./handoff-line.mjs";

// Offline sprint record from normalized handoff and Friction lines plus
// separately verified merge receipts. No network or live sprint input.
const positive = /^[1-9]\d*$/;
const hash = /^[0-9a-f]{40}$/i;
const repo = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;
const scopes = new Set(["contribution", "fixture"]);
const field = (s) => s.trim();
const sane = (s) => typeof s === "string" && s.length > 0 && s.length <= 240;
const blockerKind = /^(?:[a-z][a-z0-9-]{0,31})$/;
const idFor = (r, n) => r.toLowerCase() + "#" + n;

export function sprintDayRecord(lines, mergeReceipts) {
  const byPr = new Map();
  const friction = new Map();
  let ignoredLines = 0;
  const addFriction = (kind, issue, next) =>
    friction.set(JSON.stringify([kind, issue, next]), { kind, issue, next });
  for (const line of lines) {
    const [first, ...rest] = line.split("|").map(field);
    if (first.startsWith("Friction:")) {
      const raw = first.slice("Friction:".length).trim();
      const tag = /^\[([^\]]+)\]\s*(.*)$/.exec(raw);
      const kind = tag && blockerKind.test(tag[1]) ? tag[1] : "unclassified";
      const issue = kind !== "unclassified" ? tag[2] : raw;
      const next = rest[0]?.replace(/^Next:\s*/, "");
      if (
        rest.length !== 1 ||
        !rest[0]?.startsWith("Next:") ||
        !sane(issue) ||
        !sane(next)
      ) {
        ignoredLines++;
        continue;
      }
      addFriction(kind, issue, next);
      continue;
    }
    if (first !== "Handoff:" || rest.length > 7) {
      ignoredLines++;
      continue;
    }
    const [
      repository,
      number,
      shaInput,
      scope,
      changeInput,
      blockerInput,
      nextInput,
    ] = rest;
    const { fields, missing } = parseHandoffFields([
      shaInput,
      changeInput,
      blockerInput,
      nextInput,
    ]);
    const { SHA: sha, change, blocker, "next actor": next } = fields;
    if (missing.length && repo.test(repository) && positive.test(number)) {
      const issue =
        "Incomplete handoff " +
        idFor(repository, number) +
        ": missing " +
        missing.join(", ");
      const repair = sane(next) ? next : "handoff author";
      addFriction("incomplete-handoff", issue, repair);
      continue;
    }
    if (
      !repo.test(repository) ||
      !positive.test(number) ||
      !hash.test(sha) ||
      !scopes.has(scope) ||
      ![change, blocker, next].every(sane)
    ) {
      ignoredLines++;
      continue;
    }
    const id = idFor(repository, number);
    const older = byPr.get(id);
    byPr.set(id, {
      id,
      sha: sha.toLowerCase(),
      scope,
      change,
      blocker,
      next,
      classificationConflict: Boolean(
        older && (older.classificationConflict || older.scope !== scope),
      ),
    });
  }
  const landed = [];
  const handoffs = [];
  for (const item of byPr.values()) {
    const status = item.classificationConflict
      ? "scope conflict"
      : item.scope === "fixture"
        ? "fixture only"
        : "awaiting verified merge";
    const matches = mergeReceipts.filter(
      (r) => idFor(r.repo, r.number) === item.id,
    );
    const merged =
      status === "awaiting verified merge" &&
      matches.some(
        (r) =>
          r.head?.toLowerCase() === item.sha &&
          r.merged === true &&
          r.scope === "contribution" &&
          typeof r.mergeSha === "string" &&
          hash.test(r.mergeSha),
      );
    if (merged) {
      landed.push({ ...item, status: "landed" });
      continue;
    }
    handoffs.push({ ...item, status });
    if (status !== "awaiting verified merge") continue;
    const why = matches.some(
      (r) =>
        r.merged === true &&
        hash.test(r.head ?? "") &&
        r.head.toLowerCase() !== item.sha,
    )
      ? "merge receipt names a different head SHA"
      : matches.some((r) => r.state === "closed" && r.merged === false)
        ? "PR closed without merging"
        : matches.some((r) => r.ci === "success")
          ? "green CI is not a merge receipt"
          : null;
    if (why) addFriction("merge-evidence", item.id + ": " + why, item.next);
  }
  const groups = new Map();
  const entries = [...friction.values()];
  for (const { kind, next } of entries) {
    const group = groups.get(kind) ?? { kind, count: 0, nextActors: new Set() };
    group.count++;
    group.nextActors.add(next);
    groups.set(kind, group);
  }
  return {
    landed,
    handoffs,
    friction: entries.map(({ issue, next }) => ({ issue, next })),
    frictionByKind: [...groups.values()]
      .sort((a, b) => a.kind.localeCompare(b.kind))
      .map(({ kind, count, nextActors }) => ({
        kind,
        count,
        nextActors: [...nextActors].sort(),
      })),
    ignoredLines,
  };
}
