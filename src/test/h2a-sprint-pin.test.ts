import { describe, expect, it } from "vitest";
import { sprintPinDecision } from "./fixtures/h2a-sprint-pin";

const passPin = "a5a9bedb37019a86896bc1c49809ed19557d2571";
const boardPin = "9e24c4b2d6d111efd1760ccfbc80a91e1b0f12f1";
const tablesPin = "4f830769b412befc88ac8f2fa0612a8dced26d78";

// Offline extracts from the two disposable lanes in the H2a route check.
// No keys, URLs, room IDs, live requests, or fetch-by-SHA in this fixture.
const passLane = {
  sitePin: passPin,
  tablesPin,
  passChecks: true,
  roomChecks: true,
  jobPostStatus: 404,
};
const boardLane = { ...passLane, sitePin: boardPin, jobPostStatus: 201 };

describe("H2a: choose the sprint Site pin by route capability", () => {
  it("keeps the old pass-compatibility pin and names the board route it lacks", () => {
    expect(sprintPinDecision(passLane, boardLane)).toEqual({
      passCompatibilityPin: passPin,
      sprintPin: boardPin,
      blocker:
        "POST /v1/private-channels/[id]/jobs returned 404 (expected 201); use Site pin 9e24c4b2d6d111efd1760ccfbc80a91e1b0f12f1 for the sprint lane.",
    });
  });

  it("keeps a capable candidate rather than preferring the alternative", () => {
    expect(sprintPinDecision(boardLane, passLane)).toEqual({
      passCompatibilityPin: passPin,
      sprintPin: boardPin,
      blocker: null,
    });
  });

  it.each([
    "passChecks",
    "roomChecks",
  ] as const)("does not select a 201 candidate whose %s failed", (check) => {
    const result = sprintPinDecision(
      { ...boardLane, [check]: false },
      passLane,
    );
    expect(result.sprintPin).toBeNull();
    expect(result.blocker).toContain("No qualifying replacement Site pin");
    expect(result.blocker).toContain(check === "passChecks" ? "Pass" : "Room");
  });

  it("does not recommend a replacement built against a different Tables pin", () => {
    const result = sprintPinDecision(passLane, {
      ...boardLane,
      tablesPin: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    expect(result.sprintPin).toBeNull();
    expect(result.blocker).toContain("No qualifying replacement Site pin");
  });

  it("treats 200 and absent HTTP observations as not proven, not a 201", () => {
    for (const jobPostStatus of [200, null]) {
      const result = sprintPinDecision(
        { ...boardLane, jobPostStatus },
        passLane,
      );
      expect(result.sprintPin).toBeNull();
      expect(result.blocker).toContain("expected 201");
    }
  });
});

describe("H2a exact revision and replacement checks", () => {
  it.each([
    "sitePin",
    "tablesPin",
  ] as const)("rejects a short SHA or a branch name in %s", (field) => {
    for (const invalid of ["abcdef0", "main"]) {
      const result = sprintPinDecision(
        { ...boardLane, [field]: invalid },
        passLane,
      );
      expect(result.sprintPin).toBeNull();
      expect(result.blocker).toContain(
        "Exact Site and Tables pins are required",
      );
    }
  });
  it("does not substitute a contradictory receipt for the very same Site pin", () => {
    const result = sprintPinDecision(passLane, {
      ...passLane,
      jobPostStatus: 201,
    });
    expect(result.sprintPin).toBeNull();
    expect(result.blocker).toContain("No qualifying replacement Site pin");
  });
});
