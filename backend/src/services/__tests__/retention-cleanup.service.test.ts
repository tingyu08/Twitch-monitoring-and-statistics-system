import { prisma } from "../../db/prisma";
import {
  cleanupCheerIdentityRetention,
  cleanupPrivacyAuditIpRetention,
  purgeOrphanChannels,
} from "../retention-cleanup.service";

jest.mock("../../db/prisma", () => ({
  prisma: { $executeRaw: jest.fn() },
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => unknown) => fn()),
}));

const executeRaw = prisma.$executeRaw as jest.Mock;

describe("retention cleanup (AEX #31/#27)", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.CHEER_IDENTITY_RETENTION_DAYS;
    delete process.env.PRIVACY_AUDIT_IP_RETENTION_DAYS;
    delete process.env.ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS;
  });
  afterAll(() => {
    process.env = saved;
  });

  it("env unset: no SQL issued (default behavior unchanged)", async () => {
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
  });
});
