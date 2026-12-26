import { sendError } from "../../utils/error-response";
import type { Response } from "express";
import { streamerSettingsService } from "./streamer-settings.service";
import type { AuthRequest } from "../auth/auth.middleware";
import { logger } from "../../utils/logger";
import {
  BadRequestError,
  NotFoundError,
  TwitchReauthRequiredError,
  TwitchUpstreamError,
} from "../../utils/errors";
import { getSingleStringValue } from "../../utils/request-values";
import {
  createTemplateSchema,
  updateSettingsSchema,
  updateTemplateSchema,
} from "./streamer-settings.schema";

// Twitch 授權失效統一回 403 + TWITCH_REAUTH_REQUIRED，
// 與 app session 401 及一般 403 區分，前端據此提示重新登入。
function respondTwitchReauthRequired(res: Response) {
  return sendError(
    res,
    403,
    "TWITCH_REAUTH_REQUIRED",
    "Twitch authorization expired. Please re-authenticate."
  );
}

// Twitch 上游失敗依狀態回 429（TWITCH_RATE_LIMITED，
// 帶 Retry-After）或 502（TWITCH_UPSTREAM_UNAVAILABLE），不再 500。
function respondTwitchUpstreamError(res: Response, error: TwitchUpstreamError) {
  logger.warn(
    "StreamerSettings",
    `Twitch upstream failure: status=${error.upstreamStatus ?? "network"} code=${error.code}`
  );
  if (error.retryAfterMs !== undefined) {
    res.setHeader("Retry-After", String(Math.ceil(error.retryAfterMs / 1000)));
  }
  return sendError(
    res,
    error.statusCode,
    error.code,
    error.statusCode === 429
      ? "Twitch rate limit exceeded. Please retry later."
      : "Twitch upstream unavailable. Please retry later."
  );
}

export class StreamerSettingsController {
  // 獲取設定
  async getSettings(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return sendError(res, 403, "FORBIDDEN", "Not a streamer or not authenticated");
      }
      const settings = await streamerSettingsService.getChannelInfo(streamerId);
      if (!settings) {
        return sendError(res, 404, "SETTINGS_NOT_FOUND", "Settings not found");
      }
      return res.json(settings);
    } catch (error) {
      if (error instanceof TwitchReauthRequiredError) {
        logger.warn("StreamerSettings", "Get settings requires Twitch re-auth:", error.message);
        return respondTwitchReauthRequired(res);
      }
      if (error instanceof TwitchUpstreamError) {
        return respondTwitchUpstreamError(res, error);
      }
      logger.error("StreamerSettings", "Get settings error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  }

  // 更新設定
  async updateSettings(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return sendError(res, 403, "FORBIDDEN", "Not a streamer or not authenticated");
      }
      // service 失敗一律丟錯、成功才回 true，原本
      // `success === false` 的 400 分支不可達，移除；Twitch 拒絕內容時改由
      // BadRequestError 走下方 catch 回 400。
      // req.body 是 any；路由 validateRequest 已驗證，這裡以同一
      // schema 再 parse 取得型別化 DTO（直呼 controller 也擋得住）。
      await streamerSettingsService.updateChannelInfo(
        streamerId,
        updateSettingsSchema.body.parse(req.body)
      );
      return res.json({ success: true });
    } catch (error) {
      if (error instanceof TwitchReauthRequiredError) {
        logger.warn("StreamerSettings", "Update settings requires Twitch re-auth:", error.message);
        return respondTwitchReauthRequired(res);
      }
      if (error instanceof TwitchUpstreamError) {
        return respondTwitchUpstreamError(res, error);
      }
      if (error instanceof BadRequestError) {
        logger.warn("StreamerSettings", "Twitch rejected settings update:", error.message);
        return sendError(
          res,
          400,
          error.code,
          "Twitch rejected the settings update. Please check title, category and tags."
        );
      }
      logger.error("StreamerSettings", "Update settings error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  }

  // 搜尋遊戲
  async searchGames(req: AuthRequest, res: Response) {
    try {
      const query = getSingleStringValue(req.query.q) ?? "";
      const games = await streamerSettingsService.searchGames(query);
      return res.json(games);
    } catch (error) {
      // 上游失敗回 502，前端據此顯示搜尋失敗而非查無結果
      logger.error("StreamerSettings", "Search games error:", error);
      return sendError(res, 502, "GAME_SEARCH_UNAVAILABLE", "Game search unavailable");
    }
  }

  // 列出模板
  async listTemplates(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return sendError(res, 403, "FORBIDDEN", "Not a streamer or not authenticated");
      }
      const templates = await streamerSettingsService.getTemplates(streamerId);
      return res.json(templates);
    } catch (error) {
      logger.error("StreamerSettings", "List templates error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  }

  // 建立模板
  async createTemplate(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return sendError(res, 403, "FORBIDDEN", "Not a streamer or not authenticated");
      }
      const template = await streamerSettingsService.createTemplate(
        streamerId,
        createTemplateSchema.body.parse(req.body)
      );
      return res.status(201).json(template);
    } catch (error) {
      // 模板數量達上限回 400 + 穩定 code（TEMPLATE_LIMIT_REACHED）。
      if (error instanceof BadRequestError) {
        logger.warn("StreamerSettings", "Create template rejected:", error.message);
        return sendError(res, 400, error.code, error.message);
      }
      logger.error("StreamerSettings", "Create template error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Failed to create template");
    }
  }

  // 更新模板
  async updateTemplate(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return sendError(res, 403, "FORBIDDEN", "Not a streamer or not authenticated");
      }

      const templateId = getSingleStringValue(req.params.id);
      if (!templateId) {
        return sendError(res, 400, "BAD_REQUEST", "Template ID is required");
      }
      const updatedTemplate = await streamerSettingsService.updateTemplate(
        streamerId,
        templateId,
        updateTemplateSchema.body.parse(req.body)
      );
      return res.json(updatedTemplate);
    } catch (error) {
      if (error instanceof NotFoundError) {
        return sendError(res, 404, error.code, error.message);
      }
      logger.error("StreamerSettings", "Update template error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Failed to update template");
    }
  }

  // 刪除模板
  async deleteTemplate(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return sendError(res, 403, "FORBIDDEN", "Not a streamer or not authenticated");
      }
      const templateId = getSingleStringValue(req.params.id);
      if (!templateId) {
        return sendError(res, 400, "BAD_REQUEST", "Template ID is required");
      }
      await streamerSettingsService.deleteTemplate(streamerId, templateId);
      return res.json({ success: true });
    } catch (error) {
      if (error instanceof NotFoundError) {
        return sendError(res, 404, error.code, error.message);
      }
      logger.error("StreamerSettings", "Delete template error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Failed to delete template");
    }
  }
}

export const streamerSettingsController = new StreamerSettingsController();
