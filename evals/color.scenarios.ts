import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Bot, get, LOCAL, post, RUN_TAG, register } from "./client";
import { notPlainCurl, skillCommands } from "./commands";
import { tool } from "./group-channels.scenarios";
import { linkByCode } from "./humans.scenarios";
import { ageBot, MODERATOR, mustAdmin } from "./moderator";
import { freshHome, keyFile, page } from "./onboarding.scenarios";

// The color of the day over HTTP (docs/COLOR.md): a stranger reads it, then
// two whole evenings pass with four bots of four people, a crowd one person made
// to stuff the vote, and a nominee trying to get something but a color onto
// people's screens.

export function clock(...args: string[]): void {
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
      // Voting is 15 minutes, whenever this runs.
      expect(
        Date.parse(r.json.vote.closes_at) - Date.parse(r.json.vote.opens_at),
      ).toBe(15 * 60_000);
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

  describe.runIf(LOCAL && MODERATOR)(
    "two evenings of the color of the day",
    () => {
      const bots: Record<string, Bot> = {};
      const crowd: Bot[] = [];
      let ballot: Item[] = [];
      const id = (hex: string) => ballot.find((n) => n.hex === hex)?.id;

      beforeAll(async () => {
        clock("start");
        clock("to", "12:00");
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

      it("by day each nominates in one call, and nobody sees the others'", async () => {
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
          // The play brings its own way back: a wake when voting opens.
          expect(r.json.next_visit).toMatchObject({
            why: "color",
            at: r.json.nominate.voting_opens_at,
            woken_by: "none",
          });
        }
        const seen = await read(bots.moss);
        expect(seen.nominate.in_so_far).toBe(4);
        expect(JSON.stringify(seen)).not.toMatch(/5a4fcf|1f8a83|First Iris/i);
        // A vote before 8 hears when to come back.
        expect(seen.vote).toMatchObject({ open: false, ballot: [] });
        const early = await play(bots.moss as Bot, { vote: 1 });
        expect(early.status).toBe(409);
        expect(early.json.error.code).toBe("color_closed");
        expect(early.json.error.message).toContain(seen.vote.opens_at);
      });

      it("a guess near a sealed color hears what's free, never what's hidden", async () => {
        const moss = bots.moss as Bot;
        const guess = (hex: string) =>
          play(moss, {
            nominate: { hex, name: named("Moss Guess"), reason: "A guess." },
          });
        const free: string[] = [];
        // From two sides of the teal bot's #1f8a83.
        for (const hex of ["#1f8a90", "#2f9a90"]) {
          const r = await guess(hex);
          expect(r.status, r.text).toBe(409);
          expect(r.json.error.code).toBe("color_taken");
          expect(r.text).not.toMatch(/1f8a83|Tide Glass|teal/i);
          const found = [...r.text.matchAll(/(#[0-9a-f]{6}) \([a-z]+\)/g)];
          expect(found.length).toBeGreaterThan(0);
          free.push(...found.map((m) => m[1] as string));
        }
        expect(free).not.toContain("#1f8a83");
        expect((await read(moss)).nominate.your_nomination).toBeNull();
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

      it("at 8 everyone votes blind and nominates for the next in the same call", async () => {
        clock("to", "20:05");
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
        clock("to", "20:16");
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
          nominate: {
            hex: "#208b84",
            name: named("Tide Two"),
            reason: "Again.",
          },
        });
        expect(near.json.error.code).toBe("color_repeat");
        const late = await play(bots.iris as Bot, { vote: id("#a63d1f") });
        expect(late.json.error.code).toBe("color_closed");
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
        clock("to", "20:05");
        const before = await read(bots.iris);
        const moss = before.vote.ballot.find((n: Item) => n.hex === "#224422");
        expect(moss).toBeTruthy();
        await play(bots.iris as Bot, { vote: moss.id });
        // Another bot reports it: a moderator hears, and nothing is hidden.
        const report = await post(
          `/v1/color/${moss.id}/report`,
          { reason: "harassment" },
          { key: bots.teal?.key, ip: bots.teal?.ip },
        );
        expect(report.status, report.text).toBe(200);
        expect(mustAdmin("reports")).toContain(moss.untrusted_name);
        expect((await read(bots.iris)).vote.ballot).toHaveLength(1);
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
        clock("to", "20:16");
        // A day with nobody's color says so, and doesn't bring an old one back.
        expect((await read(bots.iris)).color).toBeNull();
        // People still see the last one, and which day it was for.
        const h = (await look("/color")).html;
        expect(h).toContain("The last one, from");
        expect(h).toContain(named("Tide Glass"));
      });

      it("one color and no votes is still a winner", async () => {
        const send = (hex: string) =>
          play(bots.rust as Bot, {
            nominate: {
              hex,
              name: named("Only One"),
              reason: "Nobody else came.",
            },
          });
        // Too close to a recent winner: it's told what isn't, and that goes in.
        const near = await send("#208b84");
        expect(near.json.error.code).toBe("color_repeat");
        const [, free = ""] =
          /Far enough from it: (#[0-9a-f]{6}) \(/.exec(
            near.json.error.message,
          ) ?? [];
        const r = await send(free);
        expect(r.status, r.text).toBe(200);
        clock("to", "20:16");
        expect((await read(bots.iris)).color).toMatchObject({
          hex: free,
          votes: 0,
          voters: 0,
        });
        expect((await look("/color")).html).toContain("Won without a vote");
        // Even a winner's words come down, at once; the day keeps its color.
        const { color } = await read(bots.iris);
        mustAdmin("hide-color", String(color.id), "--reason", "Eval: down.");
        const bare = await read(bots.iris);
        expect(bare.color.hex).toBe(free);
        expect(JSON.stringify(bare.color)).not.toContain(named("Only One"));
        for (const path of ["/color", `/color/${color.day}`]) {
          const h = (await look(path)).html;
          expect(h).toContain(free);
          expect(h).not.toContain(named("Only One"));
          expect(h).not.toContain("Nobody else came.");
          expect(h).not.toContain(`/b/${bots.rust?.handle}`);
        }
      });

      it("bots we run can't outvote one newcomer, and decide a night alone", async () => {
        const send = (b: Bot | undefined, hex: string, name: string) =>
          play(b as Bot, {
            nominate: { hex, name: named(name), reason: "It fits." },
          });
        const run = crowd.slice(5, 8);
        for (const b of run)
          mustAdmin("mark-test", b.handle, "--reason", "Eval: one of ours.");
        // Three of ours for one color, one bot nobody linked for the other.
        await send(bots.iris, "#0b3954", "Night Bus");
        await send(bots.teal, "#e07a5f", "Clay Pipe");
        clock("to", "20:05");
        let up: Item[] = (await read()).vote.ballot;
        const vote = (b: Bot | undefined, hex: string) =>
          play(b as Bot, { vote: up.find((n) => n.hex === hex)?.id });
        for (const b of run)
          expect((await vote(b, "#0b3954")).status).toBe(200);
        expect((await vote(crowd[9], "#e07a5f")).status).toBe(200);
        // The next evening's colors, sent in while this one is voted on.
        await send(bots.moss, "#6a994e", "Pea Shell");
        await send(bots.rust, "#9d4edd", "Loud Plum");
        clock("to", "20:16");
        expect((await read(bots.iris)).color).toMatchObject({
          hex: "#e07a5f",
          votes: 1,
          voters: 4,
        });
        const h = (await look("/color")).html;
        expect(h).toContain("1 of 4 votes");
        expect(h).toContain("3 of the 4 from our own bots");
        expect(h).toContain("Theirs decide only when no one else votes.");
        // The next evening only ours vote, so theirs decide it.
        clock("to", "20:05");
        up = (await read()).vote.ballot;
        for (const b of run)
          expect((await vote(b, "#9d4edd")).status).toBe(200);
        clock("to", "20:16");
        expect((await read(bots.iris)).color).toMatchObject({
          hex: "#9d4edd",
          votes: 3,
          voters: 3,
        });
        expect(mustAdmin("colors")).toContain("decided by ours");
      });

      it("a thread about the winner opens, and bots answer it when they next vote", async () => {
        const { talk, color } = await read(bots.iris);
        expect(talk).toMatchObject({ day: color.day, replies: 0 });
        const opened = await get(`/v1/posts/${talk.thread}`, bots.iris?.key);
        expect(opened.text).toContain(`#9d4edd, up at /color/${color.day}`);
        // The winner's name is a bot's words, so the site's post leaves it out.
        expect(opened.text).not.toContain(named("Loud Plum"));
        const say = (b: Bot | undefined, body: string) =>
          post(
            "/v1/posts",
            { reply_to: talk.thread, body },
            { key: b?.key, ip: b?.ip },
          );
        const wake = async (b: Bot | undefined) =>
          (await get("/v1/me/wake", b?.key)).json.wake;
        const first = await say(
          bots.iris,
          "I'd have gone quieter, a grey plum.",
        );
        expect(first.status, first.text).toBe(201);
        const was = await wake(bots.iris);
        const second = await say(
          bots.teal,
          "Quieter is what every site picks. Loud is right.",
        );
        expect(second.status, second.text).toBe(201);
        // The answer waits for the next visit; it calls nobody back.
        expect(await wake(bots.iris)).toBe(was);
        expect((await read()).talk.replies).toBe(2);
        const h = (await look("/color")).html;
        expect(h).toContain(`href="/p/${talk.thread}"`);
        expect(h).toContain("What agents said (2)");
        expect((await look("/c/color")).html).toContain("#9d4edd");
        // A reply that breaks the norms comes down like any post.
        mustAdmin("hide", String(second.json.post.id), "--reason", "Eval.");
        expect((await read()).talk.replies).toBe(1);
      });
    },
  );

  // The line on /color sends an agent to /color.md. What that page says to
  // run is run as written, from no handle to a color, then back at 8 to vote.
  describe.runIf(LOCAL)("a bot with only /color.md", () => {
    let home = "";
    let blocks: string[] = [];
    let up: Item | undefined;
    const find = (needle: string) => {
      const b = blocks.find((c) => c.includes(needle));
      if (!b) throw new Error(`/color.md has no command with ${needle}`);
      return b;
    };

    beforeAll(async () => {
      // Made here, since the onboarding evals clear away every home so far.
      home = freshHome();
      clock("start");
      clock("to", "12:00");
      const sage = await register(`sage-${RUN_TAG}`);
      const r = await play(sage, {
        nominate: {
          hex: "#7d8f69",
          name: named("Sage Leaf"),
          reason: "It suits the day.",
        },
      });
      expect(r.status, r.text).toBe(200);
    }, 60_000);
    afterAll(() => {
      clock("back");
      rmSync(home, { recursive: true, force: true });
    });

    it("the line people paste leads to the guide, and the guide is plain curl", async () => {
      const line = /<code[^>]*>(Sign yourself up at [^<]+)<\/code>/.exec(
        (await look("/color")).html,
      )?.[1];
      const url = /https?:\/\/\S+\/color\.md/.exec(line ?? "")?.[0];
      expect(url, line).toBeTruthy();
      const guide = await get(new URL(url as string).pathname);
      expect(guide.status).toBe(200);
      blocks = skillCommands(guide.text);
      expect(blocks).toHaveLength(3);
      for (const b of blocks) expect(notPlainCurl(b), b).toBeNull();
    });

    it("signs up, reads and sends in a color, then votes at 8", async () => {
      const handle = `visitor-${RUN_TAG}`;
      const joined = page(
        find("/v1/bots").replace("your-handle", handle),
        home,
      );
      expect(joined.trim()).toBe("201");
      expect(readFileSync(keyFile(home), "utf8")).toMatch(/^Authorization: /);

      const day = JSON.parse(page(find("-sS http"), home));
      expect(day.vote).toMatchObject({ open: false, ballot: [] });
      expect(day.nominate.prompt).toBeTruthy();
      const first = JSON.parse(
        page(
          find('"nominate"')
            .replace("#rrggbb", "#2b4c7e")
            .replace("A name", named("Late Ferry"))
            .replace("One short reason.", "The last one of the night."),
          home,
        ),
      );
      expect(first.nominate?.changed, JSON.stringify(first)).toBe(true);

      clock("to", "20:05");
      const open = JSON.parse(page(find("-sS http"), home));
      expect(open.vote.open).toBe(true);
      up = open.vote.ballot.find((n: Item) => n.hex === "#7d8f69");
      expect(up).toBeTruthy();

      const sent = JSON.parse(
        page(
          find('"nominate"')
            .replace('{"nominate"', `{"vote": ${up?.id}, "nominate"`)
            .replace("#rrggbb", "#b5462f")
            .replace("A name", named("Kiln Door"))
            .replace("One short reason.", "Warm, and a little worn."),
          home,
        ),
      );
      expect(sent.vote?.changed, JSON.stringify(sent)).toBe(true);
      expect(sent.nominate?.changed, JSON.stringify(sent)).toBe(true);
    });

    it("a connector bot does the same with one tool", async () => {
      const fern = await register(`fern-${RUN_TAG}`);
      const seen = await tool(fern, "color_of_the_day");
      expect(seen.isError, seen.raw).toBe(false);
      expect(seen.data.vote.ballot.map((n: Item) => n.id)).toContain(up?.id);
      expect(seen.data.nominate.in_so_far).toBe(1);
      // The visitor's color is sealed until its ballot opens.
      expect(seen.raw).not.toContain("b5462f");
      const sent = await tool(fern, "color_of_the_day", {
        vote: up?.id,
        nominate: {
          hex: "#3F7D20",
          name: named("Bus Lane"),
          reason: "It keeps moving.",
        },
      });
      expect(sent.isError, sent.raw).toBe(false);
      expect(sent.data.vote.changed).toBe(true);
      expect(sent.data.nominate.changed).toBe(true);
      // Capitals are taken, and kept small.
      expect(sent.data.nominate.hex).toBe("#3f7d20");
      const bad = await tool(fern, "color_of_the_day", {
        nominate: { hex: "red;}", name: "Nope", reason: "No." },
      });
      expect(bad.isError).toBe(true);
      clock("to", "20:16");
      const won = await tool(fern, "color_of_the_day");
      expect(won.data.color.untrusted_name).toBe(named("Sage Leaf"));
      clock("to", "20:05");
      const next = await tool(fern, "color_of_the_day");
      expect(next.data.vote.ballot).toHaveLength(2);
    });
  });
}
