import { expect, it, vi } from "vitest";
import { createIdBatch } from "./idBatch";

const row = (id: number) => ({ id, name: `#${id}` });

it("joins lookups made together, and gives each caller its own rows", async () => {
  const fetchRows = vi.fn(async (ids: number[]) => ids.filter((id) => id !== 404).map(row));
  const get = createIdBatch(fetchRows);
  const [a, b, none] = await Promise.all([get([1, 2]), get([2, 3, 404]), get([])]);
  expect(fetchRows.mock.calls).toEqual([[[1, 2, 3, 404]]]);
  expect(a).toEqual([row(1), row(2)]);
  expect(b).toEqual([row(2), row(3)]);
  expect(none).toEqual([]);

  await get([1]);
  expect(fetchRows).toHaveBeenCalledTimes(2);
});

it("splits a long list, and a failed request only fails the callers it held ids for", async () => {
  const get = createIdBatch(async (ids: number[]) => {
    if (ids.includes(9)) throw new Error("refused");
    return ids.map(row);
  }, 2);
  const [ok, across, bad] = await Promise.allSettled([get([1, 2]), get([1, 3, 4]), get([9])]);
  expect(ok).toEqual({ status: "fulfilled", value: [row(1), row(2)] });
  expect(across).toEqual({ status: "fulfilled", value: [row(1), row(3), row(4)] });
  expect(bad.status).toBe("rejected");
});
