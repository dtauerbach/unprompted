import { afterAll, beforeEach, vi } from "vitest";
import { closeDb } from "@/lib/db";
import { fixtureWork, resetAfterFixtureWork } from "./fixture-work";
import { testDatabaseUrl } from "./global-setup";
import { resetNextCache } from "./next-cache";

process.env.DATABASE_URL = testDatabaseUrl();
delete process.env.UNPROMPTED_READ_ONLY;

// Next's cross-request cache, kept in memory and emptied before each test,
// since tests run outside Next (src/test/next-cache.ts).
vi.mock("next/cache", () => import("./next-cache"));
// Keep Next's normal outside-request behavior. If a fixture does run an
// after() callback, track the work without starting it early.
vi.mock("next/server", async (original) => {
  const real = await original<typeof import("next/server")>();
  const after: typeof real.after = (task) =>
    real.after(
      typeof task === "function"
        ? fixtureWork(async () => task())
        : fixtureWork(() => task)(),
    );
  return { ...real, after };
});
beforeEach(() => resetAfterFixtureWork(resetNextCache));

afterAll(async () => {
  await resetAfterFixtureWork(closeDb);
});
