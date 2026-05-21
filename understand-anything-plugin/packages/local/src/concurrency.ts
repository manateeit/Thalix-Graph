/**
 * Tiny p-limit clone — caps the number of concurrently-running promises.
 * Zero deps.
 */

export type Limiter = <T>(fn: () => Promise<T>) => Promise<T>;

export function pLimit(concurrency: number): Limiter {
  if (!Number.isFinite(concurrency) || concurrency < 1) {
    throw new Error(`pLimit: concurrency must be >= 1, got ${concurrency}`);
  }
  const max = Math.trunc(concurrency);

  let active = 0;
  const queue: Array<() => void> = [];

  const next = (): void => {
    if (active >= max) return;
    const job = queue.shift();
    if (job === undefined) return;
    active++;
    job();
  };

  return <T>(fn: () => Promise<T>): Promise<T> => {
    return new Promise<T>((resolveOuter, rejectOuter) => {
      const run = (): void => {
        Promise.resolve()
          .then(fn)
          .then(
            (value) => {
              active--;
              resolveOuter(value);
              next();
            },
            (err) => {
              active--;
              rejectOuter(err as Error);
              next();
            },
          );
      };
      queue.push(run);
      next();
    });
  };
}
