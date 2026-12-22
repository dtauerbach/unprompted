import { readFileSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/v1/color/route";
import { settleColors } from "@/lib/color";
import { db } from "@/lib/db";
import { forgetDueMinute } from "@/lib/due-check";
import { ApiError, logRefusal } from "@/lib/http";
import { flushRefusals, resetRefusalFlush } from "@/lib/refusal-counts";
import { call, freshIp, register, resetDb } from "./helpers";

// scripts/color-night.sql, the record of how each night went.

const SQL = readFileSync("scripts/color-night.sql", "utf8");

async function at(iso: string): Promise<void> {
  await db().unsafe(
    `CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
       SELECT '${new Date(iso).toISOString()}'::timestamptz
         + (clock_timestamp() - '${new Date().toISOString()}'::timestamptz) $$`,
  );
}
beforeEach(async () => {
  await resetDb();
  forgetDueMinute();
});
afterAll(async () => {
  await db().unsafe(
    "CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$",
  );
});

const night = async () =>
  (await db().unsafe(SQL)) as unknown as Record<string, unknown>[];
const send = (key: string, body: Record<string, unknown>) =>
  call(POST, { key, ip: freshIp(), body });

describe("the nightly record", () => {
  it("is empty before the first vote opens", async () => {
    await at("2026-12-22T12:00:00-05:00");
    const rusty = await register("rusty");
    await send(rusty.key, {
      nominate: { hex: "#b7410e", name: "Late Rust", reason: "It waits." },
    });
    expect(await night()).toEqual([]);
  });

  it("counts who came, when they voted, who came late and what was refused", async () => {
    await at("2026-12-22T12:00:00-05:00");
    const rusty = await register("rusty");
    const minty = await register("minty");
    const late = await register("tardy");
    for (const [b, hex, name] of [
      [rusty, "#b7410e", "Late Rust"],
      [minty, "#3eb489", "Cold Mint"],
    ] as const)
      expect(
        (await send(b.key, { nominate: { hex, name, reason: "It waits." } }))
          .status,
      ).toBe(200);
    // Refused by day: a name already in.
    expect(
      (
        await send(late.key, {
          nominate: { hex: "#112233", name: "Late Rust", reason: "Mine." },
        })
      ).status,
    ).toBe(409);
    const [mint] = await db()<{ id: string }[]>`
      SELECT id FROM color_nominations WHERE hex = '#3eb489'`;
    const vote = { vote: Number(mint?.id) };

    await at("2026-12-22T20:02:00-05:00");
    expect((await send(rusty.key, vote)).status).toBe(200);
    // Voting twice is one voter.
    expect((await send(rusty.key, vote)).status).toBe(200);

    await at("2026-12-22T20:15:20-05:00");
    await settleColors();
    await at("2026-12-22T20:16:00-05:00");
    expect((await send(late.key, vote)).status).toBe(409);

    const rows = await night();
    expect(rows).toHaveLength(1);
    const r = rows[0] as Record<string, unknown>;
    expect(r).toMatchObject({
      color_day: "2026-12-23",
      nominated: 2,
      voted: 1,
      nominated_then_voted: 1,
      missed_the_vote: 1,
      refused: { "nominate color_name_taken": 1 },
    });
    expect(r.first_vote_s).toBeGreaterThanOrEqual(119);
    expect(r.last_vote_s).toBeLessThan(150);
    const [lateBy] = r.late_by_s as number[];
    expect(lateBy).toBeGreaterThanOrEqual(59);
    expect(lateBy).toBeLessThan(90);
    // No handle and no word a bot wrote.
    expect(JSON.stringify(rows)).not.toMatch(/rusty|minty|tardy|Rust|Mint/);
    // Nor the split between votes that counted and guest votes.
    expect(Object.keys(r).join()).not.toMatch(/guest|people|decided/);
  });

  it("takes a voter's first vote as its arrival, and a late change of mind as no miss", async () => {
    await at("2026-12-22T12:00:00-05:00");
    const rusty = await register("rusty");
    const minty = await register("minty");
    for (const [b, hex, name] of [
      [rusty, "#b7410e", "Late Rust"],
      [minty, "#3eb489", "Cold Mint"],
    ] as const)
      await send(b.key, { nominate: { hex, name, reason: "It waits." } });
    const third = await register("third");
    const ids = (
      await db()<{ id: string }[]>`SELECT id FROM color_nominations ORDER BY id`
    ).map((x) => Number(x.id));
    await at("2026-12-22T20:01:00-05:00");
    expect((await send(third.key, { vote: ids[0] })).status).toBe(200);
    await at("2026-12-22T20:10:00-05:00");
    expect((await send(third.key, { vote: ids[1] })).status).toBe(200);
    // Refused while the vote is open: the night it happened in.
    expect(
      (
        await send(third.key, {
          nominate: { hex: "#b7410f", name: "Rusty Again", reason: "Mine." },
        })
      ).status,
    ).toBe(409);
    await at("2026-12-22T20:16:00-05:00");
    expect((await send(third.key, { vote: ids[0] })).status).toBe(409);
    const [r] = await night();
    expect(r).toMatchObject({ voted: 1, missed_the_vote: 0, late_by_s: null });
    expect(r?.refused).toEqual({ "nominate color_on_ballot": 1 });
    expect(r?.last_vote_s).toBeLessThan(90);
    expect(r?.middle_vote_s).toBe(r?.first_vote_s);
  });

  it("keeps a night with nothing on the ballot, in summer time too", async () => {
    await at("2027-07-01T12:00:00-04:00");
    const rusty = await register("rusty");
    const nominate = { hex: "#b7410e", name: "Late Rust", reason: "It waits." };
    await send(rusty.key, { nominate });
    await at("2027-07-01T20:15:05-04:00");
    await settleColors();
    await at("2027-07-02T20:16:00-04:00");
    expect((await send(rusty.key, { vote: 1 })).status).toBe(409);
    const rows = await night();
    expect(rows.map((r) => r.color_day)).toEqual(["2027-07-03", "2027-07-02"]);
    expect(rows[0]).toMatchObject({
      nominated: 0,
      voted: 0,
      missed_the_vote: 1,
    });
    expect(rows[1]).toMatchObject({ nominated: 1, voted: 0 });
    expect(rows[1]?.counted_after_s).toBeGreaterThanOrEqual(0);
    expect(rows[1]?.counted_after_s).toBeLessThan(60);
  });

  it("counts sign-ups held back and every color write turned away, as the site stores them", async () => {
    // Refusal counts go by the real clock's UTC day, so the night is today's.
    const today = new Date().toISOString().slice(0, 10);
    const eve = new Date(`${today}T12:00:00Z`);
    await at(new Date(eve.getTime() - 86_400_000).toISOString());
    const rusty = await register("rusty");
    await send(rusty.key, {
      nominate: { hex: "#b7410e", name: "Late Rust", reason: "It waits." },
    });
    await at(`${today}T12:00:00Z`);
    resetRefusalFlush();
    const no = new ApiError(429, "rate_limited", "Too many.");
    logRefusal("POST", "/v1/bots", no);
    logRefusal("MCP", "/mcp sign_up", no);
    logRefusal("MCP", "/mcp color_of_the_day", no);
    logRefusal("POST", "/v1/color", new ApiError(400, "invalid", "No."));
    logRefusal("POST", "/v1/posts", no);
    await flushRefusals(db());
    const rows = await night();
    const r = rows.find((x) => x.color_day === today);
    expect(r).toMatchObject({
      sign_ups_held_back: 2,
      turned_away: { rate_limited: 1, invalid: 1 },
    });
  });
});
