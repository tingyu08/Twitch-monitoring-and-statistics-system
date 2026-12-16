/**
 * Tests for the shared viewer write advisory lock (Round 6 review, KT).
 * All multi-viewer transactions must take locks in the same sorted order
 * or they can deadlock against each other.
 */
import { lockViewerWrites, VIEWER_WRITE_ADVISORY_LOCK_NAMESPACE } from "../viewer-write-lock";

describe("lockViewerWrites", () => {
  it("dedupes and takes locks in sorted order regardless of input order", async () => {
    const calls: Array<{ strings: string[]; values: unknown[] }> = [];
    const tx = {
      $executeRaw: jest.fn(async (sql: { strings: string[]; values: unknown[] }) => {
        calls.push(sql);
        return 1;
      }),
    };

    await lockViewerWrites(tx, ["v2", "v1", "v2", "v10"]);

    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.values[1])).toEqual(["v1", "v10", "v2"]);
    for (const call of calls) {
      expect(call.strings.join(" ")).toContain("pg_advisory_xact_lock");
      expect(call.values[0]).toBe(VIEWER_WRITE_ADVISORY_LOCK_NAMESPACE);
    }
  });

  it("does nothing for an empty list", async () => {
    const tx = { $executeRaw: jest.fn(async () => 1) };
    await lockViewerWrites(tx, []);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});
