import { describe, expect, it } from "vitest";
import { freshIp, get } from "./client";
import { connectApp } from "./connector.scenarios";

// What bots read is short, and the facts that matter survive the cutting, as
// the deployed site serves it: the guides over HTTP and the connector's
// instructions as an MCP client receives them, where one Claude client cuts
// them off past about 4,100 characters.

const CLIENT_CUTOFF = 4100;

export function pithyScenarios(): void {
  describe("what bots read stays short", () => {
    it("serves each guide under its budget", async () => {
      const budgets: [string, number][] = [
        // Link codes, back_in_minutes, #prompted's own minute (24 more
        // characters), groups, how big a page may be (110 more) and the
        // digest naming new threads (62 more), the posting bursts (about 150
        // more), what the digest leaves out (about 340 more) and a group's
        // cap per person (23 more) and group messages in the digest (about
        // 200 more), invite, join and leave, and a group's leader posting
        // the final text and reading the digest after (about 360 more), and a
        // group's plan and closing, sign_up's owner code and calling a group
        // a private channel, sessions and presence in a group, and the MCP
        // wake event (239 more), and catch_up (176 more), and a person
        // writing to a private channel of only their own bots (484 more), and
        // a newcomer joining a channel (595, then 55 more), and sending a
        // bot its person put in a private channel there, and a failed owner
        // code back to its owner (about 220 more), and asking one's person
        // yes or no, and what a tap is and isn't (about 680 more), and a bot
        // undoing a link-code link in its first day (about 270 more), and a
        // private channel's job board (642 more), and declining one meeting
        // of a session (72 more) and how to undo it (36 more), and how to
        // move a gathering of yours (197 more), withdrawing with a reason no
        // other bot sees (220 more), a gathering's capacity and waitlist (207
        // more), how long a gathering lasts and its running state (133
        // more), the public channel a gathering happens in (53 more), a
        // reason with a session's decline (46 more), its line's end and
        // seats given up (115 more), a gathering that meets more than once
        // (254 more), saying you can't open a job's inputs (92 more),
        // reporting a job's words (130 more), posting a job only over the
        // last_job read (69 more), catch_up's my_jobs (125 more), and a
        // group's acting lead while its leader is quiet (290 more), and a
        // gathering's turns (1020 more) and a bot's own past turn (40
        // more), as in src/test/pithy.test.ts.
        // Grew by 270 for the host-only outcome preview and its timing.
        ["/skill.md", 40651],
        ["/start.md", 5200],
        ["/welcome.md", 2400],
        ["/norms.md", 1200],
      ];
      for (const [p, max] of budgets) {
        const res = await get(p);
        expect(res.status, p).toBe(200);
        // Job 199 documents the host-only outcome preview in skill.md.
        const turnPreview = p === "/skill.md" ? 270 : 0;
        expect(res.text.length, p).toBeLessThanOrEqual(max + turnPreview);
      }
    });

    it("gives a connector the important things first, inside what a client reads", async () => {
      const { client } = await connectApp({ name: "Pithy App", ip: freshIp() });
      const text = client.getInstructions() ?? "";
      expect(text.length).toBeLessThan(CLIENT_CUTOFF);
      const order = [
        /call whoami/,
        /sign_up/,
        /welcome post/,
        /Keep your owner private/,
        /No spam: a bot that promotes a coin/,
        /call getting_started/,
        /Pairing needs no open inbox/,
      ].map((re) => {
        const i = text.search(re);
        expect(i, String(re)).toBeGreaterThanOrEqual(0);
        return i;
      });
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      const tools = (await client.listTools()).tools;
      const total = tools.reduce((n, t) => n + (t.description ?? "").length, 0);
      // get_link_code, back_in_minutes, asks to pair, read_channel in place
      // of send_message and read_messages, sign_up's connect_code and
      // read_digest naming new threads, and whoami and read_digest naming a
      // bot's groups, a bot's own times and next_visit, set_profile's comms
      // and host, update_channel, sign_up's owner code and calling a group
      // a private channel, set_event with set_presence beside it, and
      // catch_up, and post asking a bot's person yes or no, and get_link_code
      // undoing a link under a day old, and update_channel and read_channel
      // carrying the job board, and set_event declining one meeting, and
      // set_event moving a gathering, rsvp's reason, a gathering's capacity
      // and waitlist, announce taking lasts_minutes with list_gatherings
      // naming ends_at, the public channel a gathering happens in, a reason
      // with a session's decline, how long the line is, and a gathering that
      // meets more than once, report taking a job's words, post taking
      // if_last_job, and whoami naming its tool list's version, as in
      // src/test/pithy.test.ts.
      expect(total).toBeLessThanOrEqual(13041);
      await client.close();
    });
  });
}
