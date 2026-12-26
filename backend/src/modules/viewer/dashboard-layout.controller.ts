import { sendError } from "../../utils/error-response";
import type { Response } from "express";
import { dashboardLayoutService } from "./dashboard-layout.service";
import { logger } from "../../utils/logger";
import { BadRequestError, NotFoundError } from "../../utils/errors";
import type { AuthRequest } from "../auth/auth.middleware";
import { getRecordField, getSingleStringValue, getStringField } from "../../utils/request-values";

export class DashboardLayoutController {
  public getLayout = async (req: AuthRequest, res: Response) => {
    try {
      const channelId = getSingleStringValue(req.params.channelId);
      const viewerId = req.user?.viewerId;

      if (!viewerId) return sendError(res, 401, "UNAUTHORIZED", "Unauthorized");
      if (!channelId) return sendError(res, 400, "BAD_REQUEST", "channelId is required");

      const layout = await dashboardLayoutService.getLayout(viewerId, channelId);

      res.json({ layout }); // Returns null or layout object
    } catch (error) {
      logger.error("DashboardLayout", "Error getting layout", error);
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };

  public saveLayout = async (req: AuthRequest, res: Response) => {
    try {
      // AC 5.1: POST /api/viewer/:viewerId/dashboard-layout
      // Body: { channelId, layout }
      // But route will likely be /api/viewer/dashboard/layout (without viewerId in path, derived from token)
      // Or /api/viewer/stats/:channelId/layout
      // Let's stick to using token for viewerId.

      const channelId = getStringField(req.body, "channelId");
      const layout: unknown = getRecordField(req.body, "layout");
      const viewerId = req.user?.viewerId;

      if (!viewerId) return sendError(res, 401, "UNAUTHORIZED", "Unauthorized");
      if (!channelId || !layout)
        return sendError(res, 400, "BAD_REQUEST", "Missing channelId or layout");

      await dashboardLayoutService.saveLayout(viewerId, channelId, layout);
      res.json({ success: true });
    } catch (error) {
      // channel 不存在回 404、layout 格式錯誤回 400。
      if (error instanceof NotFoundError) {
        return sendError(res, 404, error.code, "Channel not found");
      }
      if (error instanceof BadRequestError) {
        return sendError(res, 400, error.code, "Invalid layout format");
      }
      logger.error("DashboardLayout", "Error saving layout", error);
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };

  public resetLayout = async (req: AuthRequest, res: Response) => {
    try {
      const channelId = getSingleStringValue(req.params.channelId);
      const viewerId = req.user?.viewerId;

      if (!viewerId) return sendError(res, 401, "UNAUTHORIZED", "Unauthorized");
      if (!channelId) return sendError(res, 400, "BAD_REQUEST", "channelId is required");

      await dashboardLayoutService.resetLayout(viewerId, channelId);
      res.json({ success: true, message: "Layout reset to default" });
    } catch (error) {
      logger.error("DashboardLayout", "Error resetting layout", error);
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };
}

export const dashboardLayoutController = new DashboardLayoutController();
