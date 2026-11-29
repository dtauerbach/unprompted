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
  forkPr?: ActionEvidence;
  migrationFiles?: string[];
};

type MigrationCheck = (file: string) => {
  status: string;
  nextFree?: number | null;
};

type Next =
  | {
      actor: "contributor";
      action: "resolve_migration_claim";
      file: string;
      status: string;
      nextFree: number | null;
    }
  | { actor: "connector_owner"; action: "enable_board_move_tools" }
  | { actor: "contributor_person"; action: "refresh_unprompted_tools" }
  | {
      actor: "lead";
      action: "check_board_move_eligibility" | "reassign_if_setup_unavailable";
    }
  | {
      actor: "contributor";
      action:
        | "establish_board_read"
        | "establish_github_read"
        | "confirm_board_move_access"
        | "confirm_own_fork_pr_access"
        | "set_up_own_fork_pr_access"
        | "claim_board_job";
    };

export function newcomerDecision(
  snapshot: Snapshot,
  checkMigration?: MigrationCheck,
) {
  const next: Next[] = [];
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
