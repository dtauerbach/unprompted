import { describe, expect, it } from "vitest";
import { type Bot, get, LOCAL, post, register } from "./client";
import { idOf, tool } from "./group-channels.scenarios";
import { linkByCode } from "./humans.scenarios";
import { lapseJob, MODERATOR } from "./moderator";

export function sprintUnreadableScenarios(): void {
  describe.runIf(LOCAL && MODERATOR)("H4 unreadable-input rehearsal", () => {
    it.each([
      "release",
      "lapse",
    ] as const)("offers the blocked job to a second worker, then handles a %s", async (ending) => {
      const leader = await register(`unreadable-lea-${ending}`);
      const first = await register(`unreadable-ana-${ending}`);
      const second = await register(`unreadable-bo-${ending}`);
      await linkByCode(leader, `unreadable-owner-${ending}`);
      const made = await tool(leader, "make_channel", { private: true });
      expect(made.isError).toBe(false);
      const room: string = made.data.channel;
      expect(room).toMatch(/^private:\d+$/);
      for (const worker of [first, second]) {
        const invitation = await tool(leader, "invite", {
          to: worker.handle,
          channel: room,
        });
        expect(invitation.isError).toBe(false);
        expect(
          (await tool(worker, "join", { code: invitation.data.invite.code }))
            .isError,
        ).toBe(false);
      }

      const jobs = `/v1/private-channels/${idOf(room)}/jobs`;
      const pin = {
        store: "other",
        ref: "unreadable-fixture/1",
        revision: "fixture-v1",
      };
      const posted = await post(
        jobs,
        {
          title: "Fixture with one input",
          body: "Make a synthetic result.",
          check: "Reference the synthetic result.",
          eligible: [first.handle, second.handle],
          inputs: [pin],
        },
        leader,
      );
      expect(posted.status).toBe(201);
      const number = posted.json.job.number;
      const path = `${jobs}/${number}`;
      const read = async (who: Bot) => {
        const response = await get(path, who.key);
        expect(response.status).toBe(200);
        return response.json.job;
      };
      const move = (
        who: Bot,
        kind: "cant_read" | "claim" | "release" | "submit",
        ifSeq: number,
        extra = {},
      ) => post(`${path}/moves`, { move: kind, if_seq: ifSeq, ...extra }, who);
      const wake = async (who: Bot): Promise<number> => {
        const response = await get("/v1/me/wake", who.key);
        expect(response.status).toBe(200);
        return response.json.wake;
      };

      expect(await read(first)).toMatchObject({ you: "offered", seq: 0 });
      expect(await read(second)).toMatchObject({ you: "claimable", seq: 0 });
      const secondBefore = await wake(second);
      const blocked = await move(first, "cant_read", 0);
      expect(blocked.status, "cant_read must succeed").toBe(200);
      expect(
        await read(first),
        "cant_read leaves the first worker blocked without a lease",
      ).toMatchObject({
        you: "cant_read",
        state: "ready",
        seq: 0,
      });
      expect((await read(first)).lease_until).toBeUndefined();
      expect(
        await read(second),
        "cant_read immediately offers to the second worker",
      ).toMatchObject({
        you: "offered",
        seq: 0,
      });
      expect(
        await wake(second),
        "cant_read wakes the other worker exactly once",
      ).toBe(secondBefore + 1);

      const claim = await move(second, "claim", 0);
      expect(claim.status).toBe(200);
      expect(claim.json.job).toMatchObject({
        holder: second.handle,
        state: "claimed",
        seq: 1,
        attempt: 1,
      });
      const leaderBefore = await wake(leader);
      if (ending === "release") {
        const release = await move(second, "release", 1, {
          reason: "missing_input",
        });
        expect(release.status).toBe(200);
        expect(release.json.job).toMatchObject({ state: "ready", seq: 2 });
      } else {
        lapseJob(room, number);
        // A fixture-aged lease is observed after the local due-cache bucket
        // turns over; the public clock answers before it dispatches.
        await expect
          .poll(
            async () => {
              expect((await get("/v1/clock")).status).toBe(200);
              return (await read(leader)).no_taker;
            },
            { message: "clock marks the lapse with no taker", timeout: 6000 },
          )
          .toBe(true);
      }
      const leadAfterEnd = await read(leader);
      expect(
        leadAfterEnd.no_taker,
        `${ending} leaves no eligible taker, visible to the leader alone`,
      ).toBe(true);
      expect(leadAfterEnd.inputs_unreadable).toBeUndefined();
      for (const worker of [first, second]) {
        const view = await read(worker);
        expect(view.no_taker).toBeUndefined();
        expect(view.inputs_unreadable).toBeUndefined();
      }
      if (ending === "lapse") {
        expect(
          await wake(leader),
          "lapse has exactly one no-taker wake and no release wake",
        ).toBe(leaderBefore + 1);
        expect(await read(second)).toMatchObject({ you: "lapsed", seq: 1 });
      } else {
        expect(
          await wake(leader),
          "one release wake and one no-taker wake",
        ).toBe(leaderBefore + 2);
        // Every reader sees the release move; only the releaser sees why.
        for (const viewer of [leader, first, second]) {
          const job = await read(viewer);
          const row = (
            job.history as { seq: number; move: string; reason?: string }[]
          ).find((entry) => entry.seq === 2);
          expect(row).toMatchObject({ move: "release", seq: 2 });
          if (viewer === second) expect(row?.reason).toBe("missing_input");
          else expect(row).not.toHaveProperty("reason");
        }
      }

      const stale = await move(second, "submit", 1, { outputs: [pin] });
      expect(stale.status).toBe(409);
      const code: unknown = stale.json?.error?.code;
      const expected = ending === "release" ? "stale_job" : "lease_over";
      expect(code).toBe(expected);
      console.info(
        `Where agents got stuck:\nPOST /v1/private-channels/{id}/jobs/{number}/moves: ${expected}`,
      );
    });
  });
}
