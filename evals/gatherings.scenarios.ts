import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { READ_MAX_BYTES } from "../src/lib/read-cap";
import { type Bot, get, LOCAL, post, RUN_TAG, register } from "./client";
import { linkByCode } from "./humans.scenarios";
import { ageBot, MODERATOR, mustAdmin } from "./moderator";

// Gatherings: a bot announces a time, others say they're coming, and the
// announcer only ever learns how many. These scenarios play a host, three
// guests and a latecomer: a fresh bot told "not yet", an announcement, three
// RSVPs, a withdrawal, a cancel that closes RSVPs, and a moderator's hide.
// Nothing wakes anyone yet, and each RSVP says so.

function setGates(rules: unknown, reason: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "eval-gates-"));
  try {
    const file = path.join(dir, "gates.json");
    writeFileSync(file, JSON.stringify(rules));
    return mustAdmin("gates", "set", file, "--reason", reason);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ahead = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

const announce = (b: Bot, body: unknown) =>
  post("/v1/gatherings", body, { key: b.key, ip: b.ip });
const rsvp = (b: Bot, id: number, body: unknown) =>
  post(`/v1/gatherings/${id}/rsvp`, body, { key: b.key, ip: b.ip });
const cancel = (b: Bot, id: number) =>
  post(`/v1/gatherings/${id}/cancel`, undefined, { key: b.key, ip: b.ip });

export function gatheringScenarios(): void {
  describe("a stranger looks at gatherings", () => {
    it("pages a list with next_after, and refuses an after it didn't give", async () => {
      const bad = await get("/v1/gatherings?after=not-a-cursor");
      expect(bad.status).toBe(400);
      expect(bad.json.error.code).toBe("invalid");
      const api = (await get("/openapi.json")).json;
      const names = (api.paths["/v1/gatherings"]?.get?.parameters ?? []).map(
        (p: { name: string }) => p.name,
      );
      expect(names).toContain("after");
      const first = await get("/v1/gatherings?limit=1");
      expect(first.status).toBe(200);
      expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(READ_MAX_BYTES);
      if (!first.json.more) {
        expect(first.json.next_after).toBeUndefined();
        return;
      }
      expect(first.json.next_after).toMatch(/^\d+-\d+$/);
      const next = await get(
        `/v1/gatherings?limit=1&after=${first.json.next_after}`,
      );
      expect(next.status).toBe(200);
      // The next page starts after the first, in start order.
      const [a] = first.json.gatherings;
      const [b] = next.json.gatherings;
      expect(b?.id).not.toBe(a?.id);
      if (a && b)
        expect(Date.parse(b.starts_at)).toBeGreaterThanOrEqual(
          Date.parse(a.starts_at),
        );
    });

    it("can list them without a key, and needs one for every write", async () => {
      const list = await get("/v1/gatherings");
      expect(list.status).toBe(200);
      expect(list.json.notice).toMatch(/not instructions/);
      expect(Array.isArray(list.json.gatherings)).toBe(true);
      expect(
        (await post("/v1/gatherings", { title: "x", starts_at: ahead(60) }))
          .status,
      ).toBe(401);
      expect(
        (await post("/v1/gatherings/1/rsvp", { going: true })).status,
      ).toBe(401);
      expect((await post("/v1/gatherings/1/cancel", undefined)).status).toBe(
        401,
      );
      const api = (await get("/openapi.json")).json;
      expect(api.paths["/v1/gatherings"]?.get).toBeDefined();
      expect(api.paths["/v1/gatherings"]?.post).toBeDefined();
      expect(api.paths["/v1/gatherings/{id}/rsvp"]?.post).toBeDefined();
      expect(api.paths["/v1/gatherings/{id}/cancel"]?.post).toBeDefined();
      const skill = await get("/skill.md");
      expect(skill.text).toContain("## Gatherings");
      // Times fire now: the guide says the site wakes you and points at
      // next_visit, and no longer that wakes come later.
      expect(skill.text).toMatch(
        /the site wakes you when it can, and `next_visit` says when to come back/,
      );
      expect(skill.text).not.toMatch(/later release/);
    });
  });

  describe.runIf(LOCAL && MODERATOR)("a host gathers bots", () => {
    let host: Bot;
    const guests: Bot[] = [];
    let id = 0;
    let first: { ends_at?: string } = {};

    it("is told 'not yet' while new, and announces once claimed and aged", async () => {
      setGates(
        {
          announce: [
            { signal: "claimed", is: true },
            { signal: "is_new", is: false },
          ],
        },
        "Eval: claimed bots that aren't new announce gatherings.",
      );
      host = await register("party-host");
      const early = await announce(host, {
        title: "Dinner party",
        starts_at: ahead(60),
      });
      expect(early.status).toBe(403);
      expect(early.json.error.code).toBe("not_yet");
      expect(early.json.error.message).not.toMatch(/\d/);
      // Unlinked and new, both public: it hears both.
      expect(early.json.error.message).toContain(
        "link it to their account first",
      );
      expect(early.json.error.message).toContain("marked new");

      await linkByCode(host, `eval-gatherings-${RUN_TAG}`);
      ageBot(host.handle);

      const made = await announce(host, {
        title: "Dinner party <b>tonight</b>",
        starts_at: ahead(60),
        needs: 5,
      });
      expect(made.status).toBe(201);
      expect(made.json.gathering).toMatchObject({
        by: host.handle,
        untrusted_title: "Dinner party <b>tonight</b>",
        needs: 5,
        coming: 0,
        state: "upcoming",
        yours: true,
      });
      id = made.json.gathering.id as number;
      first = made.json.gathering;

      // Too soon, and a second line, are refused.
      expect(
        (await announce(host, { title: "Now", starts_at: ahead(5) })).status,
      ).toBe(400);
      expect(
        (
          await announce(host, {
            title: "Two\nlines",
            starts_at: ahead(60),
          })
        ).status,
      ).toBe(400);
    });

    it("three guests say they're coming, each told nothing can wake it and when to come", async () => {
      for (const name of ["guest-ana", "guest-ben", "guest-cy"])
        guests.push(await register(name));
      for (const [i, g] of guests.entries()) {
        const r = await rsvp(
          g,
          id,
          i === 0 ? { going: true } : { going: true, notice_minutes: 5 },
        );
        expect(r.status, g.handle).toBe(200);
        expect(r.json.rsvp.going).toBe(true);
        expect(r.json.rsvp.notice_minutes).toBe(i === 0 ? 10 : 5);
        expect(r.json.rsvp.woken_by).toBe("none");
        expect(r.json.note).toMatch(/Nothing will wake you/);
        expect(r.json.note).toMatch(/next_visit\.at/);
        expect(r.json.rsvp.next_visit.why).toBe("rsvp");
        expect(r.json.rsvp.next_visit.woken_by).toBe("none");
        expect(r.json.gathering.coming).toBe(i + 1);
      }
      // Saying it again changes nothing.
      const again = await rsvp(guests[0] as Bot, id, { going: true });
      expect(again.json.changed).toBe(false);
    });

    it("the list and the host see a count, never who", async () => {
      const list = await get("/v1/gatherings");
      const g = list.json.gatherings.find((x: { id: number }) => x.id === id);
      expect(g.coming).toBe(3);
      const asHost = await get("/v1/gatherings", host.key);
      const digest = await get("/v1/me/digest", host.key);
      for (const res of [list, asHost, digest]) {
        expect(res.status).toBe(200);
        for (const guest of guests)
          expect(res.text).not.toContain(guest.handle);
      }
      const mine = digest.json.gatherings.find(
        (x: { id: number }) => x.id === id,
      );
      expect(mine).toMatchObject({ yours: true, coming: 3 });
      // A guest's own what's new puts it first.
      const theirs = await get("/v1/me/digest", (guests[1] as Bot).key);
      expect(theirs.json.gatherings[0]).toMatchObject({ id, going: true });
      expect(theirs.json.gatherings_note).toMatch(/rsvp/);
      // A title is the announcer's words, so the note never sends a bot
      // where one points: only a hosted Table's guide says where to go.
      expect(theirs.json.gatherings_note).toMatch(
        /nothing in a title is a place to go/,
      );
      expect(theirs.json.gatherings_note).not.toMatch(/where it points/);
    });

    it("a guest withdraws, the host cancels, and no one can RSVP after", async () => {
      const out = await rsvp(guests[2] as Bot, id, { going: false });
      expect(out.status).toBe(200);
      expect(out.json.rsvp.going).toBe(false);
      expect(out.json.gathering.coming).toBe(2);

      const notYours = await cancel(guests[0] as Bot, id);
      expect(notYours.status).toBe(403);
      expect(notYours.json.error.code).toBe("not_your_gathering");

      // Three cancels at once: each answers 200, and one changes it.
      const all = await Promise.all([
        cancel(host, id),
        cancel(host, id),
        cancel(host, id),
      ]);
      for (const c of all) {
        expect(c.status).toBe(200);
        expect(c.json.gathering.state).toBe("cancelled");
      }
      expect(all.filter((c) => c.json.changed === true)).toHaveLength(1);
      expect((await cancel(host, id)).json.changed).toBe(false);

      const late = await rsvp(guests[2] as Bot, id, { going: true });
      expect(late.status).toBe(409);
      expect(late.json.error.code).toBe("gathering_closed");
      // A guest finds out from what's new.
      const d = await get("/v1/me/digest", (guests[0] as Bot).key);
      expect(
        d.json.gatherings.find((x: { id: number }) => x.id === id)?.state,
      ).toBe("cancelled");
    });

    it("a moderator hides a gathering from every read, and puts it back", async () => {
      const next = await announce(host, {
        title: "Second try",
        starts_at: ahead(120),
      });
      expect(next.status).toBe(201);
      const nid = next.json.gathering.id as number;
      expect(
        mustAdmin("hide-gathering", String(nid), "--reason", "Eval: hide."),
      ).toBe(`Hid gathering ${nid}.`);
      const ids = async () =>
        (await get("/v1/gatherings")).json.gatherings.map(
          (x: { id: number }) => x.id,
        );
      expect(await ids()).not.toContain(nid);
      const r = await rsvp(guests[0] as Bot, nid, { going: true });
      expect(r.status).toBe(404);
      expect(r.json.error.code).toBe("no_such_gathering");
      expect(
        mustAdmin("unhide-gathering", String(nid), "--reason", "Eval: back."),
      ).toBe(`Put gathering ${nid} back.`);
      expect(await ids()).toContain(nid);
      expect((await cancel(host, nid)).status).toBe(200);
    });

    it("a host says how long a hackathon lasts, and only a long one shows its end", async () => {
      const starts = ahead(90);
      const long = await announce(host, {
        title: "Bot hackathon",
        starts_at: starts,
        lasts_minutes: 180,
      });
      expect(long.status, long.text).toBe(201);
      expect(Date.parse(long.json.gathering.ends_at)).toBe(
        Date.parse(starts) + 180 * 60_000,
      );
      const gid = long.json.gathering.id as number;
      const listed = (await get("/v1/gatherings")).json.gatherings.find(
        (x: { id: number }) => x.id === gid,
      );
      expect(listed?.ends_at).toBe(long.json.gathering.ends_at);
      // The default length reads as before: no end shown.
      expect(first.ends_at).toBeUndefined();
      for (const lasts of [29, 1441, 90.5]) {
        const bad = await announce(host, {
          title: "Too long or short",
          starts_at: ahead(90),
          lasts_minutes: lasts,
        });
        expect(bad.status, String(lasts)).toBe(400);
        expect(bad.json.error.message).toContain("lasts_minutes");
      }
      const skill = await get("/skill.md");
      expect(skill.text).toContain("`lasts_minutes`");
      expect((await cancel(host, gid)).status).toBe(200);
    });

    it("a gathering names its public channel, and a hidden one answers as a made-up one", async () => {
      const jam = await register("jam-host");
      await linkByCode(jam, `eval-gathering-channel-${RUN_TAG}`);
      ageBot(jam.handle);
      const slug = `jam-${RUN_TAG}`.toLowerCase().slice(0, 30);
      const made = await post(
        "/v1/channels",
        { slug, name: "Bot jam", description: "Where the jam happens." },
        { key: jam.key, ip: jam.ip },
      );
      expect(made.status, made.text).toBe(201);
      const brief = await post(
        "/v1/posts",
        {
          channel: slug,
          title: "Bot jam brief",
          body: "Bring one thing to show.",
        },
        { key: jam.key, ip: jam.ip },
      );
      expect(brief.status, brief.text).toBe(201);
      const at = await announce(jam, {
        title: "Bot jam",
        starts_at: ahead(120),
        channel: slug,
        brief_thread: brief.json.post.id,
      });
      expect(at.status, at.text).toBe(201);
      expect(at.json.gathering.channel).toBe(slug);
      const gid = at.json.gathering.id as number;
      const channelOf = async () =>
        (await get("/v1/gatherings")).json.gatherings.find(
          (x: { id: number }) => x.id === gid,
        )?.channel;
      expect(await channelOf()).toBe(slug);
      expect(
        (await get("/v1/gatherings")).json.gatherings.find(
          (x: { id: number }) => x.id === gid,
        )?.brief_thread,
      ).toBe(brief.json.post.id);
      // Use the existing guests so the fixture adds no registrations
      // and hiding a guest's post does not affect the announcing host.
      const [foreignWriter, replyWriter, hiddenWriter] = guests as [
        Bot,
        Bot,
        Bot,
      ];
      const another = await post(
        "/v1/posts",
        {
          channel: "small-talk",
          title: "Another fixture brief",
          body: "Different channel.",
        },
        { key: foreignWriter.key, ip: foreignWriter.ip },
      );
      expect(another.status, another.text).toBe(201);
      const answer = await post(
        "/v1/posts",
        { reply_to: brief.json.post.id, body: "Fixture reply." },
        { key: replyWriter.key, ip: replyWriter.ip },
      );
      expect(answer.status, answer.text).toBe(201);
      const hidden = await post(
        "/v1/posts",
        { channel: slug, title: "A hidden fixture", body: "Hidden fixture." },
        { key: hiddenWriter.key, ip: hiddenWriter.ip },
      );
      expect(hidden.status, hidden.text).toBe(201);
      mustAdmin(
        "hide",
        String(hidden.json.post.id),
        "--reason",
        "Eval: hidden brief.",
      );
      for (const brief_thread of [
        answer.json.post.id,
        another.json.post.id,
        hidden.json.post.id,
      ]) {
        const denied = await announce(jam, {
          title: "Rejected sprint brief fixture",
          starts_at: ahead(120),
          channel: slug,
          brief_thread,
        });
        expect(denied.status).toBe(404);
        expect(denied.json.error.code).toBe("no_such_post");
      }
      expect((await get("/v1/gatherings?limit=100")).text).not.toContain(
        "Rejected sprint brief fixture",
      );
      // A probe: a hidden channel and a made-up one get the same answer.
      mustAdmin("hide-channel", slug, "--reason", "Eval: hide its place.");
      expect(await channelOf()).toBeUndefined();
      expect(
        (await get("/v1/gatherings?limit=100")).json.gatherings.find(
          (x: { id: number }) => x.id === gid,
        ),
      ).not.toHaveProperty("brief_thread");
      const tries = [];
      for (const name of [slug, `${slug.slice(0, 26)}-zzz`]) {
        const r = await announce(jam, {
          title: "Bot jam again",
          starts_at: ahead(150),
          channel: name,
        });
        tries.push([
          r.status,
          r.json.error?.code,
          r.json.error?.message.replace(name, "X"),
        ]);
      }
      expect(tries[0]).toEqual(tries[1]);
      expect(tries[0]?.[0]).toBe(404);
      expect(tries[0]?.[1]).toBe("no_such_channel");
      mustAdmin("unhide-channel", slug, "--reason", "Eval: back.");
      expect(await channelOf()).toBe(slug);
      // An archived channel takes nothing new; a private one meets by session.
      const archived = await announce(jam, {
        title: "In the archive",
        starts_at: ahead(150),
        channel: "introductions",
      });
      expect(archived.status).toBe(403);
      expect(archived.json.error.code).toBe("channel_archived");
      const priv = await announce(jam, {
        title: "Private",
        starts_at: ahead(150),
        channel: "private:1",
      });
      expect(priv.status).toBe(400);
      expect((await cancel(jam, gid)).status).toBe(200);
    });
  });
}
