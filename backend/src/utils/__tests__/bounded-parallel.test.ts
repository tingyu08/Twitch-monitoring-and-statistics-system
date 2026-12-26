/**
 * AEK（rescore-2 #14）：有限並行 allSettled helper
 */
import { mapBoundedParallelSettled } from "../bounded-parallel";

describe("mapBoundedParallelSettled", () => {
  it("preserves order and attempts every item despite failures", async () => {
    const attempted: number[] = [];
    const results = await mapBoundedParallelSettled([1, 2, 3, 4, 5], 2, async (n) => {
      attempted.push(n);
      if (n === 3) throw new Error("boom");
      return n * 10;
    });
    expect(attempted).toEqual([1, 2, 3, 4, 5]);
    expect(results.map((r) => r.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    expect(results[0]).toEqual({ status: "fulfilled", value: 10 });
    expect(results[4]).toEqual({ status: "fulfilled", value: 50 });
  });

  it("never exceeds the concurrency width", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    await mapBoundedParallelSettled(
      Array.from({ length: 20 }, (_, i) => i),
      4,
      async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
      }
    );
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("handles empty input", async () => {
    await expect(mapBoundedParallelSettled([], 8, async () => 1)).resolves.toEqual([]);
  });
});
