/**
 * Tests for the shared streamer-token picker (Round 3 review, stage P).
 */
jest.mock("../../db/prisma", () => ({
  prisma: {
    twitchToken: {
      findFirst: jest.fn(),
    },
  },
}));

import { prisma } from "../../db/prisma";
import { pickActiveStreamerToken } from "../twitch-token-picker";

describe("pickActiveStreamerToken (M5/L5)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue(null);
  });

  it("only picks active streamer tokens with a refresh token, newest first", async () => {
    await pickActiveStreamerToken({ streamerId: "streamer-1" });

    expect(prisma.twitchToken.findFirst).toHaveBeenCalledWith({
      where: {
        refreshToken: { not: null },
        ownerType: "streamer",
        status: "active",
        streamerId: "streamer-1",
      },
      orderBy: { updatedAt: "desc" },
      include: {
        streamer: {
          include: {
            channels: true,
          },
        },
      },
    });
  });

  it("pins to one streamer when streamerId is given", async () => {
    await pickActiveStreamerToken({ streamerId: "streamer-1" });

    expect((prisma.twitchToken.findFirst as jest.Mock).mock.calls[0][0].where).toEqual(
      expect.objectContaining({ streamerId: "streamer-1" })
    );
  });

  it("excludes already-tried token ids", async () => {
    await pickActiveStreamerToken({ streamerId: "streamer-1", excludeIds: ["token-1", "token-2"] });

    expect((prisma.twitchToken.findFirst as jest.Mock).mock.calls[0][0].where).toEqual(
      expect.objectContaining({ id: { notIn: ["token-1", "token-2"] } })
    );
  });

  it("returns the full record (expiresAt/updatedAt/channels) for the chat bot", async () => {
    const record = {
      id: "token-1",
      expiresAt: new Date(),
      updatedAt: new Date(),
      streamer: { channels: [{ channelName: "owner_channel" }] },
    };
    (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue(record);

    await expect(pickActiveStreamerToken({ streamerId: "streamer-1" })).resolves.toBe(record);
  });

  // 第 6 輪審查 CI：統一登入下每位登入者的 token 都是 ownerType "streamer"，
  // 未指定擁有者不得任挑一筆。
  describe("without an owner (Round 6 review CI)", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    afterEach(() => {
      process.env.NODE_ENV = originalNodeEnv;
    });

    it.each([undefined, null, ""])(
      "returns null without querying for streamerId %p",
      async (id) => {
        await expect(pickActiveStreamerToken({ streamerId: id })).resolves.toBeNull();
        expect(prisma.twitchToken.findFirst).not.toHaveBeenCalled();
      }
    );

    it("ignores the dev opt-in in production", async () => {
      process.env.NODE_ENV = "production";
      await expect(
        pickActiveStreamerToken({ streamerId: undefined, devAllowAnyOwner: true })
      ).resolves.toBeNull();
      expect(prisma.twitchToken.findFirst).not.toHaveBeenCalled();
    });

    it("allows an unscoped pick only with the dev opt-in outside production", async () => {
      process.env.NODE_ENV = "development";
      await pickActiveStreamerToken({ streamerId: undefined, devAllowAnyOwner: true });
      const where = (prisma.twitchToken.findFirst as jest.Mock).mock.calls[0][0].where;
      expect(where).not.toHaveProperty("streamerId");
    });
  });
});
