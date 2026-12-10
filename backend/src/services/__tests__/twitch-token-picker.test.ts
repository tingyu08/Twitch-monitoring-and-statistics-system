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
    await pickActiveStreamerToken({});

    expect(prisma.twitchToken.findFirst).toHaveBeenCalledWith({
      where: {
        refreshToken: { not: null },
        ownerType: "streamer",
        status: "active",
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
    await pickActiveStreamerToken({ excludeIds: ["token-1", "token-2"] });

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

    await expect(pickActiveStreamerToken({})).resolves.toBe(record);
  });
});
