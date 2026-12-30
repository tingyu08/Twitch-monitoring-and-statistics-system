import { renderRawSql } from "../../../test-helpers/owner-scope";
import { prisma } from "../../db/prisma";
import {
  anonymizeDeletedChannels,
  cleanupCheerIdentityRetention,
  cleanupPrivacyAuditIpRetention,
  purgeOrphanChannels,
} from "../retention-cleanup.service";

jest.mock("../../db/prisma", () => ({
  prisma: {
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
    channel: { findMany: jest.fn() },
  },
}));
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => unknown) => fn()),
}));

const executeRaw = prisma.$executeRaw as jest.Mock;

describe("retention cleanup", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.CHEER_IDENTITY_RETENTION_DAYS;
    delete process.env.PRIVACY_AUDIT_IP_RETENTION_DAYS;
    delete process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS;
    delete process.env.ACCOUNT_DELETION_ANONYMIZE_CHANNELS;
  });
  afterAll(() => {
    process.env = saved;
  });

  it("env unset: defaults enabled (365/90 days, orphan purge)", async () => {
    executeRaw.mockResolvedValue(0);
    expect(await cleanupCheerIdentityRetention()).toBe(0);
    expect(await cleanupPrivacyAuditIpRetention()).toBe(0);
    expect(await purgeOrphanChannels()).toBe(0);
    expect(executeRaw).toHaveBeenCalledTimes(3);
  });

  it("explicitly disabled (0/false): no SQL issued", async () => {
    process.env.CHEER_IDENTITY_RETENTION_DAYS = "0";
    process.env.PRIVACY_AUDIT_IP_RETENTION_DAYS = "0";
    process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS = "false";
    expect(await cleanupCheerIdentityRetention()).toBe(0);
    expect(await cleanupPrivacyAuditIpRetention()).toBe(0);
    expect(await purgeOrphanChannels()).toBe(0);
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it("cheer retention batches until short batch and only touches identity columns", async () => {
    process.env.CHEER_IDENTITY_RETENTION_DAYS = "365";
    executeRaw.mockResolvedValueOnce(3000).mockResolvedValueOnce(12);
    expect(await cleanupCheerIdentityRetention()).toBe(3012);
    const sql = executeRaw.mock.calls[0][0].strings.join("?");
    expect(sql).toContain("UPDATE cheer_events");
    expect(sql).toContain('"twitchUserId" IS NOT NULL');
    expect(sql).not.toContain("bits");
  });

  it("audit IP retention clears ip/userAgent only", async () => {
    process.env.PRIVACY_AUDIT_IP_RETENTION_DAYS = "90";
    executeRaw.mockResolvedValueOnce(3);
    expect(await cleanupPrivacyAuditIpRetention()).toBe(3);
    const sql = executeRaw.mock.calls[0][0].strings.join("?");
    expect(sql).toContain("UPDATE privacy_audit_logs");
    expect(sql).toContain('"ipAddress" = NULL');
  });

  it("orphan purge requires streamerId null, external, disabled, zero references", async () => {
    process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS = "true";
    executeRaw.mockResolvedValueOnce(1);
    expect(await purgeOrphanChannels()).toBe(1);
    const sql = executeRaw.mock.calls[0][0].strings.join("?");
    expect(sql).toContain('"streamerId" IS NULL');
    expect(sql).toContain("NOT EXISTS (SELECT 1 FROM user_follows");
    expect(sql).toContain("NOT EXISTS (SELECT 1 FROM viewer_channel_messages");
    // 參照過濾必須在取批 LIMIT 之前，否則有參照的候選佔滿一批時
    // 後面的孤兒永遠清不到、且刪不滿一批就提早停
    expect(sql.indexOf("NOT EXISTS")).toBeLessThan(sql.indexOf("LIMIT"));
    // 外層重複純量條件，鎖後重驗擋下期間被認領的頻道
    expect(sql.match(/"streamerId" IS NULL/g)).toHaveLength(2);
    expect(sql.match(/"isMonitored" = false/g)).toHaveLength(2);
    // 小批次（部分關聯表無 channelId 索引，cascade 成本高）
    expect(executeRaw.mock.calls[0][0].values).toContain(200);
  });
  it("匿名化關閉時不發任何 SQL", async () => {
    process.env.ACCOUNT_DELETION_ANONYMIZE_CHANNELS = "false";
    expect(await anonymizeDeletedChannels()).toBe(0);
    expect(executeRaw).not.toHaveBeenCalled();
    expect(prisma.channel.findMany).not.toHaveBeenCalled();
  });

  it("匿名化：失聯追蹤 SQL 含刪帳標記與 active token 條件，摘要只比對名稱", async () => {
    executeRaw.mockResolvedValue(0);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    expect(await anonymizeDeletedChannels(new Date("2026-12-27T00:00:00Z"))).toBe(0);
    const sqls = executeRaw.mock.calls.map((call) => call[0].strings.join("?"));
    const staleSql = sqls.find((sql) => sql.includes("DELETE FROM user_follows"));
    expect(staleSql).toContain('"streamerId" IS NULL');
    expect(staleSql).toContain("t.status = 'active'");
    expect(staleSql).toContain('v."updatedAt" >=');
    // 存活是「近期更新 OR 有 active token」：寫成 AND 會把剛登出
    // 或久未登入但 token 有效的追蹤者誤判失聯
    expect(staleSql).toMatch(/v\."updatedAt" >= \?\s+OR EXISTS/);
    expect(staleSql).toMatch(/s\."updatedAt" >= \?\s+OR EXISTS/);
    const summarySql = sqls.find((sql) => sql.includes("viewer_channel_summary"));
    expect(summarySql).toContain('"channelName" <>');
    // 只比對名稱不比對 avatarUrl，避免與刷新來回改寫
    expect(summarySql).not.toContain('"avatarUrl" <>');
  });

  // 少了頻道條件，所有人的頻道摘要名稱都會變成「已刪除頻道」
  it("摘要改名只動已匿名化的頻道", async () => {
    executeRaw.mockResolvedValue(0);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);

    await anonymizeDeletedChannels();

    const sqls = executeRaw.mock.calls.map((call) =>
      renderRawSql([call[0].strings, ...call[0].values])
    );
    expect(sqls.find((sql) => sql.startsWith("UPDATE viewer_channel_summary"))).toContain(
      `WHERE vcs."channelId" IN ( SELECT id FROM channels ` +
        `WHERE "twitchChannelId" LIKE 'DELETED\\_CHANNEL\\_%' ) AND (vcs."channelName" <>`
    );
  });

  // 少了 channelId 條件，匿名化一個頻道就會清空全站的場次標題（補不回來），
  // 並刪光全站觀眾側的影片與剪輯
  it("匿名化只清該頻道的場次標題、影片與剪輯", async () => {
    executeRaw.mockResolvedValue(0);
    // 第一次查待停監控的頻道，第二次查待匿名化的頻道
    (prisma.channel.findMany as jest.Mock)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "ch-gone" }]);
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: "ch-gone" }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      viewerChannelVideo: { deleteMany: jest.fn() },
      viewerChannelClip: { deleteMany: jest.fn() },
    };
    (prisma.$transaction as jest.Mock).mockImplementationOnce(
      (run: (client: typeof tx) => Promise<boolean>) => run(tx)
    );

    expect(await anonymizeDeletedChannels()).toBe(1);

    const sqls = tx.$executeRaw.mock.calls.map((call) =>
      renderRawSql([call[0].strings, ...call[0].values])
    );
    expect(sqls.find((sql) => sql.startsWith("UPDATE stream_sessions"))).toContain(
      `WHERE "channelId" = 'ch-gone' AND (title IS NOT NULL OR`
    );
    const onlyThisChannel = { where: { channelId: "ch-gone" } };
    expect(tx.viewerChannelVideo.deleteMany.mock.calls).toEqual([[onlyThisChannel]]);
    expect(tx.viewerChannelClip.deleteMany.mock.calls).toEqual([[onlyThisChannel]]);
  });
});
