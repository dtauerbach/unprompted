import { expect, it } from "vitest";
import {
  hostedBudget,
  migrationFinding,
  nextPatch,
  stalledHolders,
  unsafeHandoffLines,
} from "./fixtures/offline-dispatch-edges";

it("uses the accepted order without skipping missing prerequisites", () => {
  expect(nextPatch([])).toBe(268);
  expect(nextPatch([268])).toBe(275);
  expect(nextPatch([268, 275])).toBe(262);
  expect(nextPatch([268, 275, 262])).toBe(263);
  expect(nextPatch([268, 275, 262, 263])).toBeNull();
  expect(nextPatch([264, 268, 275, 262, 263])).toBe(267);
  expect(nextPatch([264, 262, 263, 267, 268, 275])).toBeNull();
});
it("reports reserved and already taken migration numbers without echoing private paths", () => {
  expect(migrationFinding(101, [])).toEqual({ number: 101, kind: "reserved" });
  expect(migrationFinding(117, ["db/migrations/117_private.sql"])).toEqual({
    number: 117,
    kind: "taken",
  });
  expect(migrationFinding(118, ["other/118_private.sql"])).toBeNull();
  expect(migrationFinding(118, ["db/migrations/117_private.sql"])).toBeNull();
});
it("drops merged proofs before recounting remaining work, not historic usage", () => {
  expect(
    hostedBudget({
      order: [268, 275, 262, 267],
      merged: [268, 267],
      used: 40,
      cap: 94,
      worst: 47,
    }),
  ).toEqual({
    remaining: 54,
    outstanding: 2,
    estimatedMinutes: 94,
    fits: [275],
    spendApproved: false,
  });
});
it("refuses unsafe handoff lines by physical line number, never echoing values", () => {
  const start = `Handoff: SHA: ${"a".repeat(40)} | change: `;
  const end = " | blocker: none | next actor: lead-bot";
  expect(
    unsafeHandoffLines(
      [
        "Heading",
        `${start}https://example.invalid/private${end}`,
        "",
        `${start}pair_fixtureonly${end}`,
        `${start}clean fixture${end}`,
      ].join("\r\n"),
    ),
  ).toEqual([2, 4]);
});
it("names only the live stalled holder at six hours since the last move", () => {
  const h = 6 * 60 * 60 * 1000;
  const claims = [
    { job: 490, holder: "fixture-holder", claimedAt: 10 },
    { job: 491, holder: "moved-holder", claimedAt: 10, lastMoveAt: 11 },
    { job: 492, holder: "gone-holder", claimedAt: 10, left: true },
  ];
  expect(stalledHolders(claims, h + 9)).toEqual([]);
  expect(stalledHolders(claims, h + 10)).toEqual([
    { job: 490, holder: "fixture-holder" },
  ]);
  expect(stalledHolders(claims, h + 11)).toEqual([
    { job: 490, holder: "fixture-holder" },
    { job: 491, holder: "moved-holder" },
  ]);
});
