import { Router } from "express";
import { streamerSettingsController } from "./streamer-settings.controller";
import { requireAuth } from "../auth/auth.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import { noCache } from "../../middlewares/cache-control.middleware";
import {
  createTemplateSchema,
  updateSettingsSchema,
  updateTemplateSchema,
  searchGamesSchema,
  deleteTemplateSchema,
} from "./streamer-settings.schema";

const router = Router();

// 第 6 輪審查 CG N4：原本 router.use(requireAuth()) 掛在 streamer router 的 "/"，
// 會攔下所有 /api/streamer/* 請求，連後面的公開 /:streamerId/* 端點也要登入。
// 改成逐路由 requireAuth，只保護本檔的設定 / 模板端點。

// ========== 頻道設定 ==========

// GET /api/streamer/settings - 獲取當前頻道設定
// PS：私人設定不可進瀏覽器快取
router.get("/settings", requireAuth(), noCache, (req, res) =>
  streamerSettingsController.getSettings(req, res)
);

// POST /api/streamer/settings - 更新頻道設定
router.post("/settings", requireAuth(), validateRequest(updateSettingsSchema), (req, res) =>
  streamerSettingsController.updateSettings(req, res)
);

// GET /api/streamer/games/search?q=xxx - 搜尋遊戲分類
router.get("/games/search", requireAuth(), validateRequest(searchGamesSchema), (req, res) =>
  streamerSettingsController.searchGames(req, res)
);

// ========== 設定模板 ==========

// GET /api/streamer/templates - 列出所有模板
// PS：私人模板不可進瀏覽器快取
router.get("/templates", requireAuth(), noCache, (req, res) =>
  streamerSettingsController.listTemplates(req, res)
);

// POST /api/streamer/templates - 建立模板
router.post("/templates", requireAuth(), validateRequest(createTemplateSchema), (req, res) =>
  streamerSettingsController.createTemplate(req, res)
);

// PUT /api/streamer/templates/:id - 更新模板
router.put("/templates/:id", requireAuth(), validateRequest(updateTemplateSchema), (req, res) =>
  streamerSettingsController.updateTemplate(req, res)
);

// DELETE /api/streamer/templates/:id - 刪除模板
router.delete("/templates/:id", requireAuth(), validateRequest(deleteTemplateSchema), (req, res) =>
  streamerSettingsController.deleteTemplate(req, res)
);

export default router;
