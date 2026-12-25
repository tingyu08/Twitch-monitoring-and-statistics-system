jest.mock("../../../db/prisma", () => {
  const mockPrisma = {
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
    streamerSettingTemplate: {
      create: jest.fn(),
      count: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
  };
  mockPrisma.$transaction.mockImplementation((fn: (tx: typeof mockPrisma) => unknown) =>
    fn(mockPrisma)
  );
  return { prisma: mockPrisma };
});

// 第 6 輪審查 FB：資格檢查直接 mock 回傳值
jest.mock("../../../utils/viewer-eligibility", () => ({
  lockFollowOwnerEligible: jest.fn(),
}));

import { Prisma } from "@prisma/client";
import { prisma } from "../../../db/prisma";
import { BadRequestError } from "../../../utils/errors";
import { lockFollowOwnerEligible } from "../../../utils/viewer-eligibility";
import { MAX_TEMPLATES_PER_STREAMER, TemplateService } from "../template.service";

function p2025(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("Record not found", {
    code: "P2025",
    clientVersion: "test",
  });
}

describe("TemplateService", () => {
  const now = new Date("2025-01-01T00:00:00.000Z");
  let service: TemplateService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new TemplateService();
    (prisma.streamerSettingTemplate.count as jest.Mock).mockResolvedValue(0);
    (lockFollowOwnerEligible as jest.Mock).mockResolvedValue(true);
    (prisma as unknown as { $executeRaw: jest.Mock }).$executeRaw.mockResolvedValue(1);
  });

  it("create serializes tags and maps response", async () => {
    (prisma.streamerSettingTemplate.create as jest.Mock).mockResolvedValue({
      id: "tpl-1",
      templateName: "Default",
      title: "Title",
      gameId: "g1",
      gameName: "Game",
      tags: JSON.stringify(["fun", "fps"]),
      createdAt: now,
      updatedAt: now,
    });

    const result = await service.create("streamer-1", {
      templateName: "Default",
      title: "Title",
      gameId: "g1",
      gameName: "Game",
      tags: ["fun", "fps"],
    });

    expect(prisma.streamerSettingTemplate.create).toHaveBeenCalledWith({
      data: {
        streamerId: "streamer-1",
        templateName: "Default",
        title: "Title",
        gameId: "g1",
        gameName: "Game",
        tags: JSON.stringify(["fun", "fps"]),
      },
    });
    expect(result.tags).toEqual(["fun", "fps"]);
  });

  it("create stores null tags and falls back to []", async () => {
    (prisma.streamerSettingTemplate.create as jest.Mock).mockResolvedValue({
      id: "tpl-2",
      templateName: "No Tags",
      title: null,
      gameId: null,
      gameName: null,
      tags: null,
      createdAt: now,
      updatedAt: now,
    });

    const result = await service.create("streamer-1", { templateName: "No Tags", title: "Title" });

    expect(prisma.streamerSettingTemplate.create).toHaveBeenCalledWith({
      data: {
        streamerId: "streamer-1",
        templateName: "No Tags",
        title: "Title",
        gameId: undefined,
        gameName: undefined,
        tags: null,
      },
    });
    expect(result.tags).toEqual([]);
  });

  it("findAll returns mapped templates in desc order", async () => {
    (prisma.streamerSettingTemplate.findMany as jest.Mock).mockResolvedValue([
      {
        id: "tpl-1",
        templateName: "A",
        title: null,
        gameId: null,
        gameName: null,
        tags: null,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const result = await service.findAll("streamer-1");

    expect(prisma.streamerSettingTemplate.findMany).toHaveBeenCalledWith({
      where: { streamerId: "streamer-1" },
      orderBy: { createdAt: "desc" },
      take: MAX_TEMPLATES_PER_STREAMER,
    });
    expect(result).toEqual([
      {
        id: "tpl-1",
        templateName: "A",
        title: null,
        gameId: null,
        gameName: null,
        tags: [],
        createdAt: now,
        updatedAt: now,
      },
    ]);
  });

  it("findById returns null when template does not exist", async () => {
    (prisma.streamerSettingTemplate.findFirst as jest.Mock).mockResolvedValue(null);

    const result = await service.findById("tpl-missing", "streamer-1");

    expect(prisma.streamerSettingTemplate.findFirst).toHaveBeenCalledWith({
      where: { id: "tpl-missing", streamerId: "streamer-1" },
    });
    expect(result).toBeNull();
  });

  it("findById returns mapped template when found", async () => {
    (prisma.streamerSettingTemplate.findFirst as jest.Mock).mockResolvedValue({
      id: "tpl-1",
      templateName: "Found",
      title: "T",
      gameId: "g1",
      gameName: "Game",
      tags: JSON.stringify(["tag1"]),
      createdAt: now,
      updatedAt: now,
    });

    const result = await service.findById("tpl-1", "streamer-1");

    expect(result).toEqual({
      id: "tpl-1",
      templateName: "Found",
      title: "T",
      gameId: "g1",
      gameName: "Game",
      tags: ["tag1"],
      createdAt: now,
      updatedAt: now,
    });
  });

  // 第 6 輪審查 FB：不存在/已被並行刪除回 null，不丟 P2025
  it("update returns null when template is missing", async () => {
    (prisma.streamerSettingTemplate.update as jest.Mock).mockRejectedValue(p2025());

    const result = await service.update("tpl-missing", "streamer-1", {
      templateName: "Updated",
      title: "Title",
    });

    expect(result).toBeNull();
    expect(prisma.streamerSettingTemplate.update).toHaveBeenCalledWith({
      where: { id: "tpl-missing", streamerId: "streamer-1" },
      data: expect.objectContaining({ templateName: "Updated", title: "Title" }),
    });
  });

  it("update serializes tags when provided", async () => {
    (prisma.streamerSettingTemplate.findFirst as jest.Mock).mockResolvedValue({
      id: "tpl-1",
      streamerId: "streamer-1",
    });
    (prisma.streamerSettingTemplate.update as jest.Mock).mockResolvedValue({
      id: "tpl-1",
      templateName: "Updated",
      title: "New",
      gameId: "g2",
      gameName: "New Game",
      tags: JSON.stringify(["new"]),
      createdAt: now,
      updatedAt: now,
    });

    const result = await service.update("tpl-1", "streamer-1", {
      templateName: "Updated",
      title: "New",
      gameId: "g2",
      gameName: "New Game",
      tags: ["new"],
    });

    expect(prisma.streamerSettingTemplate.update).toHaveBeenCalledWith({
      where: { id: "tpl-1", streamerId: "streamer-1" },
      data: {
        templateName: "Updated",
        title: "New",
        gameId: "g2",
        gameName: "New Game",
        tags: JSON.stringify(["new"]),
      },
    });
    expect(result?.tags).toEqual(["new"]);
  });

  it("update keeps tags unchanged when omitted", async () => {
    (prisma.streamerSettingTemplate.findFirst as jest.Mock).mockResolvedValue({
      id: "tpl-1",
      streamerId: "streamer-1",
    });
    (prisma.streamerSettingTemplate.update as jest.Mock).mockResolvedValue({
      id: "tpl-1",
      templateName: "Updated",
      title: null,
      gameId: null,
      gameName: null,
      tags: null,
      createdAt: now,
      updatedAt: now,
    });

    await service.update("tpl-1", "streamer-1", { templateName: "Updated" });

    expect(prisma.streamerSettingTemplate.update).toHaveBeenCalledWith({
      where: { id: "tpl-1", streamerId: "streamer-1" },
      data: {
        templateName: "Updated",
        title: undefined,
        gameId: undefined,
        gameName: undefined,
        tags: undefined,
      },
    });
  });

  // 第 6 輪審查 FB：並行刪除第二個請求回 false，不丟 P2025
  it("delete returns false when template does not exist", async () => {
    (prisma.streamerSettingTemplate.delete as jest.Mock).mockRejectedValue(p2025());

    const result = await service.delete("tpl-missing", "streamer-1");

    expect(result).toBe(false);
    expect(prisma.streamerSettingTemplate.delete).toHaveBeenCalledWith({
      where: { id: "tpl-missing", streamerId: "streamer-1" },
    });
  });

  it("delete returns true when template is deleted", async () => {
    (prisma.streamerSettingTemplate.findFirst as jest.Mock).mockResolvedValue({
      id: "tpl-1",
      streamerId: "streamer-1",
    });
    (prisma.streamerSettingTemplate.delete as jest.Mock).mockResolvedValue(undefined);

    const result = await service.delete("tpl-1", "streamer-1");

    expect(prisma.streamerSettingTemplate.delete).toHaveBeenCalledWith({
      where: { id: "tpl-1", streamerId: "streamer-1" },
    });
    expect(result).toBe(true);
  });

  it("rethrows prisma errors from create", async () => {
    (prisma.streamerSettingTemplate.create as jest.Mock).mockRejectedValue(new Error("db failed"));

    await expect(
      service.create("streamer-1", { templateName: "X", title: "Title" })
    ).rejects.toThrow("db failed");
  });

  // 第 6 輪審查 CG N2：language 要真的寫進 DB 並回傳。
  it("persists and returns language on create and update", async () => {
    const row = {
      id: "tpl-lang",
      templateName: "Lang",
      title: "Title",
      gameId: null as string | null,
      gameName: null as string | null,
      tags: null as string | null,
      language: "zh-hk",
      createdAt: now,
      updatedAt: now,
    };
    (prisma.streamerSettingTemplate.create as jest.Mock).mockResolvedValue(row);
    const created = await service.create("streamer-1", {
      templateName: "Lang",
      title: "Title",
      language: "zh-hk",
    });
    expect(prisma.streamerSettingTemplate.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ language: "zh-hk" }),
    });
    expect(created.language).toBe("zh-hk");

    (prisma.streamerSettingTemplate.findFirst as jest.Mock).mockResolvedValue(row);
    (prisma.streamerSettingTemplate.update as jest.Mock).mockResolvedValue({
      ...row,
      language: "other",
    });
    const updated = await service.update("tpl-lang", "streamer-1", { language: "other" });
    expect(prisma.streamerSettingTemplate.update).toHaveBeenCalledWith({
      where: { id: "tpl-lang", streamerId: "streamer-1" },
      data: expect.objectContaining({ language: "other" }),
    });
    expect(updated?.language).toBe("other");
  });

  // 第 6 輪審查 DL N1：每位實況主模板數量上限。
  it("rejects create with TEMPLATE_LIMIT_REACHED once the limit is reached", async () => {
    (prisma.streamerSettingTemplate.count as jest.Mock).mockResolvedValue(
      MAX_TEMPLATES_PER_STREAMER
    );

    const promise = service.create("streamer-1", { templateName: "Over", title: "Title" });

    await expect(promise).rejects.toBeInstanceOf(BadRequestError);
    await expect(promise).rejects.toMatchObject({ code: "TEMPLATE_LIMIT_REACHED" });
    expect(prisma.streamerSettingTemplate.count).toHaveBeenCalledWith({
      where: { streamerId: "streamer-1" },
    });
    expect(prisma.streamerSettingTemplate.create).not.toHaveBeenCalled();
  });

  it("allows create when one slot below the limit", async () => {
    (prisma.streamerSettingTemplate.count as jest.Mock).mockResolvedValue(
      MAX_TEMPLATES_PER_STREAMER - 1
    );
    (prisma.streamerSettingTemplate.create as jest.Mock).mockResolvedValue({
      id: "tpl-last",
      templateName: "Last",
      title: null,
      gameId: null,
      gameName: null,
      tags: null,
      language: null,
      createdAt: now,
      updatedAt: now,
    });

    const result = await service.create("streamer-1", { templateName: "Last", title: "Title" });

    expect(result.id).toBe("tpl-last");
    expect(prisma.streamerSettingTemplate.create).toHaveBeenCalledTimes(1);
  });

  // 第 6 輪審查 FB：create 在 advisory lock 後才 count（並行上限串行化；
  // 真實並行行為 Jest 測不到，只能驗證 lock 呼叫順序）
  it("takes advisory lock before counting on create", async () => {
    (prisma.streamerSettingTemplate.create as jest.Mock).mockResolvedValue({
      id: "tpl-lock",
      templateName: "Lock",
      title: null,
      gameId: null,
      gameName: null,
      tags: null,
      language: null,
      createdAt: now,
      updatedAt: now,
    });

    await service.create("streamer-1", { templateName: "Lock", title: "Title" });

    const executeRaw = (prisma as unknown as { $executeRaw: jest.Mock }).$executeRaw;
    expect(executeRaw).toHaveBeenCalledTimes(1);
    const sqlText = (executeRaw.mock.calls[0][0] as string[]).join("?");
    expect(sqlText).toContain("pg_advisory_xact_lock");
    expect(executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      (prisma.streamerSettingTemplate.count as jest.Mock).mock.invocationCallOrder[0]
    );
  });

  // 第 6 輪審查 FB：刪帳後 create 被資格檢查擋下，不寫入匿名列
  it("rejects create when streamer no longer eligible", async () => {
    (lockFollowOwnerEligible as jest.Mock).mockResolvedValue(false);

    await expect(
      service.create("streamer-1", { templateName: "Ghost", title: "Title" })
    ).rejects.toMatchObject({
      code: "STREAMER_NOT_ELIGIBLE",
    });
    expect(prisma.streamerSettingTemplate.create).not.toHaveBeenCalled();
  });
});
