jest.mock("../../db/prisma", () => ({
  prisma: {
    channel: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
    },
  },
}));

import { prisma } from "../../db/prisma";
import {
  channelExists,
  findChannelIdByName,
  findChannelIdsByNames,
} from "../channel-lookup.service";

// AED（rescore-2 #5）：鎖定抽出的頻道名查 id 查詢形狀
// （同名舊頻道不可搶先：監控中優先、其次最近更新）與批次 first-wins。
describe("channel-lookup.service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("channelExists 只選 id 點查", async () => {
    (prisma.channel.findUnique as jest.Mock).mockResolvedValue({ id: "c1" });
    await expect(channelExists("c1")).resolves.toBe(true);
    expect(prisma.channel.findUnique).toHaveBeenCalledWith({
      where: { id: "c1" },
      select: { id: true },
    });
    (prisma.channel.findUnique as jest.Mock).mockResolvedValue(null);
    await expect(channelExists("missing")).resolves.toBe(false);
  });

  it("findChannelIdByName 查詢形狀與查無回 null", async () => {
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
    await expect(findChannelIdByName("somechannel")).resolves.toBe("c1");
    expect(prisma.channel.findFirst).toHaveBeenCalledWith({
      where: { channelName: "somechannel" },
      orderBy: [{ isMonitored: "desc" }, { updatedAt: "desc" }],
      select: { id: true },
    });
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue(null);
    await expect(findChannelIdByName("missing")).resolves.toBeNull();
  });

  it("findChannelIdsByNames 批次查詢、同名 first-wins、key 小寫", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      { id: "new", channelName: "dup" },
      { id: "old", channelName: "dup" },
      { id: "c2", channelName: "Other" },
    ]);
    const result = await findChannelIdsByNames(["dup", "other"]);
    expect(prisma.channel.findMany).toHaveBeenCalledWith({
      where: { channelName: { in: ["dup", "other"] } },
      orderBy: [{ isMonitored: "desc" }, { updatedAt: "desc" }],
      select: { id: true, channelName: true },
    });
    expect(result.get("dup")).toBe("new");
    expect(result.get("other")).toBe("c2");
  });

  it("findChannelIdsByNames 空陣列不打 DB", async () => {
    await expect(findChannelIdsByNames([])).resolves.toEqual(new Map());
    expect(prisma.channel.findMany).not.toHaveBeenCalled();
  });
});
