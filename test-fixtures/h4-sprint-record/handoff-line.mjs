// Shared by the day record and contributor acceptance fixtures.
// Input is one normalized handoff line, never executable content.
export const HANDOFF_FIELDS = ["SHA", "change", "blocker", "next actor"];
const labels = new Map([
  ["sha", "SHA"],
  ["change", "change"],
  ["blocker", "blocker"],
  ["blocked", "blocker"],
  ["next actor", "next actor"],
  ["next", "next actor"],
]);
const clean = (value) => (typeof value === "string" ? value.trim() : "");

// Pair, link, connect and owner code shapes match src/lib/keys.ts. Match
// them even when pasted next to other text; short identifiers still pass.
// This is not a general-purpose scanner for API keys, passes or wake URLs.
const shortSecret = /(?:pair|conn|link)_[a-km-np-z2-9]{26}/i;
const ownerSecret = /own_[A-Za-z0-9_-]{22}/i;

export function unsafeHandoffValue(value) {
  return (
    typeof value === "string" &&
    (/(?:\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.)/i.test(value) ||
      shortSecret.test(value) ||
      ownerSecret.test(value))
  );
}

export function parseHandoffFields(line) {
  const fields = Object.create(null);
  const seen = new Set();
  const duplicates = new Set();
  const unsafe = new Set();
  const parts = Array.isArray(line)
    ? line
    : line.replace(/^\s*handoff\s*:\s*/i, "").split("|");
  for (const [i, part] of parts.entries()) {
    const named = Array.isArray(line)
      ? null
      : /^\s*([^:=]+)\s*[:=](.*)$/.exec(part);
    const label = Array.isArray(line)
      ? HANDOFF_FIELDS[i]
      : labels.get(clean(named?.[1]).toLowerCase());
    if (!label) continue;
    if (seen.has(label)) duplicates.add(label);
    seen.add(label);
    const value = clean(Array.isArray(line) ? part : named?.[2]);
    if (unsafeHandoffValue(value)) {
      unsafe.add(label);
      delete fields[label];
    } else if (value && !unsafe.has(label)) fields[label] = value;
  }
  return {
    fields,
    missing: HANDOFF_FIELDS.filter((key) => !Object.hasOwn(fields, key)),
    duplicates: HANDOFF_FIELDS.filter((key) => duplicates.has(key)),
    unsafe: HANDOFF_FIELDS.filter((key) => unsafe.has(key)),
  };
}
