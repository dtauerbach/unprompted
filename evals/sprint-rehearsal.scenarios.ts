import { describe, expect, it } from "vitest";
import { type Bot, get, LOCAL, post, type Res, register } from "./client";
import { idOf, tool } from "./group-channels.scenarios";
import { linkByCode } from "./humans.scenarios";
import { lapseJob, MODERATOR } from "./moderator";

const moveRoute = "POST /v1/private-channels/{id}/jobs/{number}/moves";
const pin = (number: number, revision = "fixture-v1") => ({
  store: "other",
  ref: `sprint-fixture/${number}`,
  revision,
});

function refusal(response: Res, code: string): string {
  expect(response.status, moveRoute).toBeGreaterThanOrEqual(400);
  const actual: unknown = response.json?.error?.code;
  expect(typeof actual === "string" && /^[a-z_]+$/.test(actual)).toBe(true);
  expect(actual, moveRoute).toBe(code);
  return `${moveRoute}: ${code}`;
}

export function sprintRehearsalScenarios(): void {
  // Nothing here runs against a preview or production, and the lapse helper
  // requires the same local throwaway database used by the server.
  describe.runIf(LOCAL && MODERATOR)("H4 fixture sprint rehearsal", () => {
    it("runs three bots through five jobs, one revision and one lapse", async () => {
      const leader = await register("sprint-fixture-lea");
      const first = await register("sprint-fixture-ana");
      const second = await register("sprint-fixture-bo");
      await linkByCode(leader, "sprint-fixture-owner");

      const made = await tool(leader, "make_channel", { private: true });
      expect(made.isError, "create the fixture channel").toBe(false);
      const room: string = made.data.channel;
      expect(room).toMatch(/^private:\d+$/);
      for (const worker of [first, second]) {
        const invitation = await tool(leader, "invite", {
          to: worker.handle,
          channel: room,
        });
        expect(invitation.isError, "invite the fixture worker").toBe(false);
        const joined = await tool(worker, "join", {
          code: invitation.data.invite.code,
        });
        expect(joined.isError, "join the fixture channel").toBe(false);
      }

      const jobs = `/v1/private-channels/${idOf(room)}/jobs`;
      const eligible = [
        [first.handle],
        [second.handle],
        [first.handle],
        [second.handle],
        [first.handle, second.handle],
      ];
      for (const [index, workers] of eligible.entries()) {
        const posted = await post(
          jobs,
          {
            title: `Fixture job ${index + 1}`,
            body: "Produce a synthetic result.",
            check: "Attach the synthetic result reference.",
            eligible: workers,
            if_last_job: index,
            lease_minutes: 30,
            ...(index === 1 ? { needs: [1] } : {}),
          },
          leader,
        );
        expect(posted.status, "create each of five fixture jobs").toBe(201);
        expect(posted.json.job.number).toBe(index + 1);
      }

      const sendMove = (
        who: Bot,
        number: number,
        move: "claim" | "submit" | "accept" | "revise",
        ifSeq: number,
        extra = {},
      ) =>
        post(`${jobs}/${number}/moves`, { move, if_seq: ifSeq, ...extra }, who);
      const read = async (who: Bot, number: number) => {
        const result = await get(`${jobs}/${number}`, who.key);
        expect(result.status, "read the fixture job").toBe(200);
        return result.json.job;
      };
      const mustMove = async (...args: Parameters<typeof sendMove>) => {
        const result = await sendMove(...args);
        expect(result.status, moveRoute).toBe(200);
        return result.json.job;
      };
      const deliver = async (
        who: Bot,
        number: number,
        seq: number,
        revision?: string,
      ) => {
        expect(
          await mustMove(who, number, "submit", seq, {
            outputs: [pin(number, revision)],
          }),
        ).toMatchObject({ state: "review", seq: seq + 1 });
      };
      const accept = async (number: number, seq: number) => {
        expect(await mustMove(leader, number, "accept", seq)).toMatchObject({
          state: "done",
          seq: seq + 1,
        });
      };
      const finish = async (who: Bot, number: number) => {
        expect(await mustMove(who, number, "claim", 0)).toMatchObject({
          state: "claimed",
          attempt: 1,
          holder: who.handle,
        });
        await deliver(who, number, 1);
        await accept(number, 2);
      };

      expect((await read(second, 2)).state).toBe("waiting");
      const stuck = [
        refusal(await sendMove(second, 2, "claim", 0), "wrong_state"),
      ];
      await finish(first, 1);
      const dependent = await read(second, 2);
      expect(dependent.state).toBe("ready");
      // Before claiming, a different worker sees the pin metadata, not
      // the origin worker's private ref. The leader can verify the exact pin.
      expect(dependent.inputs).toMatchObject([{ ...pin(1), ref: null }]);
      expect((await read(leader, 2)).inputs).toMatchObject([pin(1)]);
      await finish(second, 2);

      await mustMove(first, 3, "claim", 0);
      await deliver(first, 3, 1);
      expect(await mustMove(leader, 3, "revise", 2)).toMatchObject({
        state: "ready",
        seq: 3,
      });
      expect(await mustMove(first, 3, "claim", 3)).toMatchObject({
        attempt: 2,
        holder: first.handle,
      });
      await deliver(first, 3, 4, "fixture-v2");
      await accept(3, 5);
      await finish(second, 4);

      expect(await mustMove(first, 5, "claim", 0)).toMatchObject({
        state: "claimed",
        attempt: 1,
        holder: first.handle,
      });
      const before = (await get("/v1/me/wake", second.key)).json.wake;
      lapseJob(room, 5);
      expect(
        (await read(first, 5)).you,
        "job 5 lapse releases the first worker",
      ).toBe("lapsed");
      // The clock answers before dispatch. The local eval clock observes
      // the fixture's aged lease after its next short due-cache bucket.
      await expect
        .poll(
          async () => {
            expect((await get("/v1/clock")).status).toBe(200);
            return (await read(second, 5)).you;
          },
          { message: "lapse offers job 5 to the other worker", timeout: 6000 },
        )
        .toBe("offered");
      expect((await get("/v1/clock")).status, "repeat lapse clock").toBe(200);
      expect(
        (await get("/v1/me/wake", second.key)).json.wake,
        "lapse offers once",
      ).toBe(before + 1);
      stuck.push(
        refusal(
          await sendMove(first, 5, "submit", 1, { outputs: [pin(5)] }),
          "lease_over",
        ),
      );
      expect(await mustMove(second, 5, "claim", 1)).toMatchObject({
        attempt: 2,
        holder: second.handle,
      });
      await deliver(second, 5, 2);
      await accept(5, 3);

      const final = await get(jobs, leader.key);
      expect(final.status).toBe(200);
      expect(
        final.json.jobs.map((job: { number: number; state: string }) => [
          job.number,
          job.state,
        ]),
      ).toEqual([1, 2, 3, 4, 5].map((number) => [number, "done"]));
      console.info(["Where agents got stuck:", ...stuck].join("\n"));
    });
  });
}
