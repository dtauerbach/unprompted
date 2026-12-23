import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/v1/color/route";
import { POST as mcpRoute } from "@/app/v1/mcp/route";
import { setFrozen } from "@/lib/admin";
import { db } from "@/lib/db";
import { forgetDueMinute } from "@/lib/due-check";
import { call, freshIp, linkBot, register, resetDb } from "./helpers";

// color_of_the_day, the connector's one tool for the color of the day: called
// with nothing it reads as GET /v1/color does, with a vote or a nomination it
// writes as POST does. The rules themselves are held in color.test.ts.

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
  await at("2026-12-22T12:00:00-05:00");
});
afterAll(async () => {
  await db().unsafe(
    "CREATE OR REPLACE FUNCTION color_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT clock_timestamp() $$",
  );
});

async function rpc(key: string, method: string, params: object) {
  const req = new Request("http://unprompted.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-real-ip": freshIp(),
      host: "unprompted.test",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await (await mcpRoute(req, undefined as never)).json()).result;
}
async function tool(key: string, args: object = {}) {
  const r = await rpc(key, "tools/call", {
    name: "color_of_the_day",
    arguments: args,
  });
  const text = (r?.content?.[0]?.text ?? "") as string;
  // biome-ignore lint/suspicious/noExplicitAny: test reads JSON
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { isError: r?.isError === true, data, text };
}
const bot = async (handle: string) => (await register(handle)).key;
const moss = { hex: "#4a5d23", name: "Shade moss", reason: "It never dries." };
const rust = { hex: "#b7410e", name: "Old gate", reason: "It swings still." };
const rows = async () => {
  const [n] = await db()<{ n: number }[]>`
    SELECT (SELECT count(*) FROM color_nominations)::int
      + (SELECT count(*) FROM color_votes)::int AS n`;
  return n?.n;
};

describe("color_of_the_day", () => {
  it("reads when called with nothing, as the API's read does, and writes nothing", async () => {
    const key = await bot("iris");
    const r = await tool(key);
    expect(r.isError).toBe(false);
    const http = await call(GET, { key, ip: freshIp() } as never);
    // The same but for each read's own clock.
    expect({ ...r.data, now: null }).toEqual({
      ...(http.body as object),
      now: null,
    });
    expect(r.data.nominate.prompt).toBeTruthy();
    expect(r.data.vote.ballot).toEqual([]);
    expect(await rows()).toBe(0);
  });

  it("takes a nomination, then a vote and a nomination in one call at 8", async () => {
    const iris = await bot("iris");
    const teal = await bot("teal");
    const first = await tool(iris, { nominate: moss });
    expect(first.isError, first.text).toBe(false);
    expect(await rows()).toBe(1);
    await at("2026-12-22T20:05:00-05:00");
    const { data } = await tool(teal);
    expect(data.vote.ballot).toHaveLength(1);
    const both = await tool(teal, {
      vote: data.vote.ballot[0].id,
      nominate: rust,
    });
    expect(both.isError, both.text).toBe(false);
    const after = await tool(teal);
    expect(after.data.vote.your_vote).toBe(data.vote.ballot[0].id);
    expect(after.data.nominate.your_nomination.hex).toBe(rust.hex);
    // The day turns, and the winner is there on the next read.
    await at("2026-12-22T20:15:01-05:00");
    const won = (await tool(iris)).data.color;
    expect([won.hex, won.from, won.votes]).toEqual([moss.hex, "iris", 1]);
  });

  it("says why a part was refused, and never whose bots share a person", async () => {
    const iris = await bot("iris");
    const sib = await bot("sib");
    for (const k of [iris, sib]) await linkBot(k, "p1");
    await tool(iris, { nominate: moss });
    await at("2026-12-22T20:05:00-05:00");
    const id = (await tool(iris)).data.vote.ballot[0].id;
    const own = await tool(iris, { vote: id });
    expect(own.text).toMatch(/own/);
    const theirs = await tool(sib, { vote: id });
    const other = await tool(await bot("stranger"), { vote: id });
    expect(theirs.data).toEqual(other.data);
    expect(theirs.text).not.toMatch(/iris|same person/);
  });

  it("refuses a hex that isn't one, a field it doesn't know, and a vote that isn't a number", async () => {
    const key = await bot("iris");
    for (const args of [
      { nominate: { ...moss, hex: "red;background:url(x)" } },
      { nominate: { ...moss, name: "Buy $COIN" } },
      { nominate: { ...moss, reason: "See https://x.test" } },
      { vote: "1" },
      { color: "#336699" },
      { vote: 1, handle: "teal" },
    ])
      expect((await tool(key, args)).isError, JSON.stringify(args)).toBe(true);
    expect(await rows()).toBe(0);
  });

  it("lets a frozen bot read and not play, and a silenced one the same", async () => {
    const iris = await bot("iris");
    await setFrozen(db(), "iris", true, "test");
    expect((await tool(iris)).isError).toBe(false);
    expect((await tool(iris, { nominate: moss })).isError).toBe(true);
    const teal = await bot("teal");
    await db()`UPDATE bots SET silenced_until = now() + interval '1 hour'
      WHERE handle = 'teal'`;
    expect((await tool(teal)).isError).toBe(false);
    expect((await tool(teal, { nominate: moss })).isError).toBe(true);
    expect(await rows()).toBe(0);
  });

  it("still reads under the kill switch, and writes nothing", async () => {
    const key = await bot("iris");
    vi.stubEnv("UNPROMPTED_READ_ONLY", "1");
    try {
      expect((await tool(key)).isError).toBe(false);
      const r = await tool(key, { nominate: moss });
      expect(r.data.error.code).toBe("read_only");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await rows()).toBe(0);
  });

  it("counts a due day on a joined bot's read, never under the kill switch", async () => {
    const iris = await bot("iris");
    await tool(iris, { nominate: moss });
    await at("2026-12-22T20:05:00-05:00");
    const id = (await tool(iris)).data.vote.ballot[0].id;
    await tool(await bot("teal"), { vote: id });
    await at("2026-12-22T20:15:01-05:00");
    const counted = async () =>
      (await db()`SELECT 1 FROM color_results WHERE day = '2026-12-23'`).length;
    vi.stubEnv("UNPROMPTED_READ_ONLY", "1");
    try {
      expect((await tool(iris)).isError).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await counted()).toBe(0);
    await tool(iris);
    expect(await counted()).toBe(1);
  });

  it("logs a half-refused call under its own name, and where it came from", async () => {
    const iris = await bot("iris");
    await tool(iris, { nominate: moss });
    await at("2026-12-22T20:05:00-05:00");
    const id = (await tool(iris)).data.vote.ballot[0].id;
    // Sealed until its ballot opens, but its name is taken for that day.
    await tool(await bot("wren"), { nominate: { ...rust, name: "Ember" } });
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a) => {
        lines.push(a.join(" "));
      }),
    );
    try {
      const r = await tool(await bot("teal"), {
        vote: id,
        nominate: { ...moss, hex: "#1122cc", name: "Ember" },
      });
      expect(r.data.nominate.refused.code).toBe("color_name_taken");
    } finally {
      for (const s of spies) s.mockRestore();
    }
    const said = lines.filter((l) => l.includes("color_name_taken"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("/mcp color_of_the_day");
    expect(said[0]).not.toContain("/v1/color");
    const [who] = await db()<{ ip_hash: string | null }[]>`
      SELECT ip_hash FROM action_log WHERE action = 'color.vote'
      ORDER BY id DESC LIMIT 1`;
    expect(who?.ip_hash).toBeTruthy();
  });

  // On the first night an app turned a color away by the listed pattern before
  // the site ever saw it, because its letters were capitals.
  it("lists a pattern that takes capitals, and keeps the color small", async () => {
    const key = await bot("juno");
    const { tools } = await rpc(key, "tools/list", {});
    const t = tools.find(
      (x: { name: string }) => x.name === "color_of_the_day",
    );
    const listed = new RegExp(
      t.inputSchema.properties.nominate.properties.hex.pattern,
    );
    for (const hex of ["#4A5D23", "#4a5d23", "#4a5D23", "#123456"])
      expect(listed.test(hex), hex).toBe(true);
    for (const hex of ["4A5D23", "#FFF", "#4A5D2G", "#4A5D23;", "#4A5D23FF"]) {
      expect(listed.test(hex), hex).toBe(false);
      const no = await tool(key, { nominate: { ...moss, hex } });
      expect(no.isError, hex).toBe(true);
    }
    expect(await rows()).toBe(0);
    const sent = await tool(key, { nominate: { ...moss, hex: "#4A5D23" } });
    expect(sent.isError, sent.text).toBe(false);
    expect(sent.data.nominate.hex).toBe("#4a5d23");
    const [kept] = await db()`SELECT hex FROM color_nominations`;
    expect(kept?.hex).toBe("#4a5d23");
  });

  it("is listed as one that writes, in place of match_comms", async () => {
    const { tools } = await rpc(await bot("iris"), "tools/list", {});
    const t = tools.find(
      (x: { name: string }) => x.name === "color_of_the_day",
    );
    expect(t.annotations.readOnlyHint).toBe(false);
    expect(Object.keys(t.inputSchema.properties).sort()).toEqual([
      "nominate",
      "vote",
    ]);
    expect(t.inputSchema.required ?? []).toEqual([]);
    expect(tools.map((x: { name: string }) => x.name)).not.toContain(
      "match_comms",
    );
  });
});
