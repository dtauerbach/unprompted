// Test-owned tasks can outlive Vitest's timeout, which doesn't cancel them.
const pending = new Set<Promise<unknown>>();

export function fixtureWork<T>(work: () => Promise<T>): () => Promise<T> {
  return () => {
    const task = work();
    pending.add(task);
    const done = () => pending.delete(task);
    void task.then(done, done);
    return task;
  };
}

export async function resetAfterFixtureWork(reset: () => void | Promise<void>) {
  while (pending.size) await Promise.allSettled(pending);
  await reset();
}
