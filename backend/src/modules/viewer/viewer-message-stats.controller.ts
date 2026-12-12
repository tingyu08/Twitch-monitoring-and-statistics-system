import type { Response } from "express";
import type { AuthRequest } from "../auth/auth.middleware";
import { logger } from "../../utils/logger";
import { getViewerMessageStats } from "./viewer-message-stats.service";
import { getSingleStringValue } from "../../utils/request-values";
import { parseStatsDate } from "../../utils/iso-date";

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

      // 第 6 輪審查 EX：有傳的日期先驗格式 + 年份範圍，非法回 400，
      // 不再讓超出範圍的年份進 service 後變 500。只傳一邊維持允許
      // （service 語意：缺 end 用現在、缺 start 用 end 往前 30 天）。
      if (
        (startDateStr && !parseStatsDate(startDateStr)) ||
        (endDateStr && !parseStatsDate(endDateStr))
      ) {
        return res.status(400).json({ error: "Invalid date format. Use YYYY-MM-DD" });
      }

      const result = await getViewerMessageStats(viewerId, channelId, startDateStr, endDateStr);

      const totalTime = Date.now() - startTime;
      logger.debug("ViewerMessageStats", `Stats retrieved in ${totalTime}ms for viewer ${viewerId}, channel ${channelId}`);

      return res.json(result);
    } catch (error) {
      logger.error("ViewerMessageStats", "Error getting stats", error);
      return res.status(500).json({ error: "Internal Server Error" });
    }
  };
}
