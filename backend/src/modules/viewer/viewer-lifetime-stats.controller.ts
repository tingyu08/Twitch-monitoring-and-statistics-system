import type { Response } from "express";
import { viewerLifetimeStatsService } from "./viewer-lifetime-stats.service";
import { LifetimeStatsChannelNotFoundError } from "./viewer-lifetime-stats.errors";
import { logger } from "../../utils/logger";
import type { AuthRequest } from "../auth/auth.middleware";
import { getSingleStringValue } from "../../utils/request-values";

export class ViewerLifetimeStatsController {
  public getLifetimeStats = async (req: AuthRequest, res: Response) => {
    try {
      const channelId = getSingleStringValue(req.params.channelId);
      const viewerId = req.user?.viewerId;

      if (!viewerId) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      // 第 6 輪審查 DY：與 message-stats 一致，路徑 :viewerId 必須等於登入者 viewerId，
      // 不符回 403（不再靜默忽略路徑參數）
      const pathViewerId = getSingleStringValue(req.params.viewerId);
      if (pathViewerId !== viewerId) {
        return res.status(403).json({ error: "Forbidden" });
      }

      if (!channelId) {
        return res.status(400).json({ error: "channelId is required" });
      }

      const result = await viewerLifetimeStatsService.getStats(viewerId, channelId);

      if (!result || !result.lifetimeStats) {
        // 返回一個空的預設結構，方便前端渲染 "無數據" 狀態（TZ：帶真實頻道名）
        return res.json({
          channelId,
          channelName: result?.channelName ?? "",
          channelDisplayName: result?.channelDisplayName ?? "",
          lifetimeStats: {
            watchTime: {
              totalMinutes: 0,
              totalHours: 0,
              avgSessionMinutes: 0,
              firstWatchedAt: null,
              lastWatchedAt: null,
            },
            messages: {
              totalMessages: 0,
              chatMessages: 0,
              subscriptions: 0,
              cheers: 0,
              totalBits: 0,
            },
            loyalty: {
              trackingDays: 0,
              longestStreakDays: 0,
              currentStreakDays: 0,
            },
            activity: {
              activeDaysLast30: 0,
              activeDaysLast90: 0,
              mostActiveMonth: null,
              mostActiveMonthCount: 0,
            },
            rankings: { watchTimePercentile: 0, messagePercentile: 0 },
          },
          badges: [],
          radarScores: {
            watchTime: 0,
            interaction: 0,
            loyalty: 0,
            activity: 0,
            contribution: 0,
            community: 0,
          },
        });
      }

      res.json(result);
    } catch (error) {
      // 第 6 輪審查 BS：不存在的 channelId 回 404 而非 500
      if (error instanceof LifetimeStatsChannelNotFoundError) {
        return res.status(404).json({ error: "Channel not found" });
      }
      logger.error("ViewerLifetimeStats", "Error getting lifetime stats", error);
      res.status(500).json({ error: "Internal server error" });
    }
  };
}

export const viewerLifetimeStatsController = new ViewerLifetimeStatsController();
