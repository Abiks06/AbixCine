/** Runs tasks at most `count` at a time, in the order they were asked for. */
export function createLanes(count: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (running < count) running++;
    else await new Promise<void>((r) => waiting.push(r)); // takes over the finished task's place
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
