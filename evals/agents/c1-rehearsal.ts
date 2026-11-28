import { readSync } from "node:fs";
import { z } from "zod";
import { contributorPreflight } from "./contributor-preflight";

type Status = "pass" | "fail" | "unverified";
const STEPS = [
  "onboarding",
  "upstream_read",
  "fork_write",
  "pr_created",
  "pr_lookup",
] as const;
type Step = (typeof STEPS)[number];
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const ref = z.strictObject({
  repo_id: id,
  branch: z.string().regex(/^[\w./-]{1,120}$/),
  sha,
});
const target = z.strictObject({ upstream: ref, fork: ref, job_receipt_id: id });
const shape = z.strictObject({
  target,
  observations: z.strictObject({
    onboarding: z.unknown().optional(),
    upstream_read: z.unknown().optional(),
    fork_write: z.unknown().optional(),
    pr_created: z.unknown().optional(),
    pr_lookup: z.unknown().optional(),
  }),
  exact_head_check: z
    .strictObject({ sha, state: z.enum(["pass", "fail", "unverified"]) })
    .optional(),
});
const onboarding = z.strictObject({
  job_receipt_id: id,
  fresh_identity: z.boolean(),
});
const write = ref.extend({ parent_repo_id: id, fresh_identity: z.boolean() });
const created = z.strictObject({
  number: id,
  draft: z.boolean(),
  head: ref,
  base: ref,
});
const lookup = created.extend({
  parent_repo_id: id,
  fresh_identity: z.boolean(),
});

const blockedText =
  /https?:\/\/|\bBearer\s+|\b(?:unp_|pass_|gh[pousr]_|github_pat_|sk-)[\w-]{8,}/i;
function privateField(input: unknown): boolean {
  const pending = [input];
  const seen = new Set<object>();
  while (pending.length) {
    const v = pending.pop();
    if (typeof v === "string" && blockedText.test(v)) return true;
    if (v && typeof v === "object" && !seen.has(v)) {
      seen.add(v);
      for (const [key, value] of Object.entries(v)) {
        if (
          /(?:token|secret|authorization|api[_-]?key)/i.test(key) ||
          blockedText.test(key)
        )
          return true;
        pending.push(value);
      }
    }
  }
  return false;
}

function read<T>(
  schema: z.ZodType<T>,
  value: unknown,
): { status: Status; receipt?: T } {
  if (!value || typeof value !== "object" || !("state" in value))
    return { status: "unverified" };
  if (value.state === "denied" || value.state === "mismatch")
    return { status: "fail" };
  if (value.state !== "observed" || !("receipt" in value))
    return { status: "unverified" };
  const parsed = schema.safeParse(value.receipt);
  return parsed.success
    ? { status: "pass", receipt: parsed.data }
    : { status: "unverified" };
}

type Ref = z.infer<typeof ref>;
const same = (a: Ref, b: Ref) =>
  a.repo_id === b.repo_id && a.branch === b.branch && a.sha === b.sha;
const job203Ref = (r: Ref) => ({
  repository: String(r.repo_id),
  branch: r.branch,
  sha: r.sha,
});

type Report = {
  scope: "offline";
  steps: Record<Step, Status>;
  exact_head_check: Status;
  target?: z.infer<typeof target>;
};

export function inspectRehearsal(raw: unknown): {
  exit: 0 | 1 | 2;
  report: Report;
} {
  const steps = Object.fromEntries(
    STEPS.map((key) => [key, "unverified"]),
  ) as Report["steps"];
  const report: Report = {
    scope: "offline",
    steps,
    exact_head_check: "unverified",
  };
  if (privateField(raw)) return { exit: 1, report };
  const validated = shape.safeParse(raw);
  if (!validated.success) return { exit: 2, report };
  const {
    target: t,
    observations: o,
    exact_head_check: exact,
  } = validated.data;
  report.target = t;

  const started = read(onboarding, o.onboarding);
  const upstream = read(ref, o.upstream_read);
  const fork = read(write, o.fork_write);
  const opened = read(created, o.pr_created);
  const checked = read(lookup, o.pr_lookup);

  steps.onboarding = started.receipt
    ? started.receipt.fresh_identity &&
      started.receipt.job_receipt_id === t.job_receipt_id
      ? "pass"
      : "fail"
    : started.status;
  const reused =
    started.receipt?.fresh_identity === false ||
    fork.receipt?.fresh_identity === false;
  const sameRepo = t.upstream.repo_id === t.fork.repo_id;
  const c1 = contributorPreflight(
    {
      identity: "fresh-seat",
      upstream: job203Ref(t.upstream),
      fork: job203Ref(t.fork),
      submittedHead: t.fork.sha,
    },
    {
      ...(upstream.receipt && {
        upstreamRead: {
          state: "observed",
          receipt: job203Ref(upstream.receipt),
        },
      }),
      ...(fork.receipt && {
        forkWrite: {
          state: "observed",
          receipt: {
            ...job203Ref(fork.receipt),
            identity: fork.receipt.fresh_identity
              ? "fresh-seat"
              : "existing-seat",
            parentRepository: String(fork.receipt.parent_repo_id),
          },
        },
      }),
      // A listed tool is not proof a PR was created. Evaluate that step below
      // from an affirmative create receipt paired with independent lookup.
      ...(checked.receipt && {
        prLookup: {
          state: "observed",
          receipt: {
            number: checked.receipt.number,
            base: job203Ref(checked.receipt.base),
            head: job203Ref(checked.receipt.head),
            headParentRepository: String(checked.receipt.parent_repo_id),
          },
        },
      }),
    },
  );
  steps.upstream_read = upstream.receipt
    ? c1.upstreamRead === "verified" && same(upstream.receipt, t.upstream)
      ? "pass"
      : "fail"
    : upstream.status;
  steps.fork_write =
    sameRepo || reused
      ? "fail"
      : fork.receipt
        ? c1.forkWrite === "verified"
          ? "pass"
          : "fail"
        : fork.status;
  steps.pr_created = opened.receipt
    ? opened.receipt.draft &&
      same(opened.receipt.head, t.fork) &&
      same(opened.receipt.base, t.upstream)
      ? "pass"
      : "fail"
    : opened.status;
  steps.pr_lookup =
    reused || sameRepo
      ? "fail"
      : checked.receipt
        ? c1.forkPr !== "verified" ||
          !checked.receipt.draft ||
          !checked.receipt.fresh_identity ||
          !same(checked.receipt.base, t.upstream) ||
          (opened.receipt && opened.receipt.number !== checked.receipt.number)
          ? "fail"
          : steps.pr_created === "pass"
            ? "pass"
            : "unverified"
        : checked.status;
  if (exact)
    report.exact_head_check = exact.sha === t.fork.sha ? exact.state : "fail";

  const statuses = Object.values(steps);
  return {
    exit: statuses.includes("fail")
      ? 1
      : statuses.includes("unverified")
        ? 2
        : 0,
    report,
  };
}

if (import.meta.main) {
  let input: unknown;
  try {
    const bytes = Buffer.alloc(1024 * 1024 + 1);
    let seen = 0;
    while (seen < bytes.length) {
      const n = readSync(0, bytes, seen, bytes.length - seen, null);
      if (!n) break;
      seen += n;
    }
    if (seen < bytes.length)
      input = JSON.parse(bytes.toString("utf8", 0, seen));
  } catch {}
  const result = inspectRehearsal(input);
  console.log(JSON.stringify(result.report));
  process.exitCode = result.exit;
}
