import type { Response } from "express";
import type { AuthRequest } from "../auth/auth.middleware";
import { logger } from "../../utils/logger";
import { getViewerMessageStats } from "./viewer-message-stats.service";
import { getSingleStringValue } from "../../utils/request-values";
import { parseStatsDate } from "../../utils/iso-date";
import { MAX_STATS_RANGE_DAYS } from "../../constants";
import { prisma } from "../../db/prisma";

// 第 6 輪審查 WZ：日期格式/範圍驗證自 getMessageStats 抽出（純搬移，
// 檢查順序與錯誤訊息不變）；回錯誤訊息，合法回 null。
function validateMessageStatsDateRange(
  startDateStr: string | undefined,
  endDateStr: string | undefined
): string | null {
  // 第 6 輪審查 EX：有傳的日期先驗格式 + 年份範圍，非法回 400，
  // 不再讓超出範圍的年份進 service 後變 500。只傳一邊維持允許
  // （service 語意：缺 end 用現在、缺 start 用 end 往前 30 天）。
  const parsedStart = startDateStr ? parseStatsDate(startDateStr) : null;
  const parsedEnd = endDateStr ? parseStatsDate(endDateStr) : null;
  if ((startDateStr && !parsedStart) || (endDateStr && !parsedEnd)) {
    return "Invalid date format. Use YYYY-MM-DD";
  }

  // RF：單邊日期也算實際範圍（缺 end=今天、缺 start=end-30天），
  // 超過上限回 400，不靜默截斷
  const now = new Date();
  const effectiveEnd =
    parsedEnd ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const effectiveStart = parsedStart ?? new Date(effectiveEnd.getTime() - 30 * 86400000);
  if (effectiveStart > effectiveEnd) {
    return "startDate must be before endDate";
  }
  if ((effectiveEnd.getTime() - effectiveStart.getTime()) / 86400000 > MAX_STATS_RANGE_DAYS) {
    return "Date range must not exceed 365 days";
  }
  // 第 6 輪審查 JS：兩邊都有傳時比照 stats 端點驗範圍，不靜默改範圍
  if (parsedStart && parsedEnd) {
    if (parsedStart > parsedEnd) {
      return "startDate must be before endDate";
    }
    if ((parsedEnd.getTime() - parsedStart.getTime()) / 86400000 > MAX_STATS_RANGE_DAYS) {
      return "Date range must not exceed 365 days";
    }
  }
  return null;
}

export class ViewerMessageStatsController {
  public getMessageStats = async (req: AuthRequest, res: Response) => {
    const viewerId = getSingleStringValue(req.params.viewerId);
    const channelId = getSingleStringValue(req.params.channelId);
    const startDateStr = getSingleStringValue(req.query.startDate);
    const endDateStr = getSingleStringValue(req.query.endDate);

    const startTime = Date.now();

    try {
      if (!viewerId || !channelId) {
        return res.status(400).json({ error: "viewerId and channelId are required" });
      }

      // 不論 role，一律只能讀取自己的 viewerId（登入者的 role 皆為 "streamer"）
      if (!req.user?.viewerId || req.user.viewerId !== viewerId) {
        return res.status(403).json({ error: "Forbidden" });
      }

      const dateRangeError = validateMessageStatsDateRange(startDateStr, endDateStr);
      if (dateRangeError) {
        return res.status(400).json({ error: dateRangeError });
      }

      // JS：頻道不存在回 404，不回 200 假零資料並寫快取
      const channel = await prisma.channel.findUnique({
        where: { id: channelId },
        select: { id: true },
      });
      if (!channel) {
        return res.status(404).json({ error: "Channel not found" });
      }

      const result = await getViewerMessageStats(viewerId, channelId, startDateStr, endDateStr);

      const totalTime = Date.now() - startTime;
      logger.debug("ViewerMessageStats", `Stats retrieved in ${totalTime}ms`);

      return res.json(result);
    } catch (error) {
      logger.error("ViewerMessageStats", "Error getting stats", error);
      return res.status(500).json({ error: "Internal Server Error" });
    }
  };
}
