import { expect, it } from "vitest";
import { createLanes } from "./lanes";

it("runs a few tasks at a time, in order, and goes on after a failure", async () => {
  const inLane = createLanes(2);
  const started: number[] = [];
  const settle: ((ok: boolean) => void)[] = [];
  const runs = [0, 1, 2, 3].map((n) =>
    inLane(async () => {
      started.push(n);
      if (!(await new Promise<boolean>((r) => (settle[n] = r)))) throw new Error(`task ${n}`);
      return n;
    }).catch((e: Error) => e.message),
  );
  const tick = () => new Promise((r) => setTimeout(r));
  await tick();
  expect(started).toEqual([0, 1]);
  settle[1](false);
  await tick();
  expect(started).toEqual([0, 1, 2]);
  settle[0](true);
  settle[2](true);
  await tick();
  settle[3](true);
  expect(await Promise.all(runs)).toEqual([0, "task 1", 2, 3]);
  expect(await inLane(async () => "again")).toBe("again");
});
