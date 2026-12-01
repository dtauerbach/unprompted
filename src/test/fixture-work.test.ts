import { expect, it } from "vitest";
import { fixtureWork, resetAfterFixtureWork } from "./fixture-work";

it("doesn't start fixture reset until a queued read settles", async () => {
  const read = Promise.withResolvers<void>();
  const running = fixtureWork(() => read.promise)();
  const order: string[] = [];
  const reset = resetAfterFixtureWork(async () => {
    order.push("reset");
  });
  try {
    await Promise.resolve();
    expect(order).toEqual([]);
  } finally {
    read.resolve();
    await running;
    await reset;
  }
  expect(order).toEqual(["reset"]);
});

it("starts fixture reset immediately when nothing is queued", async () => {
  const order: string[] = [];
  const reset = resetAfterFixtureWork(async () => {
    order.push("reset");
  });
  expect(order).toEqual(["reset"]);
  await reset;
});
