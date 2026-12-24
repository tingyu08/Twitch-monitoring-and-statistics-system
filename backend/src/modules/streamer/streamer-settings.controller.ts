import type { Response } from "express";
import { streamerSettingsService } from "./streamer-settings.service";
import type { AuthRequest } from "../auth/auth.middleware";
import { logger } from "../../utils/logger";
import { BadRequestError, TwitchReauthRequiredError } from "../../utils/errors";
import { getSingleStringValue } from "../../utils/request-values";

// 第 6 輪審查 CP N2：Twitch 授權失效統一回 403 + TWITCH_REAUTH_REQUIRED，
// 與 app session 401 及一般 403 區分，前端據此提示重新登入。
function respondTwitchReauthRequired(res: Response) {
  return res.status(403).json({
    error: "Twitch authorization expired. Please re-authenticate.",
    code: "TWITCH_REAUTH_REQUIRED",
  });
}

export class StreamerSettingsController {
  // 獲取設定
  async getSettings(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return res.status(403).json({ error: "Not a streamer or not authenticated" });
      }
      const settings = await streamerSettingsService.getChannelInfo(streamerId);
      if (!settings) {
        return res.status(404).json({ error: "Settings not found" });
      }
      return res.json(settings);
    } catch (error) {
      if (error instanceof TwitchReauthRequiredError) {
        logger.warn("StreamerSettings", "Get settings requires Twitch re-auth:", error.message);
        return respondTwitchReauthRequired(res);
      }
      logger.error("StreamerSettings", "Get settings error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  }

  // 更新設定
  async updateSettings(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return res.status(403).json({ error: "Not a streamer or not authenticated" });
      }
      // 第 6 輪審查 BK N5：service 失敗一律丟錯、成功才回 true，原本
      // `success === false` 的 400 分支不可達，移除；Twitch 拒絕內容時改由
      // BadRequestError 走下方 catch 回 400。
      await streamerSettingsService.updateChannelInfo(streamerId, req.body);
      return res.json({ success: true });
    } catch (error) {
      if (error instanceof TwitchReauthRequiredError) {
        logger.warn("StreamerSettings", "Update settings requires Twitch re-auth:", error.message);
        return respondTwitchReauthRequired(res);
      }
      if (error instanceof BadRequestError) {
        logger.warn("StreamerSettings", "Twitch rejected settings update:", error.message);
        return res.status(400).json({
          error: "Twitch rejected the settings update. Please check title, category and tags.",
          code: error.code,
        });
      }
      logger.error("StreamerSettings", "Update settings error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  }

  // 搜尋遊戲
  async searchGames(req: AuthRequest, res: Response) {
    try {
      const query = getSingleStringValue(req.query.q) ?? "";
      const games = await streamerSettingsService.searchGames(query);
      return res.json(games);
    } catch (error) {
      // 第 6 輪審查 LP：上游失敗回 502，前端據此顯示搜尋失敗而非查無結果
      logger.error("StreamerSettings", "Search games error:", error);
      return res
        .status(502)
        .json({ error: "Game search unavailable", code: "GAME_SEARCH_UNAVAILABLE" });
    }
  }

  // 列出模板
  async listTemplates(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return res.status(403).json({ error: "Not a streamer or not authenticated" });
      }
      const templates = await streamerSettingsService.getTemplates(streamerId);
      return res.json(templates);
    } catch (error) {
      logger.error("StreamerSettings", "List templates error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  }

  // 建立模板
  async createTemplate(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return res.status(403).json({ error: "Not a streamer or not authenticated" });
      }
      const template = await streamerSettingsService.createTemplate(streamerId, req.body);
      return res.status(201).json(template);
    } catch (error) {
      // 第 6 輪審查 DL N1：模板數量達上限回 400 + 穩定 code（TEMPLATE_LIMIT_REACHED）。
      if (error instanceof BadRequestError) {
        logger.warn("StreamerSettings", "Create template rejected:", error.message);
        return res.status(400).json({ error: error.message, code: error.code });
      }
      logger.error("StreamerSettings", "Create template error:", error);
      return res.status(500).json({ error: "Failed to create template" });
    }
  }

  // 更新模板
  async updateTemplate(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return res.status(403).json({ error: "Not a streamer or not authenticated" });
      }

      const templateId = getSingleStringValue(req.params.id);
      if (!templateId) {
        return res.status(400).json({ error: "Template ID is required" });
      }
      const updatedTemplate = await streamerSettingsService.updateTemplate(
        streamerId,
        templateId,
        req.body
      );
      return res.json(updatedTemplate);
    } catch (error) {
      if (error instanceof Error && error.message.includes("Template not found")) {
        return res.status(404).json({ error: error.message });
      }
      logger.error("StreamerSettings", "Update template error:", error);
      return res.status(500).json({ error: "Failed to update template" });
    }
  }

  // 刪除模板
  async deleteTemplate(req: AuthRequest, res: Response) {
    try {
      const streamerId = req.user?.streamerId;
      if (!streamerId) {
        return res.status(403).json({ error: "Not a streamer or not authenticated" });
      }
      const templateId = getSingleStringValue(req.params.id);
      if (!templateId) {
        return res.status(400).json({ error: "Template ID is required" });
      }
      await streamerSettingsService.deleteTemplate(streamerId, templateId);
      return res.json({ success: true });
    } catch (error) {
      if (error instanceof Error && error.message.includes("Template not found")) {
        return res.status(404).json({ error: error.message });
      }
      logger.error("StreamerSettings", "Delete template error:", error);
      return res.status(500).json({ error: "Failed to delete template" });
    }
  }
}

export const streamerSettingsController = new StreamerSettingsController();
