// 第 6 輪審查 EV：刪帳競態資格檢查（M6 invariant）共用 helper
import { lockFollowOwnerEligible, lockViewerEligible } from "../viewer-eligibility";

function makeTx(rows: Array<{ id: string }>) {
  return {
    $queryRaw: jest.fn().mockResolvedValue(rows),
  };
}

describe("viewer-eligibility (review-r6-EV)", () => {
  it("locks the viewer row FOR SHARE and requires not anonymized", async () => {
    const tx = makeTx([{ id: "v1" }]);
    await expect(lockViewerEligible(tx as never, "v1")).resolves.toBe(true);

    const sql = tx.$queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    const text = sql.strings.join("?");
    expect(text).toContain("FROM viewers");
    expect(text).toContain('"isAnonymized" = false');
    expect(text).toContain("FOR SHARE");
    expect(sql.values).toEqual(["v1"]);
  });

  it("returns false when the viewer is anonymized or missing", async () => {
    const tx = makeTx([]);
    await expect(lockViewerEligible(tx as never, "v1")).resolves.toBe(false);
  });

  it("streamer follow owner locks the streamers row and rejects anonymized id", async () => {
    const tx = makeTx([{ id: "s1" }]);
    await expect(lockFollowOwnerEligible(tx as never, "s1", "streamer")).resolves.toBe(true);

    const sql = tx.$queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    const text = sql.strings.join("?");
    expect(text).toContain("FROM streamers");
    expect(text).toContain('"twitchUserId" NOT LIKE');
    expect(text).toContain("FOR SHARE");
    expect(sql.values[0]).toBe("s1");
    expect(String(sql.values[1])).toContain("DELETED");
  });

  it("streamer follow owner returns false after deletion anonymization", async () => {
    const tx = makeTx([]);
    await expect(lockFollowOwnerEligible(tx as never, "s1", "streamer")).resolves.toBe(false);
  });
});
