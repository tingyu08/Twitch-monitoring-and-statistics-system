import type { Response } from "express";
import { dashboardLayoutService } from "./dashboard-layout.service";
import { logger } from "../../utils/logger";
import { BadRequestError, NotFoundError } from "../../utils/errors";
import type { AuthRequest } from "../auth/auth.middleware";
import { getSingleStringValue } from "../../utils/request-values";

export class DashboardLayoutController {
  public getLayout = async (req: AuthRequest, res: Response) => {
    try {
      const channelId = getSingleStringValue(req.params.channelId);
      const viewerId = req.user?.viewerId;

      if (!viewerId) return res.status(401).json({ error: "Unauthorized" });
      if (!channelId) return res.status(400).json({ error: "channelId is required" });

      const layout = await dashboardLayoutService.getLayout(viewerId, channelId);

      res.json({ layout }); // Returns null or layout object
    } catch (error) {
      logger.error("DashboardLayout", "Error getting layout", error);
      res.status(500).json({ error: "Internal server error" });
    }
  };

  public saveLayout = async (req: AuthRequest, res: Response) => {
    try {
      // AC 5.1: POST /api/viewer/:viewerId/dashboard-layout
      // Body: { channelId, layout }
      // But route will likely be /api/viewer/dashboard/layout (without viewerId in path, derived from token)
      // Or /api/viewer/stats/:channelId/layout
      // Let's stick to using token for viewerId.

      const { channelId, layout } = req.body;
      const viewerId = req.user?.viewerId;

      if (!viewerId) return res.status(401).json({ error: "Unauthorized" });
      if (!channelId || !layout)
        return res.status(400).json({ error: "Missing channelId or layout" });

      await dashboardLayoutService.saveLayout(viewerId, channelId, layout);
      res.json({ success: true });
    } catch (error) {
      // 第 6 輪審查 BK N7：channel 不存在回 404、layout 格式錯誤回 400。
      if (error instanceof NotFoundError) {
        return res.status(404).json({ error: "Channel not found" });
      }
      if (error instanceof BadRequestError) {
        return res.status(400).json({ error: "Invalid layout format" });
      }
      logger.error("DashboardLayout", "Error saving layout", error);
      res.status(500).json({ error: "Internal server error" });
    }
  };

  public resetLayout = async (req: AuthRequest, res: Response) => {
    try {
      const channelId = getSingleStringValue(req.params.channelId);
      const viewerId = req.user?.viewerId;

      if (!viewerId) return res.status(401).json({ error: "Unauthorized" });
      if (!channelId) return res.status(400).json({ error: "channelId is required" });

      await dashboardLayoutService.resetLayout(viewerId, channelId);
      res.json({ success: true, message: "Layout reset to default" });
    } catch (error) {
      logger.error("DashboardLayout", "Error resetting layout", error);
      res.status(500).json({ error: "Internal server error" });
    }
  };
}

export const dashboardLayoutController = new DashboardLayoutController();
