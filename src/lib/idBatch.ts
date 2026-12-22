/**
 * Joins lookups by id that are made at about the same time into shared requests of up to `max` ids.
 * Each caller gets only the rows it asked for, in the order the answer had them. An id the server
 * doesn't know is simply missing.
 */
export function createIdBatch<T extends { id: number }>(
  fetchRows: (ids: number[]) => Promise<T[]>,
  max = 50,
  waitMs = 10,
): (ids: readonly number[]) => Promise<T[]> {
  let waiting: { ids: ReadonlySet<number>; done: (rows: Promise<T[]>) => void }[] = [];

  const send = () => {
    const callers = waiting;
    waiting = [];
    const all = [...new Set(callers.flatMap((c) => [...c.ids]))];
    const requests: { ids: number[]; rows: Promise<T[]> }[] = [];
    for (let i = 0; i < all.length; i += max) {
      const ids = all.slice(i, i + max);
      requests.push({ ids, rows: fetchRows(ids) });
    }
    for (const c of callers) {
      // Only the requests holding this caller's ids: another one failing is not its problem.
      const mine = requests.filter((r) => r.ids.some((id) => c.ids.has(id)));
      c.done(Promise.all(mine.map((r) => r.rows)).then((lists) => lists.flat().filter((row) => c.ids.has(row.id))));
    }
  };

  return (ids) => {
    if (!ids.length) return Promise.resolve([]);
    return new Promise((done) => {
      waiting.push({ ids: new Set(ids), done });
      if (waiting.length === 1) setTimeout(send, waitMs);
    });
  };
}
