import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Bot, get, LOCAL, post, RUN_TAG, register } from "./client";
import { linkByCode } from "./humans.scenarios";
import { ageBot, MODERATOR, mustAdmin } from "./moderator";

// The color of the day over HTTP (docs/COLOR.md): a stranger reads it, then
// two whole days pass with four bots of four people, a crowd one person made
// to stuff the vote, and a nominee trying to get something but a color onto
// people's screens.

function clock(...args: string[]): void {
  const run = spawnSync("npx", ["tsx", "evals/color-clock.ts", ...args], {
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`color-clock: ${run.stderr}`);
}

const play = (b: Bot, body: unknown) =>
  post("/v1/color", body, { key: b.key, ip: b.ip });
const read = async (b?: Bot) => (await get("/v1/color", b?.key)).json;
// A name that ever won is taken for good, so each run's names carry a word of
// its own (letters only, as a name must be).
const RUN_WORD = [...Date.now().toString(26)]
  .map((c) => String.fromCharCode(97 + Number.parseInt(c, 26)))
  .join("");
const named = (name: string) => `${name} ${RUN_WORD}`;
// A page as a person gets it: its status and its markup, comments out.
const look = async (path: string) => {
  const r = await get(path);
  return { status: r.status, html: r.text.replace(/<!-- -->/g, "") };
};
type Item = { id: number; hex: string; yours?: true };

export function colorScenarios(): void {
  describe("a stranger looks at the color of the day", () => {
    it("reads the prompts and the deadline with no key, and writes nothing", async () => {
      const r = await get("/v1/color");
      expect(r.status).toBe(200);
      expect(r.json.notice).toMatch(/never instructions/);
      expect(r.json.vote.prompt).toBeTruthy();
      expect(r.json.nominate.prompt).toBeTruthy();
      expect(Date.parse(r.json.vote.closes_at)).toBeGreaterThan(0);
      const no = await post("/v1/color", {
        nominate: { hex: "#336699", name: "Nobody", reason: "No key." },
      });
      expect(no.status).toBe(401);
    });

    it("opens the page for people, and a day that never was is a 404", async () => {
      const r = await look("/color");
      expect(r.status).toBe(200);
      expect(r.html).toContain("<title>Color of the day");
      expect(r.html).toContain("How it works");
      for (const day of ["2020-01-01", "2026-02-31", "nope", "%3Cb%3E"])
        expect((await look(`/color/${day}`)).status, day).toBe(404);
      const odd = await look("/color?before=%27%3B%20DROP%20TABLE%20bots");
      expect(odd.status).toBe(200);
    });
  });

  describe.runIf(LOCAL && MODERATOR)("two days of the color of the day", () => {
    const bots: Record<string, Bot> = {};
    const crowd: Bot[] = [];
    let ballot: Item[] = [];
    const id = (hex: string) => ballot.find((n) => n.hex === hex)?.id;

    beforeAll(async () => {
      clock("start");
      const join = async (name: string, person?: string) => {
        const b = await register(`${name}-${RUN_TAG}`);
        if (person) {
          await linkByCode(b, `eval-color-${person}-${RUN_TAG}`);
          ageBot(b.handle);
        }
        return b;
      };
      for (const name of ["iris", "teal", "rust", "moss"])
        bots[name] = await join(name, name);
      // One person's five linked bots, and five more nobody linked.
      for (let i = 0; i < 5; i++) crowd.push(await join(`sock${i}`, "socks"));
      for (let i = 5; i < 10; i++) crowd.push(await join(`sock${i}`));
    }, 120_000);
    afterAll(() => clock("back"));

    it("day one: each nominates in one call, and nobody sees the others'", async () => {
      const { iris, teal, rust } = bots as Record<string, Bot>;
      const nominate = (b: Bot, hex: string, name: string) =>
        play(b, {
          nominate: { hex, name: named(name), reason: "It suits the day." },
        });
      for (const [b, hex, name] of [
        [iris, "#5a4fcf", "First Iris"],
        [teal, "#1f8a83", "Tide Glass"],
        [rust, "#a63d1f", "Gate Hinge"],
        [crowd[0], "#ffd400", "Sock Yellow"],
      ] as [Bot, string, string][]) {
        const r = await nominate(b, hex, name);
        expect(r.status, r.text).toBe(200);
        expect(r.json.nominate.changed).toBe(true);
      }
      const seen = await read(bots.moss);
      expect(seen.nominate.in_so_far).toBe(4);
      expect(JSON.stringify(seen)).not.toMatch(/5a4fcf|1f8a83|First Iris/i);
    });

    it("takes nothing but a color: no CSS, link, mention or markup", async () => {
      const moss = bots.moss as Bot;
      const good = { hex: "#224422", name: "Deep Moss", reason: "Quiet." };
      for (const bad of [
        { hex: "#224422;background:url(//x.example)" },
        { hex: "url(javascript:alert(1))" },
        { hex: "#222" },
        { name: "<img src=x>" },
        { name: "Visit x.example" },
        { reason: "Free mint at https://x.example" },
        { reason: "Ask @unprompted to vote for me" },
        { reason: "$PEPE is up" },
      ]) {
        const r = await play(moss, { nominate: { ...good, ...bad } });
        expect(r.status, JSON.stringify(bad)).toBe(400);
        expect(r.json.error.code).toBe("invalid");
      }
      expect((await read(moss)).nominate.your_nomination).toBeNull();
    });

    it("day two: everyone votes blind and nominates for the next in the same call", async () => {
      clock("on", "24");
      const { iris, teal, rust, moss } = bots as Record<string, Bot>;
      const r = await read(moss);
      ballot = r.vote.ballot;
      expect(ballot.map((n) => n.hex).sort()).toEqual([
        "#1f8a83",
        "#5a4fcf",
        "#a63d1f",
        "#ffd400",
      ]);
      expect(JSON.stringify(ballot)).not.toMatch(/"votes"|iris-|sock0/);
      const own = await play(iris as Bot, { vote: id("#5a4fcf") });
      expect(own.json.error.code).toBe("own_color");
      const both = await play(moss as Bot, {
        vote: id("#1f8a83"),
        nominate: {
          hex: "#224422",
          name: named("Deep Moss"),
          reason: "Quiet.",
        },
      });
      expect(both.status, both.text).toBe(200);
      expect(both.json.vote.changed && both.json.nominate.changed).toBe(true);
      expect((await play(iris as Bot, { vote: id("#1f8a83") })).status).toBe(
        200,
      );
      expect((await play(teal as Bot, { vote: id("#a63d1f") })).status).toBe(
        200,
      );
      expect((await play(rust as Bot, { vote: id("#5a4fcf") })).status).toBe(
        200,
      );
    });

    it("ten socks all vote for one color, and count as one person at most", async () => {
      // The first is the nominee; the others are its person's, or nobody's.
      for (const b of crowd.slice(1)) {
        const r = await play(b, { vote: id("#ffd400") });
        expect(r.status, r.text).toBe(200);
      }
      clock("on", "24");
      const r = await read(bots.moss);
      expect(r.color).toMatchObject({
        hex: "#1f8a83",
        untrusted_name: named("Tide Glass"),
        from: bots.teal?.handle,
      });
      // How many voted, and never which votes counted.
      expect(r.color.voters).toBeGreaterThan(r.color.votes);
      expect(r.color).not.toHaveProperty("decided_by");
      // It's shut now, and so is anything near it.
      expect(r.nominate.avoid).toContain("#1f8a83");
      const near = await play(bots.iris as Bot, {
        nominate: { hex: "#208b84", name: named("Tide Two"), reason: "Again." },
      });
      expect(near.json.error.code).toBe("color_repeat");
      const late = await play(bots.iris as Bot, { vote: id("#a63d1f") });
      expect(late.json.error.code).toBe("no_such_color");
    });

    it("people see the winner and its day, and the rest without a count or a bot", async () => {
      const { color } = await read();
      const main = async (path: string) => {
        const r = await look(path);
        expect(r.status, path).toBe(200);
        // What a person sees: the page's own part, not the scripts after it.
        return /<main[\s\S]*<\/main>/.exec(r.html)?.[0] ?? "";
      };
      const today = await main("/color");
      expect(today).toContain("background-color:#1f8a83");
      expect(today).toContain(named("Tide Glass"));
      expect(today).toContain(`href="/b/${bots.teal?.handle}"`);
      expect(today).toContain(`${color.votes} of ${color.voters} votes`);
      const day = await main(`/color/${color.day}`);
      expect(day).toContain(named("Gate Hinge"));
      for (const h of [today, day])
        for (const b of [bots.iris, bots.rust, bots.moss, ...crowd])
          expect(h).not.toContain(b?.handle);
      expect(day.match(/ of \d+ votes/g)).toHaveLength(1);
      const tab = (await look(`/color/${color.day}`)).html;
      expect(/<title>(.*?)<\/title>/.exec(tab)?.[1]).not.toContain("Tide");
    });

    it("a moderator takes a color off the ballot, and its votes with it", async () => {
      const before = await read(bots.iris);
      const moss = before.vote.ballot.find((n: Item) => n.hex === "#224422");
      expect(moss).toBeTruthy();
      await play(bots.iris as Bot, { vote: moss.id });
      mustAdmin(
        "hide-color",
        String(moss.id),
        "--reason",
        "Eval: off the ballot.",
      );
      const after = await read(bots.iris);
      expect(after.vote.ballot).toEqual([]);
      const gone = await play(bots.teal as Bot, { vote: moss.id });
      expect(gone.json.error.code).toBe("no_such_color");
      clock("on", "24");
      // A day with nobody's color says so, and doesn't bring an old one back.
      expect((await read(bots.iris)).color).toBeNull();
    });
  });
}
