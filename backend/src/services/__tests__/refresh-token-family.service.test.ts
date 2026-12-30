/**
 * refresh 輪換/寬限/重用分級單元測試。
 * 真 PostgreSQL 行為（並發、SQL 語意）見 refresh-token-family.pg.test.ts。
 */
jest.mock("../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
    viewer: { updateMany: jest.fn() },
  },
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { renderRawSql } from "../../../test-helpers/owner-scope";
import { prisma } from "../../db/prisma";
import { rotateRefreshTokenFamily } from "../refresh-token-family.service";

const queryRaw = prisma.$queryRaw as jest.Mock;
const executeRaw = prisma.$executeRaw as jest.Mock;
const transaction = prisma.$transaction as jest.Mock;
const viewerUpdateMany = prisma.viewer.updateMany as jest.Mock;

const NOW = new Date("2026-12-25T12:00:00Z");

function diagnostic(overrides: Record<string, unknown> = {}) {
  return {
    viewerId: "viewer-1",
    generation: 1,
    createdAt: new Date(NOW.getTime() - 24 * 3600_000),
    rotatedAt: new Date(NOW.getTime() - 30_000),
    expiresAt: new Date(NOW.getTime() + 7 * 24 * 3600_000),
    dbNow: NOW,
    tokenVersion: 1,
    isAnonymized: false,
    twitchUserId: "twitch-1",
    ...overrides,
  };
}

const input = { fid: "family-1", gen: 0, viewerId: "viewer-1", tokenVersion: 1 };

beforeEach(() => {
  jest.clearAllMocks();
  executeRaw.mockResolvedValue(1);
  transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
    callback(prisma)
  );
});

describe("rotateRefreshTokenFamily", () => {
  it("代次相符：原子輪換回新代次", async () => {
    queryRaw.mockResolvedValueOnce([{ generation: 1 }]);
    await expect(rotateRefreshTokenFamily(input)).resolves.toEqual({
      kind: "rotated",
      gen: 1,
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("差 1 代且在 60 秒寬限內：grace 重簽目前代次、不寫 DB", async () => {
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([diagnostic()]);
    await expect(rotateRefreshTokenFamily(input)).resolves.toEqual({
      kind: "grace",
      gen: 1,
    });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("差 1 代過寬限：只刪該 family，不 bump", async () => {
    queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([diagnostic({ rotatedAt: new Date(NOW.getTime() - 61_000) })]);
    const outcome = await rotateRefreshTokenFamily(input);
    expect(outcome).toMatchObject({ kind: "reuse", bumped: false, generationGap: 1 });
    expect(executeRaw).toHaveBeenCalledTimes(1);
    // 少了 id 條件會刪掉全站同代次的 family，把不相干的使用者登出
    expect(renderRawSql(executeRaw.mock.calls[0])).toBe(
      `DELETE FROM "refresh_token_families" WHERE "id" = 'family-1' AND "generation" = '1'`
    );
    expect(viewerUpdateMany).not.toHaveBeenCalled();
  });

  it("差 2 代以上：bump tokenVersion 並刪所有 family", async () => {
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([diagnostic({ generation: 2 })]);
    viewerUpdateMany.mockResolvedValue({ count: 1 });
    const outcome = await rotateRefreshTokenFamily(input);
    expect(outcome).toMatchObject({ kind: "reuse", bumped: true, generationGap: 2 });
    expect(viewerUpdateMany).toHaveBeenCalledWith({
      where: { id: "viewer-1", tokenVersion: 1 },
      data: { tokenVersion: { increment: 1 } },
    });
    expect(executeRaw).toHaveBeenCalledTimes(1);
  });

  it("差 2 代但 tokenVersion 已被他人 bump：不重複懲罰", async () => {
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([diagnostic({ generation: 2 })]);
    viewerUpdateMany.mockResolvedValue({ count: 0 });
    const outcome = await rotateRefreshTokenFamily(input);
    expect(outcome).toMatchObject({ kind: "reuse", bumped: false });
    expect(executeRaw).not.toHaveBeenCalled();
  });

  it.each([
    ["family 不存在", []],
    ["tokenVersion 不符（已登出）", [diagnostic({ tokenVersion: 2 })]],
    ["viewer 已匿名化", [diagnostic({ isAnonymized: true })]],
    ["family 已過期", [diagnostic({ expiresAt: new Date(NOW.getTime() - 1000) })]],
    ["viewerId 不符", [diagnostic({ viewerId: "viewer-2" })]],
  ])("%s：invalid，不刪不 bump", async (_name, rows) => {
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
    await expect(rotateRefreshTokenFamily(input)).resolves.toEqual({ kind: "invalid" });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(viewerUpdateMany).not.toHaveBeenCalled();
  });

  it("gen 大於 DB（備份還原）：invalid 不懲罰", async () => {
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([diagnostic({ generation: 0 })]);
    await expect(rotateRefreshTokenFamily({ ...input, gen: 5 })).resolves.toEqual({
      kind: "invalid",
    });
    expect(executeRaw).not.toHaveBeenCalled();
  });
});

describe("AEX #33 session 絕對上限", () => {
  afterEach(() => {
    delete process.env.SESSION_ABSOLUTE_MAX_DAYS;
  });
  it("超過絕對上限且代次相符：invalid，不誤判重用、不 bump", async () => {
    process.env.SESSION_ABSOLUTE_MAX_DAYS = "30";
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
      diagnostic({
        generation: 0,
        createdAt: new Date(NOW.getTime() - 31 * 24 * 3600_000),
      }),
    ]);
    await expect(rotateRefreshTokenFamily({ ...input, gen: 0 })).resolves.toEqual({
      kind: "invalid",
    });
    expect(viewerUpdateMany).not.toHaveBeenCalled();
    expect(executeRaw).not.toHaveBeenCalled();
  });
  it("未設 env：預設 30 天上限同樣擋下 31 天前的 family", async () => {
    delete process.env.SESSION_ABSOLUTE_MAX_DAYS;
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
      diagnostic({
        generation: 0,
        createdAt: new Date(NOW.getTime() - 31 * 24 * 3600_000),
      }),
    ]);
    await expect(rotateRefreshTokenFamily({ ...input, gen: 0 })).resolves.toEqual({
      kind: "invalid",
    });
    expect(viewerUpdateMany).not.toHaveBeenCalled();
  });
  it("設 0 停用：31 天前的 family 不因絕對上限被擋", async () => {
    process.env.SESSION_ABSOLUTE_MAX_DAYS = "0";
    queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        diagnostic({ createdAt: new Date(NOW.getTime() - 31 * 24 * 3600_000) }),
      ]);
    await expect(rotateRefreshTokenFamily(input)).resolves.toEqual({ kind: "grace", gen: 1 });
  });
});
