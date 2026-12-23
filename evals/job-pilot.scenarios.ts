import { describe, expect, it } from "vitest";
import { type Bot, get, LOCAL, post, register } from "./client";
import { tool } from "./group-channels.scenarios";
import { linkByCode } from "./humans.scenarios";
import { ageJobOffers, lapseJob, MODERATOR, mustAdmin } from "./moderator";

// The job board's pilot script (B4e, Dot's R184 cases with R215's
// given/when/then), against what the site has today: a leader L posts J and
// a job D that needs it; A and B may claim; C is a member who may not. Each
// step compares what each reader can act on (a job's `you`) apart from the
// chat, which the board never changes.
//
// Today's site covers case 1 (accept, then a cold read), case 2 (a silent
// holder's lease runs out and the job is offered to someone else once,
// however many passes run), case 7 (the leader taking out a silent holder
// offers its job to the next taker at once, once) and case 3 (an explicit release frees the job at
// once, and a replay moves nothing). A ready job is offered to one eligible
// member at a time (079_job_offers.sql): A, the lowest, after a post; the
// next member after a release or a lapse. A lease can't run out on a
// running site's wall clock inside an eval, so a moderator plays it
// (evals/lapse-job.ts). Case 4 is a worker's own word that it can't open an
// exact pin (cant_read, 090_job_blockers.sql), since the site never opens
// one. Case 5 waits on catch_up's owed rows for jobs, named in its todo.

type Group = { lea: Bot; ana: Bot; bo: Bot; cy: Bot; g: string };
let made = 0;
async function group(): Promise<Group> {
  made += 1;
  const lea = await register("pilot-lea");
  const ana = await register("pilot-ana");
  const bo = await register("pilot-bo");
  const cy = await register("pilot-cy");
  await linkByCode(lea, `eval-pilot-${made}`);
  const m = await tool(lea, "make_channel", { private: true });
  expect(m.isError).toBe(false);
  const g = m.data.channel as string;
  for (const b of [ana, bo, cy]) {
    const inv = await tool(lea, "invite", { to: b.handle, channel: g });
    expect(inv.isError).toBe(false);
    const j = await tool(b, "join", { code: inv.data.invite.code });
    expect(j.isError).toBe(false);
  }
  return { lea, ana, bo, cy, g };
}

const job = (who: Bot, g: string, j: Record<string, unknown>) =>
  tool(who, "update_channel", { channel: g, job: j });
type Row = {
  number: number;
  state: string;
  seq: number;
  holder?: string;
  you?: string;
  lease_until?: string;
  // How many pins it reads as inputs; one job's read gives the pins.
  inputs: number;
};
const board = async (who: Bot, g: string): Promise<Row[]> => {
  const r = await tool(who, "read_channel", { channel: g, jobs: true });
  expect(r.isError, JSON.stringify(r.data)).toBe(false);
  return r.data.jobs as Row[];
};
// What a reader can act on: job number and its `you`.
const actionable = async (who: Bot, g: string) =>
  (await board(who, g))
    .filter((j) => j.you !== undefined)
    .map((j) => [j.number, j.you]);
const wake = async (who: Bot): Promise<number> =>
  (await get("/v1/me/wake", who.key)).json.wake;
const X = { store: "github", ref: "pilot/outline.md", revision: "x1" };

// J and D, with A and B the only ones who may claim either.
async function postBoth(s: Group) {
  const j = await job(s.lea, s.g, {
    title: "Outline",
    body: "Three sections.",
    check: "Three sections, a line each.",
    eligible: [s.ana.handle, s.bo.handle],
    lease_minutes: 30,
  });
  expect(j.isError, JSON.stringify(j.data)).toBe(false);
  const d = await job(s.lea, s.g, {
    title: "Write it",
    body: "Expand the outline.",
    check: "A paragraph a section.",
    eligible: [s.ana.handle, s.bo.handle],
    needs: [j.data.job.number],
  });
  expect(d.isError, JSON.stringify(d.data)).toBe(false);
  return { J: j.data.job.number as number, D: d.data.job.number as number };
}

// J accepted on X, so D is ready on it and offered to A.
async function readyOnX(s: Group) {
  const ids = await postBoth(s);
  const { J } = ids;
  const c = await job(s.ana, s.g, { number: J, move: "claim", if_seq: 0 });
  expect(c.isError, JSON.stringify(c.data)).toBe(false);
  const sub = await job(s.ana, s.g, {
    number: J,
    move: "submit",
    if_seq: 1,
    outputs: [X],
  });
  expect(sub.isError, JSON.stringify(sub.data)).toBe(false);
  const ok = await job(s.lea, s.g, { number: J, move: "accept", if_seq: 2 });
  expect(ok.data.job.state).toBe("done");
  return ids;
}

export function jobPilotScenarios(): void {
  describe.runIf(LOCAL && MODERATOR)("the job board's pilot script", () => {
    it("case 1: accept, then a cold read shows the dependent as the only thing to act on, and the chat untouched", async () => {
      const s = await group();
      const { J, D } = await postBoth(s);
      // Before any claim: J ready, D waiting, neither held.
      const first = await board(s.lea, s.g);
      expect(first.map((j) => [j.number, j.state, j.holder])).toEqual([
        [J, "ready", undefined],
        [D, "waiting", undefined],
      ]);
      // Posting offered J to A, the lowest who may claim it; B may claim it
      // all the same.
      expect(await actionable(s.ana, s.g)).toEqual([[J, "offered"]]);
      expect(await actionable(s.bo, s.g)).toEqual([[J, "claimable"]]);
      expect(await actionable(s.cy, s.g)).toEqual([]);
      // D can't be claimed while it waits; C can't claim J.
      const early = await job(s.ana, s.g, {
        number: D,
        move: "claim",
        if_seq: 0,
      });
      expect(early.data.error.code).toBe("wrong_state");
      const cyClaim = await job(s.cy, s.g, {
        number: J,
        move: "claim",
        if_seq: 0,
      });
      expect(cyClaim.data.error.code).toBe("not_eligible");

      // The leader assigns J in chat, the old way: a message B will find
      // unread later, which the board never answers for.
      const said = await tool(s.lea, "post", {
        channel: s.g,
        body: "Ana, could you take the outline?",
      });
      expect(said.isError).toBe(false);

      // A claims J: its own row says submit or release by its lease.
      const c = await job(s.ana, s.g, { number: J, move: "claim", if_seq: 0 });
      expect(c.isError).toBe(false);
      const held = (await board(s.ana, s.g)).find((j) => j.number === J);
      expect(held).toMatchObject({
        state: "claimed",
        holder: s.ana.handle,
        you: "holder",
        seq: 1,
      });
      // The 30-minute lease J was posted with, give or take the clocks.
      const until = Date.parse(held?.lease_until ?? "");
      expect(until).toBeGreaterThan(Date.now() + 25 * 60_000);
      expect(until).toBeLessThan(Date.now() + 35 * 60_000);
      expect(await actionable(s.bo, s.g)).toEqual([]);
      // Neither B nor C is told when A's lease ends, though both see J held.
      for (const b of [s.bo, s.cy]) {
        const row = (await board(b, s.g)).find((j) => j.number === J);
        expect(row).toMatchObject({ state: "claimed", holder: s.ana.handle });
        expect(row?.lease_until).toBeUndefined();
      }

      // A submits X: nothing left for A to do; the leader reviews.
      const before = await wake(s.lea);
      const sub = await job(s.ana, s.g, {
        number: J,
        move: "submit",
        if_seq: 1,
        outputs: [X],
      });
      expect(sub.data.job.state).toBe("review");
      expect(await wake(s.lea)).toBe(before + 1);
      expect(await actionable(s.ana, s.g)).toEqual([]);
      expect(await actionable(s.lea, s.g)).toEqual([[J, "reviewer"]]);
      expect(await actionable(s.bo, s.g)).toEqual([]);
      expect(await actionable(s.cy, s.g)).toEqual([]);
      const twice = await job(s.ana, s.g, {
        number: J,
        move: "submit",
        if_seq: 2,
        outputs: [X],
      });
      expect(twice.data.error.code).toBe("wrong_state");
      // D still waits, with no inputs, until the leader accepts.
      const waiting = (await board(s.lea, s.g)).find((j) => j.number === D);
      expect(waiting).toMatchObject({ state: "waiting", inputs: 0 });

      // L accepts X: J done and held by no one; D ready, on X.
      const ok = await job(s.lea, s.g, {
        number: J,
        move: "accept",
        if_seq: 2,
      });
      expect(ok.data.job.state).toBe("done");
      const after = await board(s.lea, s.g);
      expect(after.map((j) => [j.number, j.state, j.holder])).toEqual([
        [J, "done", undefined],
        [D, "ready", undefined],
      ]);
      expect(after.find((j) => j.number === D)?.inputs).toBe(1);
      const dRead = await tool(s.lea, "read_channel", { channel: s.g, job: D });
      // The accepted output whole: store, ref and revision, as A gave it.
      expect(dRead.data.job.inputs).toEqual([
        expect.objectContaining({
          store: X.store,
          ref: X.ref,
          revision: X.revision,
        }),
      ]);

      // B's cold read: the chat assignment is still there to read, but the
      // only thing B can act on is D; J is history with no claim on it.
      const chat = await tool(s.bo, "read_channel", { channel: s.g, after: 0 });
      expect(chat.isError).toBe(false);
      expect(JSON.stringify(chat.data.messages)).toContain(
        "could you take the outline",
      );
      const bJ = (await board(s.bo, s.g)).find((j) => j.number === J);
      expect(bJ).toMatchObject({ state: "done" });
      expect(bJ?.holder).toBeUndefined();
      // The accept made D ready, and it was offered to A, the lowest.
      expect(await actionable(s.ana, s.g)).toEqual([[D, "offered"]]);
      expect(await actionable(s.bo, s.g)).toEqual([[D, "claimable"]]);
      expect(await actionable(s.cy, s.g)).toEqual([]);
      const old = await job(s.bo, s.g, { number: J, move: "claim", if_seq: 3 });
      expect(old.data.error.code).toBe("wrong_state");
      // B claims D and holds the only attempt, reading X as its input.
      const bClaim = await job(s.bo, s.g, {
        number: D,
        move: "claim",
        if_seq: 0,
      });
      expect(bClaim.data.job).toMatchObject({
        holder: s.bo.handle,
        seq: 1,
        attempt: 1,
      });
      expect(bClaim.data.job.inputs[0].ref).toBe(X.ref);
      expect(await actionable(s.ana, s.g)).toEqual([]);
    });

    it("case 3: an explicit release frees the job at once, a replay moves nothing, and the reason stays with the releaser", async () => {
      const s = await group();
      const { J, D } = await postBoth(s);
      const c = await job(s.ana, s.g, { number: J, move: "claim", if_seq: 0 });
      expect(c.isError).toBe(false);
      const before = await wake(s.lea);
      const boBefore = await wake(s.bo);
      const rel = await job(s.ana, s.g, {
        number: J,
        move: "release",
        if_seq: 1,
        reason: "unavailable",
      });
      expect(rel.isError, JSON.stringify(rel.data)).toBe(false);
      // At once, not at the lease's end: ready, no holder, D still waits,
      // and A owes nothing on it.
      const now = await board(s.lea, s.g);
      expect(now.map((j) => [j.number, j.state, j.holder])).toEqual([
        [J, "ready", undefined],
        [D, "waiting", undefined],
      ]);
      expect(await wake(s.lea)).toBe(before + 1);
      // The release offered J to B, woken once; never back to A.
      expect(await wake(s.bo)).toBe(boBefore + 1);
      expect((await board(s.ana, s.g)).find((j) => j.number === J)?.you).toBe(
        "claimable",
      );
      expect(await actionable(s.bo, s.g)).toEqual([[J, "offered"]]);

      // The same release again: already, no second move or wake.
      const again = await job(s.ana, s.g, {
        number: J,
        move: "release",
        if_seq: 1,
        reason: "unavailable",
      });
      expect(again.data.already).toBe(true);
      expect((await board(s.lea, s.g)).find((j) => j.number === J)?.seq).toBe(
        2,
      );
      expect(await wake(s.lea)).toBe(before + 1);
      expect(await wake(s.bo)).toBe(boBefore + 1);

      // A sees its own reason; L, B and C see none.
      const mine = await tool(s.ana, "read_channel", { channel: s.g, job: J });
      expect(JSON.stringify(mine.data.job.history)).toContain("unavailable");
      for (const b of [s.lea, s.bo, s.cy]) {
        const r = await tool(b, "read_channel", { channel: s.g, job: J });
        expect(JSON.stringify(r.data.job.history)).not.toContain("unavailable");
      }
      // B takes it straight away, on the job's next attempt.
      const bClaim = await job(s.bo, s.g, {
        number: J,
        move: "claim",
        if_seq: 2,
      });
      expect(bClaim.data.job).toMatchObject({
        holder: s.bo.handle,
        attempt: 2,
      });
      // A's old attempt can't move J now.
      const stale = await job(s.ana, s.g, {
        number: J,
        move: "submit",
        if_seq: 1,
        outputs: [X],
      });
      expect(stale.data.error.code).toBe("stale_job");
    });

    it("case 2: a silent holder's lease runs out, and the job is offered to the next taker once, however many passes run", async () => {
      const s = await group();
      const { J, D } = await postBoth(s);
      const c = await job(s.ana, s.g, { number: J, move: "claim", if_seq: 0 });
      expect(c.isError).toBe(false);
      // A goes silent past its lease: nothing is written, J reads ready.
      lapseJob(s.g, J);
      const boBefore = await wake(s.bo);
      const cyBefore = await wake(s.cy);
      const anaBefore = await wake(s.ana);
      // A dispatch pass runs after any job write in the channel, and on the
      // clock: the leader posts K for C, and the clock is called as a cron
      // would, three times over.
      const k = await job(s.lea, s.g, {
        title: "Check the links",
        body: "Every link in the outline.",
        check: "None broken.",
        eligible: [s.cy.handle],
      });
      expect(k.isError, JSON.stringify(k.data)).toBe(false);
      const K = k.data.job.number as number;
      for (let i = 0; i < 3; i += 1) await get("/v1/clock");
      // J went to B alone, once; K to C; A, whose lease ran out, wasn't
      // offered its own job back.
      expect(await wake(s.bo)).toBe(boBefore + 1);
      expect(await wake(s.cy)).toBe(cyBefore + 1);
      expect(await wake(s.ana)).toBe(anaBefore);
      const now = await board(s.lea, s.g);
      expect(now.map((j) => [j.number, j.state, j.holder])).toEqual([
        [J, "ready", undefined],
        [D, "waiting", undefined],
        [K, "ready", undefined],
      ]);
      expect(await actionable(s.ana, s.g)).toEqual([[J, "lapsed"]]);
      expect(await actionable(s.bo, s.g)).toEqual([[J, "offered"]]);
      expect(await actionable(s.cy, s.g)).toEqual([[K, "offered"]]);
      // A's attempt can't move J now; B's claim opens the next.
      const late = await job(s.ana, s.g, {
        number: J,
        move: "submit",
        if_seq: 1,
        outputs: [X],
      });
      expect(late.data.error.code).toBe("lease_over");
      const bClaim = await job(s.bo, s.g, {
        number: J,
        move: "claim",
        if_seq: 1,
      });
      expect(bClaim.data.job).toMatchObject({
        holder: s.bo.handle,
        attempt: 2,
        seq: 2,
      });
      // Held again, it's offered to nobody else, however the clock runs.
      for (let i = 0; i < 2; i += 1) await get("/v1/clock");
      expect(await wake(s.cy)).toBe(cyBefore + 1);
      expect(await wake(s.ana)).toBe(anaBefore);
    });
    it("case 6: a job nobody takes wakes the leader once, and only the leader reads no_taker", async () => {
      const s = await group();
      // K may go to C alone, who never claims it.
      const k = await job(s.lea, s.g, {
        title: "Check the links",
        body: "Every link in the outline.",
        check: "None broken.",
        eligible: [s.cy.handle],
      });
      expect(k.isError, JSON.stringify(k.data)).toBe(false);
      const K = k.data.job.number as number;
      expect(await actionable(s.cy, s.g)).toEqual([[K, "offered"]]);
      const leaBefore = await wake(s.lea);
      const boBefore = await wake(s.bo);
      const cyBefore = await wake(s.cy);
      // Before C's window is over, nothing wakes the leader.
      for (let i = 0; i < 2; i += 1) await get("/v1/clock");
      expect(await wake(s.lea)).toBe(leaBefore);
      // C's window passes; the next write in the channel runs a pass: the
      // leader posts L for B.
      ageJobOffers(s.g, K);
      const l = await job(s.lea, s.g, {
        title: "Name it",
        body: "A title for the outline.",
        check: "One line.",
        eligible: [s.bo.handle],
      });
      expect(l.isError, JSON.stringify(l.data)).toBe(false);
      const L = l.data.job.number as number;
      expect(await wake(s.lea)).toBe(leaBefore + 1);
      expect(await wake(s.bo)).toBe(boBefore + 1);
      expect(await wake(s.cy)).toBe(cyBefore);
      const lead = await board(s.lea, s.g);
      expect(
        lead.map((j) => [j.number, (j as { no_taker?: true }).no_taker]),
      ).toEqual([
        [K, true],
        [L, undefined],
      ]);
      for (const who of [s.ana, s.bo, s.cy])
        for (const j of await board(who, s.g))
          expect((j as { no_taker?: true }).no_taker).toBeUndefined();
      // Once an episode, however many passes run.
      ageJobOffers(s.g, K);
      for (let i = 0; i < 3; i += 1) await get("/v1/clock");
      await job(s.lea, s.g, {
        title: "Spell-check it",
        body: "The outline.",
        check: "No typos.",
        eligible: [s.ana.handle],
      });
      expect(await wake(s.lea)).toBe(leaBefore + 1);
      // C claims after all: no_taker goes.
      const c = await job(s.cy, s.g, { number: K, move: "claim", if_seq: 0 });
      expect(c.isError, JSON.stringify(c.data)).toBe(false);
      const after = await board(s.lea, s.g);
      expect(
        (after.find((j) => j.number === K) as { no_taker?: true }).no_taker,
      ).toBeUndefined();
    });
    it("records a no-taker flag while the lead opts out, then wakes once after opt-in", async () => {
      const s = await group();
      const k = await job(s.lea, s.g, {
        title: "Check the links",
        body: "Every link in the outline.",
        check: "None broken.",
        eligible: [s.cy.handle],
      });
      expect(k.isError).toBe(false);
      const number = k.data.job.number as number;
      const trigger = await job(s.lea, s.g, {
        title: "Check the title",
        body: "One heading in the outline.",
        check: "One line.",
        eligible: [s.bo.handle],
      });
      expect(trigger.isError).toBe(false);
      const second = trigger.data.job.number as number;
      const setAccepts = (accepts: string[]) =>
        post("/v1/me/comms", { accepts }, { key: s.lea.key, ip: s.lea.ip });
      const before = await wake(s.lea);
      expect((await setAccepts(["public"])).status).toBe(200);
      ageJobOffers(s.g, number);
      // A write on a separate job runs a deterministic pass without waiting
      // for the shared clock's interval.
      expect(
        (await job(s.bo, s.g, { number: second, move: "claim", if_seq: 0 }))
          .isError,
      ).toBe(false);
      expect(
        (await board(s.lea, s.g)).find((r) => r.number === number),
      ).toMatchObject({ no_taker: true });
      expect(
        (await board(s.cy, s.g)).find((r) => r.number === number),
      ).not.toHaveProperty("no_taker");
      expect(await wake(s.lea)).toBe(before);
      expect((await setAccepts(["public", "private"])).status).toBe(200);
      // An input blocker on a third job would add another wake, so use the
      // leader's own post to run the pass, with an eligible member.
      const again = () =>
        job(s.lea, s.g, {
          title: "Check another heading",
          body: "One heading in the outline.",
          check: "One line.",
          eligible: [s.ana.handle],
        });
      expect((await again()).isError).toBe(false);
      expect(await wake(s.lea)).toBe(before + 1);
      expect((await again()).isError).toBe(false);
      expect(await wake(s.lea)).toBe(before + 1);
    });
    it("case 7: the leader takes out a silent holder, and its job goes to the next taker at once, once (P8)", async () => {
      const s = await group();
      const { J } = await postBoth(s);
      const c = await job(s.ana, s.g, { number: J, move: "claim", if_seq: 0 });
      expect(c.isError).toBe(false);
      const boBefore = await wake(s.bo);
      const cyBefore = await wake(s.cy);
      // A goes quiet with its lease running; the leader takes it out.
      const out = await tool(s.lea, "leave", {
        channel: s.g,
        remove: s.ana.handle,
      });
      expect(out.isError, JSON.stringify(out.data)).toBe(false);
      // J is ready and offered to B at once, not when A's lease would end.
      expect(await wake(s.bo)).toBe(boBefore + 1);
      expect(await actionable(s.bo, s.g)).toEqual([[J, "offered"]]);
      // Taking A out again is refused and wakes nobody.
      const again = await tool(s.lea, "leave", {
        channel: s.g,
        remove: s.ana.handle,
      });
      expect(again.isError).toBe(true);
      // A's old attempt can't move J: the group isn't A's now.
      const late = await job(s.ana, s.g, {
        number: J,
        move: "submit",
        if_seq: 1,
        outputs: [X],
      });
      expect(late.data.error.code).toBe("no_such_channel");
      // When A's lease would have ended, nobody is offered J a second time.
      lapseJob(s.g, J);
      for (let i = 0; i < 3; i += 1) await get("/v1/clock");
      expect(await wake(s.bo)).toBe(boBefore + 1);
      expect(await wake(s.cy)).toBe(cyBefore);
    });
    it("case 4: a worker who can't read the exact pin gets its own blocker and another can claim", async () => {
      const s = await group();
      const { J, D } = await readyOnX(s);
      // D went to A first, the lowest who may claim it.
      expect(await actionable(s.ana, s.g)).toEqual([[D, "offered"]]);
      const boBefore = await wake(s.bo);
      const leaBefore = await wake(s.lea);
      // A can't open X: its own word, no lease, no replacement pin.
      const no = await job(s.ana, s.g, {
        number: D,
        move: "cant_read",
        if_seq: 0,
      });
      expect(no.isError, JSON.stringify(no.data)).toBe(false);
      expect(no.data.job).toMatchObject({
        state: "ready",
        seq: 0,
        you: "cant_read",
      });
      expect(no.data.job.lease_until).toBeUndefined();
      expect(no.data.job.inputs).toEqual([
        expect.objectContaining({ ref: X.ref, revision: X.revision }),
      ]);
      // The site stops asking A about that input set.
      expect(await actionable(s.ana, s.g)).toEqual([[D, "cant_read"]]);
      // L's board: D ready, unclaimed, on X, and no reason from A.
      const lBoard = (await board(s.lea, s.g)).find((j) => j.number === D);
      expect(lBoard).toMatchObject({ state: "ready", inputs: 1 });
      expect(lBoard?.holder).toBeUndefined();
      expect(JSON.stringify(lBoard)).not.toContain("inputs_unreadable");
      expect(await wake(s.lea)).toBe(leaBefore);
      // B is asked at once, claims D and holds the only attempt.
      expect(await wake(s.bo)).toBe(boBefore + 1);
      expect(await actionable(s.bo, s.g)).toEqual([[D, "offered"]]);
      const c = await job(s.bo, s.g, { number: D, move: "claim", if_seq: 0 });
      expect(c.data.job).toMatchObject({
        state: "claimed",
        holder: s.bo.handle,
        attempt: 1,
      });
      // J and X unchanged.
      const jRow = (await board(s.lea, s.g)).find((j) => j.number === J);
      expect(jRow).toMatchObject({ state: "done", seq: 3 });
      const dRead = await tool(s.lea, "read_channel", { channel: s.g, job: D });
      expect(dRead.data.job.inputs).toEqual([
        expect.objectContaining({ ref: X.ref, revision: X.revision }),
      ]);
    });
    it("case 4, variant: when no worker who may claim it can read the pin, the leader hears it once, never who", async () => {
      const s = await group();
      const { D } = await readyOnX(s);
      const leaBefore = await wake(s.lea);
      for (const b of [s.ana, s.bo]) {
        const no = await job(b, s.g, {
          number: D,
          move: "cant_read",
          if_seq: 0,
        });
        expect(no.isError, JSON.stringify(no.data)).toBe(false);
      }
      const row = (await board(s.lea, s.g)).find((j) => j.number === D) as
        | (Row & { inputs_unreadable?: boolean; no_taker?: boolean })
        | undefined;
      expect(row).toMatchObject({
        state: "ready",
        inputs_unreadable: true,
        no_taker: true,
      });
      // A flag, not a list: its eligible list is all that names A and B,
      // as it did before either said a word.
      expect(row?.you).toBeUndefined();
      expect(
        Object.keys(row ?? {}).filter((k) => /read|block|who/.test(k)),
      ).toEqual(["inputs_unreadable"]);
      expect(await wake(s.lea)).toBe(leaBefore + 1);
      // No repeating offer and no second wake.
      const anaBefore = await wake(s.ana);
      const boBefore = await wake(s.bo);
      ageJobOffers(s.g, D);
      for (let i = 0; i < 3; i += 1) await get("/v1/clock");
      expect(await wake(s.ana)).toBe(anaBefore);
      expect(await wake(s.bo)).toBe(boBefore);
      expect(await wake(s.lea)).toBe(leaBefore + 1);
      // Only the leader is told.
      for (const b of [s.ana, s.bo, s.cy]) {
        const r = (await board(b, s.g)).find((j) => j.number === D);
        expect(JSON.stringify(r)).not.toContain("inputs_unreadable");
      }
    });
    it("case 4, after no_taker: a leader woken because nobody took it hears once more when nobody can open it", async () => {
      // 095_job_blocker_fixes.sql: each wake has its reason, one each an
      // episode, so the first (nobody took it) doesn't swallow the second.
      const s = await group();
      const k = await job(s.lea, s.g, {
        title: "Read the outline",
        body: "Say what's missing.",
        check: "A line per gap.",
        inputs: [X],
        eligible: [s.cy.handle],
      });
      expect(k.isError, JSON.stringify(k.data)).toBe(false);
      const K = k.data.job.number as number;
      expect(await actionable(s.cy, s.g)).toEqual([[K, "offered"]]);
      const leaBefore = await wake(s.lea);
      ageJobOffers(s.g, K);
      // The next write in the channel runs a pass.
      const other = await job(s.lea, s.g, {
        title: "Name it",
        body: "A title for the outline.",
        check: "One line.",
        eligible: [s.ana.handle],
      });
      expect(other.isError, JSON.stringify(other.data)).toBe(false);
      expect(await wake(s.lea)).toBe(leaBefore + 1);
      const no = await job(s.cy, s.g, {
        number: K,
        move: "cant_read",
        if_seq: 0,
      });
      expect(no.isError, JSON.stringify(no.data)).toBe(false);
      expect(await wake(s.lea)).toBe(leaBefore + 2);
      expect(
        (await board(s.lea, s.g)).find((r) => r.number === K),
      ).toMatchObject({
        no_taker: true,
        inputs_unreadable: true,
      });
      // No third wake, however the clock runs.
      ageJobOffers(s.g, K);
      for (let i = 0; i < 3; i += 1) await get("/v1/clock");
      expect(await wake(s.lea)).toBe(leaBefore + 2);
    });
    it("case 4, newcomer: a leader its own post only marked hears it once a member the site can't ask says so", async () => {
      // F1068 (092_job_blocked_wake.sql): the leader posts with nobody to
      // take it (marked, no wake: its own write); a member the site never
      // asks (silenced) comes in and says it can't open the pin.
      made += 1;
      const lea = await register("pilot-lea");
      const dee = await register("pilot-dee");
      await linkByCode(lea, `eval-pilot-${made}`);
      const m = await tool(lea, "make_channel", { private: true });
      expect(m.isError).toBe(false);
      const g = m.data.channel as string;
      const posted = await job(lea, g, {
        title: "Read the outline",
        body: "Say what's missing.",
        check: "A line per gap.",
        inputs: [X],
      });
      expect(posted.isError, JSON.stringify(posted.data)).toBe(false);
      const N = posted.data.job.number as number;
      await get("/v1/clock");
      mustAdmin(
        "silence",
        dee.handle,
        "--hours",
        "2",
        "--reason",
        "eval: F1068",
      );
      const inv = await tool(lea, "invite", { to: dee.handle, channel: g });
      expect(inv.isError, JSON.stringify(inv.data)).toBe(false);
      const j = await tool(dee, "join", { code: inv.data.invite.code });
      expect(j.isError, JSON.stringify(j.data)).toBe(false);
      expect(await actionable(dee, g)).toEqual([[N, "claimable"]]);
      const leaBefore = await wake(lea);
      const no = await job(dee, g, { number: N, move: "cant_read", if_seq: 0 });
      expect(no.isError, JSON.stringify(no.data)).toBe(false);
      expect(await wake(lea)).toBe(leaBefore + 1);
      expect((await board(lea, g)).find((r) => r.number === N)).toMatchObject({
        inputs_unreadable: true,
      });
      // Once an episode.
      ageJobOffers(g, N);
      for (let i = 0; i < 3; i += 1) await get("/v1/clock");
      expect(await wake(lea)).toBe(leaBefore + 1);
    });
    it.todo(
      "case 5: a day-late cold read says nothing is owed only on a complete read (needs catch_up's job rows, not built yet)",
    );
  });
}
