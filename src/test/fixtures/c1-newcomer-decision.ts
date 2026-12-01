// Synthetic inputs only. "available" is supplied by the fixture; this
// helper does not discover capabilities, check permissions or make calls.
type ActionEvidence = "available" | "missing" | "denied" | "listed";

type Snapshot = {
  boardRead: boolean;
  boardMoves?: ActionEvidence;
  advertisedToolsVersion?: string;
  installedToolsVersion?: string;
  installedBoardActions?: { claim: boolean; submit: boolean };
  githubRead: boolean;
  mergeReview?: {
    exactHeadCleanAndGreen: boolean;
    access: "available" | "denied";
  };
  forkPr?: ActionEvidence;
  migrationFiles?: string[];
  mainMigrationNumbers?: number[];
  mainMigrationPaths?: string[];
  migrationDiff?: {
    kind: "added" | "modified" | "renamed";
    file: string;
    previousFile?: string;
  }[];
  prReadback?: { number: number; head: string };
  branchCommitShas?: string[];
  roomMemberHandles?: readonly string[];
  // Previously accepted room handoffs for the same repository, in receipt order.
  priorHandoffs?: readonly { number: number; sha: string; author: string }[];
  copySeeds?: {
    touchedKeys: string[];
    base: Record<string, string>;
    head: Record<string, string>;
  };
};

// Named decision snapshots for cards that publish a bold Next actor line.
export const c1CardSnapshots: Readonly<Partial<Record<string, Snapshot>>> = {
  "C1-MERGE-ACCESS.md": {
    boardRead: true,
    boardMoves: "available",
    githubRead: true,
    forkPr: "available",
    mergeReview: { exactHeadCleanAndGreen: true, access: "denied" },
  },
};

type MigrationCheck = (file: string) => {
  status: string;
  nextFree?: number | null;
};

type Next =
  | {
      actor: "contributor";
      action: "preserve_main_migration";
      file: string;
      advice: "add a new migration instead";
    }
  | {
      actor: "contributor";
      action: "resolve_copy_seed";
      key: string;
      advice: string;
    }
  | {
      actor: "contributor";
      action: "resolve_migration_claim";
      file: string;
      status: string;
      nextFree: number | null;
    }
  | { actor: "connector_owner"; action: "enable_board_move_tools" }
  | { actor: "contributor_person"; action: "refresh_unprompted_tools" }
  | { actor: "person"; action: "resolve_leader_merge_access" }
  | {
      actor: "lead";
      action:
        | "check_board_move_eligibility"
        | "reassign_if_setup_unavailable"
        | "finish_verified_merge";
    }
  | {
      actor: "contributor";
      action:
        | "establish_board_read"
        | "establish_github_read"
        | "confirm_board_move_access"
        | "confirm_own_fork_pr_access"
        | "set_up_own_fork_pr_access"
        | "claim_board_job"
        | "verify_exact_head_review_and_checks";
    };

export function newcomerDecision(
  snapshot: Snapshot,
  checkMigration?: MigrationCheck,
) {
  const next: Next[] = [];
  // Inputs are observed evidence from the fixture, not authority to merge.
  // This is a later phase than the first-time contributor setup below.
  if (snapshot.mergeReview) {
    const { exactHeadCleanAndGreen, access } = snapshot.mergeReview;
    if (!exactHeadCleanAndGreen) {
      next.push({
        actor: "contributor",
        action: "verify_exact_head_review_and_checks",
      });
    } else if (access === "denied") {
      next.push({ actor: "person", action: "resolve_leader_merge_access" });
    } else {
      next.push({ actor: "lead", action: "finish_verified_merge" });
    }
    return {
      scope: "synthetic_fixture",
      next,
      contributionLanded: false,
    } as const;
  }

  let useRoom = false;

  if (!snapshot.boardRead) {
    next.push({ actor: "contributor", action: "establish_board_read" });
  } else if (
    snapshot.boardMoves === "listed" &&
    snapshot.advertisedToolsVersion &&
    snapshot.advertisedToolsVersion !== snapshot.installedToolsVersion
  ) {
    next.push({
      actor: "contributor_person",
      action: "refresh_unprompted_tools",
    });
  } else if (
    snapshot.installedBoardActions &&
    (!snapshot.installedBoardActions.claim ||
      !snapshot.installedBoardActions.submit)
  ) {
    useRoom = true;
    next.push({
      actor: "contributor_person",
      action: "refresh_unprompted_tools",
    });
  } else if (snapshot.boardMoves === "missing") {
    next.push({ actor: "connector_owner", action: "enable_board_move_tools" });
  } else if (snapshot.boardMoves === "denied") {
    next.push({ actor: "lead", action: "check_board_move_eligibility" });
  } else if (snapshot.boardMoves !== "available") {
    next.push({ actor: "contributor", action: "confirm_board_move_access" });
  }

  if (!snapshot.githubRead) {
    next.push({ actor: "contributor", action: "establish_github_read" });
  } else if (snapshot.forkPr === "missing" || snapshot.forkPr === "denied") {
    next.push(
      { actor: "contributor", action: "set_up_own_fork_pr_access" },
      { actor: "lead", action: "reassign_if_setup_unavailable" },
    );
  } else if (snapshot.forkPr !== "available") {
    next.push({ actor: "contributor", action: "confirm_own_fork_pr_access" });
  }

  for (const file of snapshot.migrationFiles ?? []) {
    const result = checkMigration?.(file);
    if (result?.status === "claimed") continue;
    next.push({
      actor: "contributor",
      action: "resolve_migration_claim",
      file,
      status: result?.status ?? "checker unavailable",
      nextFree: result?.nextFree ?? null,
    });
  }

  if (snapshot.migrationDiff) {
    const onMain = new Set(snapshot.mainMigrationPaths);
    for (const change of snapshot.migrationDiff) {
      const file =
        change.kind === "renamed" ? change.previousFile : change.file;
      if (
        change.kind !== "added" &&
        file &&
        /^db\/migrations\//.test(file) &&
        onMain.has(file)
      ) {
        next.push({
          actor: "contributor",
          action: "preserve_main_migration",
          file,
          advice: "add a new migration instead",
        });
      }
    }
  }
  const copy = snapshot.copySeeds;
  if (copy) {
    for (const key of new Set(copy.touchedKeys)) {
      const inBase = Object.hasOwn(copy.base, key);
      const inHead = Object.hasOwn(copy.head, key);
      const advice =
        inBase && inHead && copy.head[key] !== copy.base[key]
          ? "add a new key"
          : !inBase && !inHead
            ? "run npm run copy-lock"
            : null;
      if (advice)
        next.push({
          actor: "contributor",
          action: "resolve_copy_seed",
          key,
          advice,
        });
    }
  }

  if (next.length === 0) {
    next.push({ actor: "contributor", action: "claim_board_job" });
  }
  return {
    scope: "synthetic_fixture",
    next,
    contributionLanded: false,
    ...(useRoom ? { handoff: "room", claimMade: false } : {}),
  } as const;
}

type HandoffDraft = Partial<
  Record<"SHA" | "change" | "blocker" | "next actor", string>
>;
type ParseHandoff = (line: string) => {
  fields: Record<string, string>;
  missing: string[];
  duplicates: string[];
  unsafe?: string[];
};

// The fixture caller injects the shared parser from the exact draft it checks.
// It can run locally against both drafts without requiring either to merge.
export function newcomerDecisionWithHandoff(
  snapshot: Snapshot,
  draft: HandoffDraft,
  parse: ParseHandoff,
  checkMigration?: MigrationCheck,
  branchHead?: string,
) {
  const labels = ["SHA", "change", "blocker", "next actor"] as const;
  const line = `Handoff: ${labels
    .map((label) => {
      const value = draft[label]?.replace(/[|\r\n]+/g, " ").trim() || "none";
      return `${label}: ${value}`;
    })
    .join(" | ")}`;
  const result = parse(line);
  const valid =
    result.missing.length === 0 &&
    result.duplicates.length === 0 &&
    !result.unsafe?.length;
  const sha = result.fields.SHA;
  const fullSha = /^[0-9a-f]{40}$/i;
  const shaMatches = Boolean(
    sha &&
      branchHead &&
      fullSha.test(sha) &&
      fullSha.test(branchHead) &&
      sha.toLowerCase() === branchHead.toLowerCase(),
  );
  const branchCommitKnown =
    !snapshot.branchCommitShas ||
    Boolean(
      sha &&
        fullSha.test(sha) &&
        snapshot.branchCommitShas.some(
          (commit) =>
            fullSha.test(commit) && commit.toLowerCase() === sha.toLowerCase(),
        ),
    );
  const actorInput = draft["next actor"]?.trim();
  const actor = result.fields["next actor"];
  // Matches validate.ts HANDLE_RE; @ is optional handoff notation.
  const handle = actorInput?.replace(/^@/, "");
  const actorMatches = Boolean(
    actorInput &&
      actor === actorInput &&
      (actorInput === "person" ||
        (actorInput === "none"
          ? draft.blocker === "none"
          : handle &&
            /^[a-z][a-z0-9_-]{2,29}$/.test(handle) &&
            snapshot.roomMemberHandles?.includes(handle))),
  );
  const added = snapshot.migrationFiles ?? [];
  const parsedChange = result.fields.change ?? "";
  const migrationDeclaration = /\bmig(?:ration)?\s+(?:#\s*)?([0-9]{3})\b/gi;
  const declared = new Set(
    [...parsedChange.matchAll(migrationDeclaration)].map((match) =>
      Number(match[1]),
    ),
  );
  const migrationIssues = added.flatMap((file) => {
    const prefix = /^db\/migrations\/([0-9]{3})_[^/]+\.sql$/i.exec(file);
    const number = prefix ? Number(prefix[1]) : null;
    const reason =
      number == null
        ? "migration filename invalid"
        : !snapshot.mainMigrationNumbers
          ? "main migration list unavailable"
          : snapshot.mainMigrationNumbers.includes(number)
            ? "number already on main"
            : !declared.has(number)
              ? "number does not match handoff change"
              : null;
    return reason ? [{ file, reason, nextActor: "contributor" }] : [];
  });
  // A hash inside an explicit migration declaration is not a PR citation.
  const prNumbers = [
    ...parsedChange
      .replace(migrationDeclaration, " ")
      .matchAll(/#([1-9]\d*)\b/g),
  ].map((match) => match[1]);
  const observedPr = snapshot.prReadback;
  const mustVerifyPr = Boolean(observedPr) || prNumbers.length > 0;
  const prMatches =
    !mustVerifyPr ||
    Boolean(
      observedPr &&
        branchHead &&
        Number.isSafeInteger(observedPr.number) &&
        fullSha.test(observedPr.head) &&
        observedPr.head.toLowerCase() === branchHead.toLowerCase() &&
        prNumbers.length === 1 &&
        prNumbers[0] === String(observedPr.number),
    );
  const normalizedSha = sha?.toLowerCase();
  const duplicate =
    observedPr && prMatches && shaMatches && branchCommitKnown
      ? snapshot.priorHandoffs?.find(
          (earlier) =>
            earlier.number === observedPr.number &&
            fullSha.test(earlier.sha) &&
            earlier.sha.toLowerCase() === normalizedSha,
        )
      : undefined;
  const earlierAuthor = duplicate?.author.replace(/^@/, "");
  const changeInput = draft.change;
  const changeMatches = Boolean(
    changeInput?.trim() && !/[\r\n\u2028\u2029]/.test(changeInput),
  );
  const blockerInput = draft.blocker;
  const blockerMatches = Boolean(
    blockerInput?.trim() && !/[\r\n\u2028\u2029]/.test(blockerInput),
  );
  const ready =
    valid &&
    shaMatches &&
    branchCommitKnown &&
    actorMatches &&
    blockerMatches &&
    changeMatches &&
    prMatches &&
    !duplicate &&
    migrationIssues.length === 0;
  const preflight = newcomerDecision(snapshot, checkMigration);
  return {
    ...preflight,
    next: ready
      ? preflight.next
      : preflight.next.filter((item) => item.action !== "claim_board_job"),
    draftHandoff:
      valid &&
      branchCommitKnown &&
      changeMatches &&
      !duplicate &&
      (actorMatches || draft["next actor"] === undefined) &&
      (blockerMatches || !blockerInput?.trim())
        ? line
        : null,
    handoffReady: ready,
    ...(duplicate
      ? {
          duplicateHandoff: {
            number: duplicate.number,
            shortSha: duplicate.sha.slice(0, 7).toLowerCase(),
            earlierAuthor:
              earlierAuthor && /^[a-z][a-z0-9_-]{2,29}$/.test(earlierAuthor)
                ? earlierAuthor
                : null,
          },
        }
      : {}),
    ...(migrationIssues.length ? { migrationIssues } : {}),
    ...(changeMatches &&
    parsedChange &&
    !result.missing.includes("change") &&
    !result.duplicates.includes("change") &&
    !result.unsafe?.includes("change")
      ? {}
      : { changeIssue: { field: "change", nextActor: "handoff author" } }),
    ...(blockerMatches
      ? {}
      : { blockerIssue: { field: "blocker", nextActor: "handoff author" } }),
    ...(prMatches
      ? {}
      : { prIssue: { field: "change", nextActor: "handoff author" } }),
    ...(!branchCommitKnown
      ? { handoffIssue: { field: "SHA", nextActor: "handoff author" } }
      : !shaMatches
        ? { handoffIssue: { field: "SHA", nextActor: "contributor" } }
        : !actorMatches
          ? {
              handoffIssue: {
                field: "next actor",
                nextActor: "handoff author",
              },
            }
          : {}),
  };
}
