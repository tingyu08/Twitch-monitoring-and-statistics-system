/**
 * 登出交易 raw SQL 的真 PostgreSQL 整合測試。
 *
 * DELETE twitch_tokens ... RETURNING 三分支（viewer+streamer、
 * 只 viewer、只 streamer）以前只有 mock 測試；OR 條件寫錯會刪到
 * 旁觀者的 token、版本不符時誤刪重新登入的新 token，這些都要真
 * 資料列才驗得到。這支在 TEST_POSTGRES_URL 有設定時才執行（CI 已設
 * postgres:17 service），在獨立 schema 重放 migrations 建表。
 * 本機可用 PGlite socket server 驗證（--runInBand，最終以 CI 為準）。
 */

jest.mock("../../../db/prisma", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const helper =
    require("../../../../test-helpers/pg-test-db") as typeof import("../../../../test-helpers/pg-test-db");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return helper.mockPrismaModule("logout_pg");
});

import { prisma } from "../../../db/prisma";
import { createPgTestDb, describePg } from "../../../../test-helpers/pg-test-db";
import { runLogoutTransaction } from "../logout.service";

const pg = createPgTestDb("logout_pg");

async function insertToken(
  id: string,
  ownerType: string,
  viewerId: string | null,
  streamerId: string | null,
  refreshToken: string | null
): Promise<void> {
  await pg.exec(
    `INSERT INTO twitch_tokens
       (id, "ownerType", "viewerId", "streamerId", "accessToken", "refreshToken", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)`,
    [id, ownerType, viewerId, streamerId, `enc-access-${id}`, refreshToken]
  );
}

async function tokenIds(): Promise<string[]> {
  const rows = await pg.query<{ id: string }>(`SELECT id FROM twitch_tokens ORDER BY id`);
  return rows.map((row) => row.id);
}

describePg("logout transaction raw SQL（真 PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "tokenVersion", "updatedAt")
       VALUES
         ('lo-viewer', 'lo-viewer-tw', 3, CURRENT_TIMESTAMP),
         ('lo-viewer2', 'lo-viewer2-tw', 0, CURRENT_TIMESTAMP),
         ('lo-other', 'lo-other-tw', 0, CURRENT_TIMESTAMP),
         ('lo-viewer3', 'lo-viewer3-tw', 0, CURRENT_TIMESTAMP)`
    );
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES
         ('lo-streamer', 'lo-streamer-tw', 'Lo', CURRENT_TIMESTAMP),
         ('lo-streamer2', 'lo-streamer2-tw', 'Lo2', CURRENT_TIMESTAMP),
         ('lo-streamer-other', 'lo-streamer-other-tw', 'Other', CURRENT_TIMESTAMP)`
    );
    await pg.exec(
      `INSERT INTO refresh_token_families (id, "viewerId", "expiresAt")
       VALUES
         ('lo-family', 'lo-viewer', CURRENT_TIMESTAMP + interval '7 days'),
         ('lo-family-other', 'lo-other', CURRENT_TIMESTAMP + interval '7 days')`
    );
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("版本不符或缺版本：不刪 token、不遞增、family 保留", async () => {
    await insertToken("tok-viewer", "viewer", "lo-viewer", null, "enc-refresh-tok-viewer");
    await insertToken("tok-streamer", "streamer", null, "lo-streamer", null);
    await insertToken("tok-both", "streamer", "lo-viewer", "lo-streamer", "enc-refresh-tok-both");
    await insertToken("tok-other", "viewer", "lo-other", "lo-streamer-other", "enc-refresh-other");

    const mismatch = await runLogoutTransaction({
      viewerId: "lo-viewer",
      streamerId: "lo-streamer",
      tokenVersion: 2,
    });
    expect(mismatch).toEqual({ encryptedTokens: [], updatedTwitchUserId: null });

    const missing = await runLogoutTransaction({
      viewerId: "lo-viewer",
      streamerId: "lo-streamer",
      tokenVersion: undefined,
    });
    expect(missing).toEqual({ encryptedTokens: [], updatedTwitchUserId: null });

    expect(await tokenIds()).toEqual(["tok-both", "tok-other", "tok-streamer", "tok-viewer"]);
    const viewer = await pg.query<{ tokenVersion: number }>(
      `SELECT "tokenVersion" FROM viewers WHERE id = 'lo-viewer'`
    );
    expect(viewer[0]!.tokenVersion).toBe(3);
    const families = await pg.query<{ id: string }>(
      `SELECT id FROM refresh_token_families ORDER BY id`
    );
    expect(families.map((row) => row.id)).toEqual(["lo-family", "lo-family-other"]);
  });

  it("viewer+streamer：兩邊 token 列全刪並回傳、版本遞增、family 刪、旁觀者不動", async () => {
    const result = await runLogoutTransaction({
      viewerId: "lo-viewer",
      streamerId: "lo-streamer",
      tokenVersion: 3,
    });

    expect(result.updatedTwitchUserId).toBe("lo-viewer-tw");
    expect([...result.encryptedTokens].sort()).toEqual([
      "enc-access-tok-both",
      "enc-access-tok-streamer",
      "enc-access-tok-viewer",
      "enc-refresh-tok-both",
      "enc-refresh-tok-viewer",
    ]);
    expect(await tokenIds()).toEqual(["tok-other"]);
    const viewer = await pg.query<{ tokenVersion: number }>(
      `SELECT "tokenVersion" FROM viewers WHERE id = 'lo-viewer'`
    );
    expect(viewer[0]!.tokenVersion).toBe(4);
    const families = await pg.query<{ id: string }>(`SELECT id FROM refresh_token_families`);
    expect(families.map((row) => row.id)).toEqual(["lo-family-other"]);
  });

  it("只 viewer：只刪 viewer 列，streamer 列保留", async () => {
    await insertToken("tok-v2", "viewer", "lo-viewer2", null, null);
    await insertToken("tok-v2-both", "streamer", "lo-viewer2", "lo-streamer2", null);
    await insertToken("tok-s2", "streamer", null, "lo-streamer2", null);

    const result = await runLogoutTransaction({
      viewerId: "lo-viewer2",
      streamerId: undefined,
      tokenVersion: 0,
    });

    expect([...result.encryptedTokens].sort()).toEqual([
      "enc-access-tok-v2",
      "enc-access-tok-v2-both",
    ]);
    expect(await tokenIds()).toEqual(["tok-other", "tok-s2"]);
  });

  it("只 streamer：只刪 streamer 列，不遞增任何 viewer 版本", async () => {
    await insertToken("tok-s2-both", "streamer", "lo-other", "lo-streamer2", null);
    const result = await runLogoutTransaction({
      viewerId: undefined,
      streamerId: "lo-streamer2",
      tokenVersion: undefined,
    });

    expect(result.updatedTwitchUserId).toBeNull();
    expect([...result.encryptedTokens].sort()).toEqual([
      "enc-access-tok-s2",
      "enc-access-tok-s2-both",
    ]);
    expect(await tokenIds()).toEqual(["tok-other"]);
    const viewer = await pg.query<{ tokenVersion: number }>(
      `SELECT "tokenVersion" FROM viewers WHERE id = 'lo-viewer2'`
    );
    expect(viewer[0]!.tokenVersion).toBe(1);
  });

  it("原子性：token DELETE 失敗時版本遞增與 family 刪除一併回滾", async () => {
    await insertToken("tok-atomic", "streamer", "lo-viewer3", "lo-streamer", null);
    await pg.exec(
      `INSERT INTO refresh_token_families (id, "viewerId", "expiresAt")
       VALUES ('lo-family3', 'lo-viewer3', CURRENT_TIMESTAMP + interval '7 days')`
    );
    await pg.exec(`
      CREATE OR REPLACE FUNCTION fail_token_delete() RETURNS trigger AS $$
      BEGIN
        IF OLD.id = 'tok-atomic' THEN
          RAISE EXCEPTION 'forced delete failure';
        END IF;
        RETURN OLD;
      END;
      $$ LANGUAGE plpgsql`);
    await pg.exec(
      `CREATE TRIGGER fail_token_delete_trigger
         BEFORE DELETE ON twitch_tokens
         FOR EACH ROW EXECUTE FUNCTION fail_token_delete()`
    );
    try {
      await expect(
        runLogoutTransaction({
          viewerId: "lo-viewer3",
          streamerId: "lo-streamer",
          tokenVersion: 0,
        })
      ).rejects.toThrow();
    } finally {
      await pg.exec(`DROP TRIGGER IF EXISTS fail_token_delete_trigger ON twitch_tokens`);
      await pg.exec(`DROP FUNCTION IF EXISTS fail_token_delete()`);
    }
    const viewer = await pg.query<{ tokenVersion: number }>(
      `SELECT "tokenVersion" FROM viewers WHERE id = 'lo-viewer3'`
    );
    expect(viewer[0]!.tokenVersion).toBe(0);
    expect(await tokenIds()).toContain("tok-atomic");
    const families = await pg.query<{ id: string }>(
      `SELECT id FROM refresh_token_families WHERE id = 'lo-family3'`
    );
    expect(families).toHaveLength(1);
  });
});
