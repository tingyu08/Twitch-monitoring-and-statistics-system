jest.mock("../../../db/prisma", () => ({
  prisma: {
    viewerDashboardLayout: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      deleteMany: jest.fn(),
    },
  },
}));

import { prisma } from "../../../db/prisma";
import { DashboardLayoutService } from "../dashboard-layout.service";
import { NotFoundError } from "../../../utils/errors";

describe("DashboardLayoutService", () => {
  const service = new DashboardLayoutService();

  const viewerId = "viewer-1";
  const channelId = "channel-1";

  const validLayout = [
    {
      i: "card-1",
      x: 0,
      y: 0,
      w: 2,
      h: 3,
      minW: 1,
      maxW: 4,
      minH: 1,
      maxH: 6,
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("getLayout", () => {
    it("returns null when no stored layout exists", async () => {
      (prisma.viewerDashboardLayout.findUnique as jest.Mock).mockResolvedValue(null);

      const result = await service.getLayout(viewerId, channelId);

      expect(prisma.viewerDashboardLayout.findUnique).toHaveBeenCalledWith({
        where: { viewerId_channelId: { viewerId, channelId } },
      });
      expect(result).toBeNull();
    });

    it("returns validated layout when stored JSON is valid", async () => {
      (prisma.viewerDashboardLayout.findUnique as jest.Mock).mockResolvedValue({
        layout: JSON.stringify(validLayout),
      });

      const result = await service.getLayout(viewerId, channelId);

      expect(result).toEqual(validLayout);
    });

    it("returns null when stored JSON cannot be parsed", async () => {
      (prisma.viewerDashboardLayout.findUnique as jest.Mock).mockResolvedValue({
        layout: "{not-json}",
      });

      const result = await service.getLayout(viewerId, channelId);

      expect(result).toBeNull();
    });

    it("returns null when stored layout fails schema validation", async () => {
      (prisma.viewerDashboardLayout.findUnique as jest.Mock).mockResolvedValue({
        layout: JSON.stringify([{ i: "bad", x: 0, y: 0, w: 0, h: 1 }]),
      });

      const result = await service.getLayout(viewerId, channelId);

      expect(result).toBeNull();
    });
  });

  describe("saveLayout", () => {
    it("validates and upserts serialized layout", async () => {
      const persisted = {
        viewerId,
        channelId,
        layout: JSON.stringify(validLayout),
      };
      (prisma.viewerDashboardLayout.upsert as jest.Mock).mockResolvedValue(persisted);

      const result = await service.saveLayout(viewerId, channelId, validLayout);

      expect(prisma.viewerDashboardLayout.upsert).toHaveBeenCalledWith({
        where: { viewerId_channelId: { viewerId, channelId } },
        create: {
          viewerId,
          channelId,
          layout: JSON.stringify(validLayout),
        },
        update: {
          layout: JSON.stringify(validLayout),
        },
      });
      expect(result).toBe(persisted);
    });

    it("strips unknown fields before persisting", async () => {
      const layoutWithExtraField = [
        {
          i: "card-1",
          x: 1,
          y: 2,
          w: 3,
          h: 4,
          extra: "drop-me",
        },
      ];
      (prisma.viewerDashboardLayout.upsert as jest.Mock).mockResolvedValue({ id: "row-1" });

      await service.saveLayout(viewerId, channelId, layoutWithExtraField);

      expect(prisma.viewerDashboardLayout.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            layout: JSON.stringify([{ i: "card-1", x: 1, y: 2, w: 3, h: 4 }]),
          }),
        })
      );
    });

    it("throws when layout payload is invalid", async () => {
      await expect(
        service.saveLayout(viewerId, channelId, [{ i: "bad", x: 0, y: 0, w: 0, h: 1 }])
      ).rejects.toThrow();

      expect(prisma.viewerDashboardLayout.upsert).not.toHaveBeenCalled();
    });
  });

  // 第 6 輪審查 BK N7：channel 不存在（FK P2003）轉 NotFoundError。
  describe("saveLayout channel not found", () => {
    it("maps P2003 foreign key violation to NotFoundError", async () => {
      (prisma.viewerDashboardLayout.upsert as jest.Mock).mockRejectedValue(
        Object.assign(new Error("Foreign key constraint failed"), { code: "P2003" })
      );

      await expect(
        service.saveLayout(viewerId, "missing-channel", validLayout)
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it("rethrows other database errors unchanged", async () => {
      const dbError = new Error("db down");
      (prisma.viewerDashboardLayout.upsert as jest.Mock).mockRejectedValue(dbError);

      await expect(service.saveLayout(viewerId, channelId, validLayout)).rejects.toBe(dbError);
    });
  });

  // 第 6 輪審查 BK N7：reset 改 deleteMany，冪等。
  describe("resetLayout", () => {
    it("deletes saved layout for viewer and channel", async () => {
      (prisma.viewerDashboardLayout.deleteMany as jest.Mock).mockResolvedValue({ count: 1 });

      const result = await service.resetLayout(viewerId, channelId);

      expect(prisma.viewerDashboardLayout.deleteMany).toHaveBeenCalledWith({
        where: { viewerId, channelId },
      });
      expect(result).toEqual({ count: 1 });
    });

    it("succeeds when there is no saved layout (idempotent)", async () => {
      (prisma.viewerDashboardLayout.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });

      await expect(service.resetLayout(viewerId, "never-saved")).resolves.toEqual({ count: 0 });
    });

    it("propagates real database failures", async () => {
      (prisma.viewerDashboardLayout.deleteMany as jest.Mock).mockRejectedValue(
        new Error("db fail")
      );

      await expect(service.resetLayout(viewerId, channelId)).rejects.toThrow("db fail");
    });
  });
});
