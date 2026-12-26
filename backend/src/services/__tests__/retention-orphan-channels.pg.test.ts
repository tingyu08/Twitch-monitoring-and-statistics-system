/**
 * 零參照孤兒頻道清除的真 PostgreSQL 整合測試。
 *
 * mock 測試只能驗 SQL 形狀，驗不到「先取批再過濾參照會漏刪」這類
 * 語意錯誤：候選前段全是有參照的頻道時，後面的孤兒必須仍被刪完。
 * 本檔在獨立 schema 重放 migrations 建表，走 purgeOrphanChannels
 * 真碼路徑；只 mock write guard 與 logger。
 */

jest.mock("../../db/prisma", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const helper =
    require("../../../test-helpers/pg-test-db") as typeof import("../../../test-helpers/pg-test-db");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return helper.mockPrismaModule("orphan_pg");
});
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => unknown) => fn()),
}));

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { purgeOrphanChannels } from "../retention-cleanup.service";

const pg = createPgTestDb("orphan_pg");

async function seedChannel(
  id: string,
  overrides: { source?: string; isMonitored?: boolean } = {}
): Promise<void> {
  await pg.exec(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", source, "isMonitored", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, now())`,
    [id, `tw-${id}`, id, overrides.source ?? "external", overrides.isMonitored ?? false]
  );
}

describePg("purgeOrphanChannels (real PostgreSQL)", () => {
  const saved = process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS;

  beforeAll(() => pg.init());
  afterAll(async () => {
    if (saved === undefined) delete process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS;
    else process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS = saved;
    await pg.teardown(prisma);
  });

  it("前面塞滿有參照的候選，後面的孤兒仍刪完；有參照/監控中/非 external 不刪", async () => {
    // 205 個有追蹤參照的候選（超過一批 200），孤兒排在後面
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", source, "isMonitored", "updatedAt")
       SELECT 'ref-' || g, 'tw-ref-' || g, 'ref-' || g, 'external', false, now()
       FROM generate_series(1, 205) AS g`
    );
    await pg.exec(
      `INSERT INTO user_follows (id, "userId", "userType", "channelId")
       SELECT 'follow-' || g, 'viewer-orphan-pg', 'viewer', 'ref-' || g
       FROM generate_series(1, 205) AS g`
    );
    await seedChannel("orphan-1");
    await seedChannel("orphan-2");
    await seedChannel("orphan-3");
    await seedChannel("monitored-orphan", { isMonitored: true });
    await seedChannel("platform-orphan", { source: "platform" });

    process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS = "true";
    expect(await purgeOrphanChannels()).toBe(3);

    const remaining = await pg.query<{ id: string }>(
      `SELECT id FROM channels WHERE id NOT LIKE 'ref-%' ORDER BY id`
    );
    expect(remaining.map((row) => row.id)).toEqual(["monitored-orphan", "platform-orphan"]);
    const referenced = await pg.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM channels WHERE id LIKE 'ref-%'`
    );
    expect(referenced[0]?.count).toBe("205");
  });
});
