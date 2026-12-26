/**
 * AEQ（rescore-2 #57）：channel_daily_stats 為只寫不讀彙總，已停寫。
 * 本 pg 測試驗 execute() 不再建/更新該表（既有列原封不動，含訂閱欄位；
 * 刪表待下一批部署，見 prisma/migrations/README.md）。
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

describePg("channel-stats-sync 停寫 channel_daily_stats（PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", "isMonitored", "updatedAt")
       VALUES ($1, 'twitch-cs-main', 'login-cs-main', true, CURRENT_TIMESTAMP)`,
      [MAIN]
    );
    await pg.exec(
      `INSERT INTO channel_daily_stats
         (id, "channelId", date, "streamSeconds", "streamCount", "subsTotal", "subsDelta",
          "updatedAt")
       VALUES ('cds-cs-existing', $1, CURRENT_TIMESTAMP, 1, 1, 777, 7, CURRENT_TIMESTAMP)`,
      [MAIN]
    );
    getChannelInfoByIds.mockResolvedValue(
      new Map([["twitch-cs-main", { login: "login-cs-main", isLive: false }]])
    );
  });

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("execute 不建新列、不更新既有列", async () => {
    const result = await new ChannelStatsSyncJob().execute();
    expect(result.synced).toBe(1);
    expect(result.failed).toBe(0);
    const rows = await pg.query<{ id: string; streamSeconds: number; subsTotal: number }>(
      `SELECT id, "streamSeconds", "subsTotal" FROM channel_daily_stats`
    );
    expect(rows).toEqual([{ id: "cds-cs-existing", streamSeconds: 1, subsTotal: 777 }]);
  });
});
