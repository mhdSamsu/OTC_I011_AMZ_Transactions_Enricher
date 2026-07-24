'use strict';

/**
 * Run async work over items with a fixed concurrency limit.
 * Prefer this over unbounded Promise.all to respect SP-API rate limits.
 */
export async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.from(items);
  const results = new Array(list.length);
  let nextIndex = 0;

  const runners = Array.from({ length: Math.min(concurrency, list.length) || 0 }, async () => {
    while (true) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= list.length) {
        return;
      }
      results[current] = await worker(list[current], current);
    }
  });

  await Promise.all(runners);
  return results;
}
