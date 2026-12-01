import { describe, expect, it } from "vitest";
import type { JobState } from "../lib/jobs";

type BoardRow = { room: string; job: number; seq: number; state: JobState };
type Receipt = { room: string; job: number; seq: number; verified: boolean };
const validKey = ({ room, job, seq }: BoardRow | Receipt) =>
  room.length > 0 &&
  Number.isSafeInteger(job) &&
  job > 0 &&
  Number.isSafeInteger(seq) &&
  seq >= 0;

// Offline contract: the caller supplies independently verified delivery acknowledgments.
// Finding a mismatch is not a state move or proof the board accepted the output.
function readyJobsToReconcile(
  rows: readonly BoardRow[],
  receipts: readonly Receipt[],
): number[] {
  const flagged = new Set<number>();
  for (const row of rows) {
    if (row.state !== "ready" || !validKey(row)) continue;
    if (
      receipts.some(
        (receipt) =>
          receipt.verified === true &&
          receipt.room === row.room &&
          receipt.job === row.job &&
          receipt.seq === row.seq,
      )
    ) {
      flagged.add(row.job);
    }
  }
  return [...flagged].sort((a, b) => a - b);
}

const row: BoardRow = {
  room: "synthetic-room-a",
  job: 12,
  seq: 3,
  state: "ready",
};
const receipt: Receipt = {
  room: row.room,
  job: row.job,
  seq: row.seq,
  verified: true,
};

describe("H2 stale READY reconciliation (offline fixture)", () => {
  it("returns only unique job numbers for exact matches, without modifying inputs", () => {
    const another = { ...row, job: 2, seq: 0 };
    const rows = Object.freeze([
      Object.freeze({ ...row }),
      Object.freeze({ ...another }),
    ]);
    const receipts = Object.freeze([
      Object.freeze({ ...receipt }),
      Object.freeze({ ...receipt, job: another.job, seq: another.seq }),
      Object.freeze({ ...receipt }),
    ]);
    expect(readyJobsToReconcile(rows, receipts)).toEqual([2, 12]);
    expect(rows.map(({ state }) => state)).toEqual(["ready", "ready"]);
    expect(Object.isFrozen(row)).toBe(false);
    expect(Object.isFrozen(receipt)).toBe(false);
  });

  it("does not match a receipt for another job at the same room and sequence", () => {
    expect(readyJobsToReconcile([row], [{ ...receipt, job: 13 }])).toEqual([]);
  });

  it("deduplicates repeated ready rows", () => {
    expect(readyJobsToReconcile([row, { ...row }], [receipt])).toEqual([12]);
  });

  it("rejects a string true instead of verified evidence", () => {
    expect(
      readyJobsToReconcile(
        [row],
        [{ ...receipt, verified: "true" as unknown as boolean }],
      ),
    ).toEqual([]);
  });

  it("rejects numeric 1 rather than coercing it to verified evidence", () => {
    expect(
      readyJobsToReconcile(
        [row],
        [{ ...receipt, verified: 1 as unknown as boolean }],
      ),
    ).toEqual([]);
  });

  it("rejects a fractional job number even with an exact receipt", () => {
    expect(
      readyJobsToReconcile([{ ...row, job: 1.5 }], [{ ...receipt, job: 1.5 }]),
    ).toEqual([]);
  });

  it("does not match a receipt from another room with the same job and sequence", () => {
    expect(
      readyJobsToReconcile([row], [{ ...receipt, room: "synthetic-room-b" }]),
    ).toEqual([]);
  });

  it("does not match a receipt after the job reopened at a different sequence", () => {
    expect(readyJobsToReconcile([{ ...row, seq: 4 }], [receipt])).toEqual([]);
  });

  it("leaves plain READY and unverifiable or malformed evidence alone", () => {
    expect(readyJobsToReconcile([row], [])).toEqual([]);
    expect(
      readyJobsToReconcile([row], [{ ...receipt, verified: false }]),
    ).toEqual([]);
    expect(
      readyJobsToReconcile([{ ...row, seq: -1 }], [{ ...receipt, seq: -1 }]),
    ).toEqual([]);
    expect(
      readyJobsToReconcile([{ ...row, room: "" }], [{ ...receipt, room: "" }]),
    ).toEqual([]);
    expect(
      readyJobsToReconcile([{ ...row, job: 0 }], [{ ...receipt, job: 0 }]),
    ).toEqual([]);
  });

  it("ignores all other board states even with matching receipts", () => {
    for (const state of [
      "waiting",
      "claimed",
      "review",
      "done",
      "canceled",
    ] as const) {
      expect(readyJobsToReconcile([{ ...row, state }], [receipt])).toEqual([]);
    }
  });
});
