/**
 * channel-stats-sync 真 PostgreSQL 整合測試：execute() 同步頻道
 * 狀態（每日頻道聚合表已移除，不再有該表寫入）。
 * TEST_POSTGRES_URL 未設時整檔 skip（CI 已設）。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("chan_stats_pg")
);

jest.mock("../../services/unified-twitch.service", () => ({
  unifiedTwitchService: { getChannelInfoByIds: jest.fn() },
}));

jest.mock("../../services/chat-listener-manager", () => ({
  chatListenerManager: { stopListening: jest.fn().mockResolvedValue(undefined) },
}));

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { unifiedTwitchService } from "../../services/unified-twitch.service";
import { ChannelStatsSyncJob } from "../channel-stats-sync.job";

const pg = createPgTestDb("chan_stats_pg");
const getChannelInfoByIds = unifiedTwitchService.getChannelInfoByIds as jest.Mock;
const MAIN = "channel-cs-main";

describePg("channel-stats-sync（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "isMonitored", "updatedAt")
       VALUES ($1, 'twitch-cs-main', 'login-cs-main', true, CURRENT_TIMESTAMP)`,
      [MAIN]
    );
    getChannelInfoByIds.mockResolvedValue(
      new Map([["twitch-cs-main", { login: "login-cs-main", isLive: false }]])
    );
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("execute 同步頻道狀態", async () => {
    const result = await new ChannelStatsSyncJob().execute();
    expect(result.synced).toBe(1);
    expect(result.failed).toBe(0);
    const rows = await pg.query<{ id: string; isLive: boolean }>(
      `SELECT id, "isLive" FROM channels WHERE id = $1`,
      [MAIN]
    );
    expect(rows).toEqual([{ id: MAIN, isLive: false }]);
  });
});
