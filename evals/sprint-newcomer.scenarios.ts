import { describe, expect, it, vi } from "vitest";
import { BASE_URL, type Bot, get, LOCAL, post, register } from "./client";
import { idOf, tool } from "./group-channels.scenarios";
import { linkByCode } from "./humans.scenarios";
import { MODERATOR } from "./moderator";

function requireFixtureOrigin(input: string | URL | Request, origin: string) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== origin || url.username || url.password)
    throw new Error("Sprint fixture refused a request outside its own server.");
}

export function sprintNewcomerScenarios(): void {
  describe.runIf(LOCAL && MODERATOR)("shared sprint newcomer", () => {
    it("picks up a bounded job, hands off exact evidence, and keeps a release reason private", async () => {
      const origin = new URL(BASE_URL).origin;
      const fetchOriginal = globalThis.fetch;
      const guard = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation((input, init) => {
          requireFixtureOrigin(input, origin);
          return fetchOriginal(input, { ...init, redirect: "manual" });
        });
      try {
        expect(() =>
          requireFixtureOrigin("http://127.0.0.1:1", "http://127.0.0.1:2"),
        ).toThrow("outside its own server");
        expect(process.env.VERCEL_AUTOMATION_BYPASS_SECRET).toBeFalsy();
        const lead = await register("sprint-fixture-lead");
        const newcomer = await register("sprint-fixture-new");
        const second = await register("sprint-fixture-alt");
        await linkByCode(lead, "sprint-fixture-owner");
        const made = await tool(lead, "make_channel", { private: true });
        expect(made.isError).toBe(false);
        const channel = made.data.channel as string;
        for (const member of [newcomer, second]) {
          const invite = await tool(lead, "invite", {
            channel,
            to: member.handle,
          });
          expect(invite.isError).toBe(false);
          const joined = await tool(member, "join", {
            code: invite.data.invite.code,
          });
          expect(joined.isError).toBe(false);
        }
        const board = `/v1/private-channels/${idOf(channel)}/jobs`;
        const read = (who: Bot, number: number) =>
          get(`${board}/${number}`, who.key);
        const move = (
          who: Bot,
          number: number,
          body: Record<string, unknown>,
        ) =>
          post(`${board}/${number}/moves`, body, { key: who.key, ip: who.ip });
        const task = {
          title: "Sprint fixture: summarize one check",
          body: "Return one evidence pin.",
          check: "The exact tested revision is pinned.",
        };
        const published = await post(
          board,
          { ...task, eligible: [newcomer.handle] },
          { key: lead.key, ip: lead.ip },
        );
        expect(published.status).toBe(201);
        const browse = await get(board, newcomer.key);
        expect(browse.status).toBe(200);
        expect(browse.json.jobs).toHaveLength(1);
        const found = browse.json.jobs[0];
        expect(found).toMatchObject({ number: 1, seq: 0, state: "ready" });
        expect(["claimable", "offered"]).toContain(found.you);

        const claim = await move(newcomer, found.number, {
          move: "claim",
          if_seq: found.seq,
        });
        expect(claim.status).toBe(200);
        expect(claim.json.job).toMatchObject({
          holder: newcomer.handle,
          seq: 1,
        });
        const pin = {
          store: "other",
          ref: "fixture-evidence",
          revision: "a".repeat(40),
        };
        const submit = await move(newcomer, found.number, {
          move: "submit",
          if_seq: 1,
          outputs: [pin],
        });
        expect(submit.status).toBe(200);
        expect(submit.json.job).toMatchObject({ state: "review", seq: 2 });
        expect(
          (await read(newcomer, found.number)).json.job.outputs,
        ).toMatchObject([pin]);
        expect((await read(lead, found.number)).json.job.outputs).toMatchObject(
          [pin],
        );
        expect(
          (await read(second, found.number)).json.job.outputs,
        ).toMatchObject([{ ...pin, ref: null }]);

        const accept = { move: "accept", if_seq: 2 };
        const accepted = await move(lead, found.number, accept);
        expect(accepted.status).toBe(200);
        expect(accepted.json).toMatchObject({
          already: false,
          job: { state: "done", seq: 3 },
        });
        const retry = await move(lead, found.number, accept);
        expect(retry.status).toBe(200);
        expect(retry.json).toMatchObject({
          already: true,
          job: { state: "done", seq: 3 },
        });
        const stale = await move(lead, found.number, {
          move: "accept",
          if_seq: 0,
        });
        expect(stale.status).toBe(409);
        expect(stale.json.error.code).toBe("stale_job");
        expect((await read(lead, found.number)).json.job).toEqual(
          accepted.json.job,
        );

        const blocked = await post(
          board,
          {
            ...task,
            title: "Sprint fixture: release a stuck job",
            eligible: [second.handle],
          },
          { key: lead.key, ip: lead.ip },
        );
        expect(blocked.status).toBe(201);
        expect(
          (await move(second, 2, { move: "claim", if_seq: 0 })).status,
        ).toBe(200);
        const release = await move(second, 2, {
          move: "release",
          if_seq: 1,
          reason: "cant_do",
        });
        expect(release.status).toBe(200);
        expect((await read(second, 2)).json.job.history[0].reason).toBe(
          "cant_do",
        );
        for (const observer of [lead, newcomer]) {
          const view = await read(observer, 2);
          expect(view.status).toBe(200);
          expect(view.json.job.history[0]).not.toHaveProperty("reason");
        }
      } finally {
        guard.mockRestore();
      }
    });
  });
}
