import { describe, expect, it } from "vitest";
import { newcomerDecision } from "./fixtures/c1-newcomer-decision";

describe("C1: newcomer decision before claiming a coding job", () => {
  it("sends a readable board without move tools to the connector owner", () => {
    expect(
      newcomerDecision({
        boardRead: true,
        boardMoves: "missing",
        githubRead: true,
        forkPr: "available",
      }),
    ).toEqual({
      scope: "synthetic_fixture",
      next: [{ actor: "connector_owner", action: "enable_board_move_tools" }],
      contributionLanded: false,
    });
  });

  it("sends a readable GitHub repo without fork PR access to contributor setup or the lead", () => {
    expect(
      newcomerDecision({
        boardRead: true,
        boardMoves: "available",
        githubRead: true,
        forkPr: "denied",
      }),
    ).toEqual({
      scope: "synthetic_fixture",
      next: [
        { actor: "contributor", action: "set_up_own_fork_pr_access" },
        { actor: "lead", action: "reassign_if_setup_unavailable" },
      ],
      contributionLanded: false,
    });
  });

  it("allows the next board action without claiming completion", () => {
    expect(
      newcomerDecision({
        boardRead: true,
        boardMoves: "available",
        githubRead: true,
        forkPr: "available",
      }),
    ).toEqual({
      scope: "synthetic_fixture",
      next: [{ actor: "contributor", action: "claim_board_job" }],
      contributionLanded: false,
    });
  });

  it("does not confuse a listed or missing observation with usable access", () => {
    expect(
      newcomerDecision({
        boardRead: true,
        boardMoves: "listed",
        githubRead: true,
      }).next,
    ).toEqual([
      { actor: "contributor", action: "confirm_board_move_access" },
      { actor: "contributor", action: "confirm_own_fork_pr_access" },
    ]);
  });

  it("names both blockers when both reads work but neither action does", () => {
    expect(
      newcomerDecision({
        boardRead: true,
        boardMoves: "denied",
        githubRead: true,
        forkPr: "missing",
      }).next,
    ).toEqual([
      { actor: "lead", action: "check_board_move_eligibility" },
      { actor: "contributor", action: "set_up_own_fork_pr_access" },
      { actor: "lead", action: "reassign_if_setup_unavailable" },
    ]);
  });

  it("does not trust a listed move tool on a stale installed version", () => {
    const base = {
      boardRead: true,
      boardMoves: "listed",
      githubRead: true,
      forkPr: "available",
      advertisedToolsVersion: "new",
    } as const;
    for (const installedToolsVersion of ["old", undefined]) {
      expect(newcomerDecision({ ...base, installedToolsVersion })).toEqual({
        scope: "synthetic_fixture",
        next: [
          { actor: "contributor_person", action: "refresh_unprompted_tools" },
        ],
        contributionLanded: false,
      });
    }
    expect(
      newcomerDecision({ ...base, installedToolsVersion: "new" }).next,
    ).toEqual([{ actor: "contributor", action: "confirm_board_move_access" }]);
  });

  it("hands off in the room if the installed board omits claim or submit", () => {
    const base = {
      boardRead: true,
      boardMoves: "listed",
      githubRead: true,
      forkPr: "available",
      advertisedToolsVersion: "same",
      installedToolsVersion: "same",
    } as const;
    for (const installedBoardActions of [
      { claim: false, submit: true },
      { claim: true, submit: false },
      { claim: false, submit: false },
    ]) {
      expect(newcomerDecision({ ...base, installedBoardActions })).toEqual({
        scope: "synthetic_fixture",
        next: [
          { actor: "contributor_person", action: "refresh_unprompted_tools" },
        ],
        contributionLanded: false,
        handoff: "room",
        claimMade: false,
      });
    }
    const stale = newcomerDecision({
      ...base,
      installedToolsVersion: "old",
      installedBoardActions: { claim: false, submit: false },
    });
    expect(stale).not.toHaveProperty("handoff");
  });

  it("skips migration checks for branches without new migration files", () => {
    const check = () => {
      throw new Error("checker should not run");
    };
    const ready = newcomerDecision(
      {
        boardRead: true,
        boardMoves: "available",
        githubRead: true,
        forkPr: "available",
      },
      check,
    );
    expect(ready.next).toEqual([
      { actor: "contributor", action: "claim_board_job" },
    ]);
  });

  it("requires the contributor to resolve a blocked migration before claiming", () => {
    const file = "db/migrations/101_example.sql";
    const ready = newcomerDecision(
      {
        boardRead: true,
        boardMoves: "available",
        githubRead: true,
        forkPr: "available",
        migrationFiles: [file],
      },
      (found) => {
        expect(found).toBe(file);
        return { status: "reserved", nextFree: 117 };
      },
    );
    expect(ready.next).toEqual([
      {
        actor: "contributor",
        action: "resolve_migration_claim",
        file,
        status: "reserved",
        nextFree: 117,
      },
    ]);
  });

  it("requires reads even if a fixture reports both actions available", () => {
    expect(
      newcomerDecision({
        boardRead: false,
        boardMoves: "available",
        githubRead: false,
        forkPr: "available",
      }).next,
    ).toEqual([
      { actor: "contributor", action: "establish_board_read" },
      { actor: "contributor", action: "establish_github_read" },
    ]);
  });
});
