import { prisma } from "../../db/prisma";
import { z } from "zod";
import { BadRequestError, NotFoundError } from "../../utils/errors";

const layoutItemSchema = z.object({
  i: z.string(),
  x: z.number().int(),
  y: z.number().int(),
  w: z.number().int().positive(),
  h: z.number().int().positive(),
  minW: z.number().int().positive().optional(),
  maxW: z.number().int().positive().optional(),
  minH: z.number().int().positive().optional(),
  maxH: z.number().int().positive().optional(),
});

const dashboardLayoutSchema = z.array(layoutItemSchema).max(100);

export class DashboardLayoutService {
  async getLayout(viewerId: string, channelId: string) {
    const layout = await prisma.viewerDashboardLayout.findUnique({
      where: { viewerId_channelId: { viewerId, channelId } },
    });

    if (!layout) {
      return null;
    }

    try {
      const parsed = JSON.parse(layout.layout);
      const validated = dashboardLayoutSchema.safeParse(parsed);
      return validated.success ? validated.data : null;
    } catch {
      return null;
    }
  }

  async saveLayout(viewerId: string, channelId: string, layout: unknown) {
    // 第 6 輪審查 BK：layout 格式錯誤是 client 錯誤，回 400 不要 500。
    const parsed = dashboardLayoutSchema.safeParse(layout);
    if (!parsed.success) {
      throw new BadRequestError("Invalid layout format", "INVALID_LAYOUT_FORMAT");
    }
    const validatedLayout = parsed.data;
    const layoutStr = JSON.stringify(validatedLayout);
    try {
      return await prisma.viewerDashboardLayout.upsert({
        where: { viewerId_channelId: { viewerId, channelId } },
        create: {
          viewerId,
          channelId,
          layout: layoutStr,
        },
        update: {
          layout: layoutStr,
        },
      });
    } catch (error) {
      // 第 6 輪審查 BK N7：channel 不存在時 create 會撞外鍵（P2003），
      // 轉成 NotFoundError 讓 controller 回 404，而不是 500。
      if ((error as { code?: unknown } | null)?.code === "P2003") {
        throw new NotFoundError("Channel not found", "CHANNEL_NOT_FOUND");
      }
      throw error;
    }
  }

  /**
   * 第 6 輪審查 BK N7：改用 deleteMany，沒有自訂版面（或 channel 不存在）時
   * 刪 0 筆仍視為成功，reset 為冪等操作；原本 delete 找不到列會丟 P2025，
   * 又被包成誤導的 "Invalid layout format" 變 500。
   */
  async resetLayout(viewerId: string, channelId: string) {
    return prisma.viewerDashboardLayout.deleteMany({
      where: { viewerId, channelId },
    });
  }
}

export const dashboardLayoutService = new DashboardLayoutService();
