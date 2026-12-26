import type { PartialWithUndefined } from "../../../utils/omit-undefined";
import type { Response } from "express";
import type { AuthRequest } from "../../auth/auth.middleware";

jest.mock("../streamer-settings.service", () => ({
  streamerSettingsService: {
    getChannelInfo: jest.fn(),
    updateChannelInfo: jest.fn(),
    searchGames: jest.fn(),
    getTemplates: jest.fn(),
    createTemplate: jest.fn(),
    updateTemplate: jest.fn(),
    deleteTemplate: jest.fn(),
  },
}));

jest.mock("../../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { logger } from "../../../utils/logger";
import {
  BadRequestError,
  NotFoundError,
  TwitchReauthRequiredError,
  TwitchUpstreamError,
} from "../../../utils/errors";
import { streamerSettingsController } from "../streamer-settings.controller";
import { streamerSettingsService } from "../streamer-settings.service";

function makeReq(overrides: PartialWithUndefined<AuthRequest> = {}): AuthRequest {
  return {
    user: { streamerId: "streamer-1", viewerId: "viewer-1", role: "streamer" },
    body: {},
    params: {},
    query: {},
    cookies: {},
    ...overrides,
  } as unknown as AuthRequest;
}

function makeRes(): Response {
  const res = {
    status: jest.fn(),
    json: jest.fn(),
    setHeader: jest.fn(),
  } as unknown as Response;

  (res.status as jest.Mock).mockReturnValue(res);
  return res;
}

describe("StreamerSettingsController", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("getSettings", () => {
    it("returns 403 when streamer id is missing", async () => {
      const req = makeReq({ user: undefined });
      const res = makeRes();

      await streamerSettingsController.getSettings(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "Not a streamer or not authenticated",
        code: "FORBIDDEN",
      });
      expect(streamerSettingsService.getChannelInfo).not.toHaveBeenCalled();
    });

    it("returns 404 when settings are not found", async () => {
      (streamerSettingsService.getChannelInfo as jest.Mock).mockResolvedValue(null);
      const req = makeReq();
      const res = makeRes();

      await streamerSettingsController.getSettings(req, res);

      expect(streamerSettingsService.getChannelInfo).toHaveBeenCalledWith("streamer-1");
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: "Settings not found",
        code: "SETTINGS_NOT_FOUND",
      });
    });

    it("returns settings on success", async () => {
      const settings = { title: "Live", gameId: "123", gameName: "Game", tags: ["rpg"] };
      (streamerSettingsService.getChannelInfo as jest.Mock).mockResolvedValue(settings);
      const req = makeReq();
      const res = makeRes();

      await streamerSettingsController.getSettings(req, res);

      expect(res.json).toHaveBeenCalledWith(settings);
    });

    // Twitch 授權失效回 403 + TWITCH_REAUTH_REQUIRED。
    it("returns 403 TWITCH_REAUTH_REQUIRED when Twitch token is invalid", async () => {
      (streamerSettingsService.getChannelInfo as jest.Mock).mockRejectedValue(
        new TwitchReauthRequiredError()
      );
      const req = makeReq();
      const res = makeRes();

      await streamerSettingsController.getSettings(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "Twitch authorization expired. Please re-authenticate.",
        code: "TWITCH_REAUTH_REQUIRED",
      });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("returns 500 and logs when getSettings throws", async () => {
      const error = new Error("db down");
      (streamerSettingsService.getChannelInfo as jest.Mock).mockRejectedValue(error);
      const req = makeReq();
      const res = makeRes();

      await streamerSettingsController.getSettings(req, res);

      expect(logger.error).toHaveBeenCalledWith("StreamerSettings", "Get settings error:", error);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Internal server error",
        code: "INTERNAL_ERROR",
      });
    });
  });

  describe("updateSettings", () => {
    it("returns 403 when streamer id is missing", async () => {
      const req = makeReq({ user: undefined });
      const res = makeRes();

      await streamerSettingsController.updateSettings(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "Not a streamer or not authenticated",
        code: "FORBIDDEN",
      });
    });

    it("returns success payload when update succeeds", async () => {
      (streamerSettingsService.updateChannelInfo as jest.Mock).mockResolvedValue(true);
      const req = makeReq({ body: { title: "Updated title" } });
      const res = makeRes();

      await streamerSettingsController.updateSettings(req, res);

      expect(streamerSettingsService.updateChannelInfo).toHaveBeenCalledWith("streamer-1", {
        title: "Updated title",
      });
      expect(res.json).toHaveBeenCalledWith({ success: true });
    });

    // 原本「回 false 就 400」的分支不可達已移除；Twitch
    // 拒絕內容時 service 丟 BadRequestError，controller 回 400。
    it("returns 400 with code when Twitch rejects the update", async () => {
      (streamerSettingsService.updateChannelInfo as jest.Mock).mockRejectedValue(
        new BadRequestError("Twitch API error: 400", "TWITCH_CHANNEL_UPDATE_REJECTED")
      );
      const req = makeReq({ body: { tags: ["valid"] } });
      const res = makeRes();

      await streamerSettingsController.updateSettings(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Twitch rejected the settings update. Please check title, category and tags.",
        code: "TWITCH_CHANNEL_UPDATE_REJECTED",
      });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("returns 403 TWITCH_REAUTH_REQUIRED when Twitch token is invalid", async () => {
      (streamerSettingsService.updateChannelInfo as jest.Mock).mockRejectedValue(
        new TwitchReauthRequiredError()
      );
      const req = makeReq({ body: { tags: ["valid"] } });
      const res = makeRes();

      await streamerSettingsController.updateSettings(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "Twitch authorization expired. Please re-authenticate.",
        code: "TWITCH_REAUTH_REQUIRED",
      });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("returns 500 and logs when update throws", async () => {
      const error = new Error("failed update");
      (streamerSettingsService.updateChannelInfo as jest.Mock).mockRejectedValue(error);
      const req = makeReq({ body: { title: "Updated title" } });
      const res = makeRes();

      await streamerSettingsController.updateSettings(req, res);

      expect(logger.error).toHaveBeenCalledWith(
        "StreamerSettings",
        "Update settings error:",
        error
      );
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Internal server error",
        code: "INTERNAL_ERROR",
      });
    });
  });

  describe("searchGames", () => {
    it("returns games from service", async () => {
      const games = [{ id: "1", name: "Elden Ring", boxArtUrl: "img" }];
      (streamerSettingsService.searchGames as jest.Mock).mockResolvedValue(games);
      const req = makeReq({ query: { q: "elden" } });
      const res = makeRes();

      await streamerSettingsController.searchGames(req, res);

      expect(streamerSettingsService.searchGames).toHaveBeenCalledWith("elden");
      expect(res.json).toHaveBeenCalledWith(games);
    });

    it("returns 502 and logs when search throws (LP)", async () => {
      const error = new Error("search error");
      (streamerSettingsService.searchGames as jest.Mock).mockRejectedValue(error);
      const req = makeReq({ query: { q: "elden" } });
      const res = makeRes();

      await streamerSettingsController.searchGames(req, res);

      expect(logger.error).toHaveBeenCalledWith("StreamerSettings", "Search games error:", error);
      expect(res.status).toHaveBeenCalledWith(502);
      expect(res.json).toHaveBeenCalledWith({
        error: "Game search unavailable",
        code: "GAME_SEARCH_UNAVAILABLE",
      });
    });

    it("uses empty string when q is missing", async () => {
      (streamerSettingsService.searchGames as jest.Mock).mockResolvedValue([]);
      const req = makeReq({ query: {} });
      const res = makeRes();

      await streamerSettingsController.searchGames(req, res);

      expect(streamerSettingsService.searchGames).toHaveBeenCalledWith("");
      expect(res.json).toHaveBeenCalledWith([]);
    });
  });

  describe("listTemplates", () => {
    it("returns 403 when streamer id is missing", async () => {
      const req = makeReq({ user: undefined });
      const res = makeRes();

      await streamerSettingsController.listTemplates(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "Not a streamer or not authenticated",
        code: "FORBIDDEN",
      });
    });

    it("returns templates on success", async () => {
      const templates = [{ id: "tpl-1" }, { id: "tpl-2" }];
      (streamerSettingsService.getTemplates as jest.Mock).mockResolvedValue(templates);
      const req = makeReq();
      const res = makeRes();

      await streamerSettingsController.listTemplates(req, res);

      expect(streamerSettingsService.getTemplates).toHaveBeenCalledWith("streamer-1");
      expect(res.json).toHaveBeenCalledWith(templates);
    });

    it("returns 500 and logs when list throws", async () => {
      const error = new Error("list error");
      (streamerSettingsService.getTemplates as jest.Mock).mockRejectedValue(error);
      const req = makeReq();
      const res = makeRes();

      await streamerSettingsController.listTemplates(req, res);

      expect(logger.error).toHaveBeenCalledWith("StreamerSettings", "List templates error:", error);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Internal server error",
        code: "INTERNAL_ERROR",
      });
    });
  });

  describe("createTemplate", () => {
    it("returns 403 when streamer id is missing", async () => {
      const req = makeReq({ user: undefined });
      const res = makeRes();

      await streamerSettingsController.createTemplate(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "Not a streamer or not authenticated",
        code: "FORBIDDEN",
      });
    });

    it("returns 201 with created template", async () => {
      const template = { id: "tpl-1", templateName: "Template A" };
      (streamerSettingsService.createTemplate as jest.Mock).mockResolvedValue(template);
      const req = makeReq({ body: { templateName: "Template A", title: "Live title" } });
      const res = makeRes();

      await streamerSettingsController.createTemplate(req, res);

      expect(streamerSettingsService.createTemplate).toHaveBeenCalledWith("streamer-1", {
        templateName: "Template A",
        title: "Live title",
      });
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(template);
    });

    it("returns 500 and logs when create throws", async () => {
      const error = new Error("create error");
      (streamerSettingsService.createTemplate as jest.Mock).mockRejectedValue(error);
      const req = makeReq({ body: { templateName: "Template A", title: "Live title" } });
      const res = makeRes();

      await streamerSettingsController.createTemplate(req, res);

      expect(logger.error).toHaveBeenCalledWith(
        "StreamerSettings",
        "Create template error:",
        error
      );
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Failed to create template",
        code: "INTERNAL_ERROR",
      });
    });

    // 模板達上限回 400 + 穩定 code。
    it("returns 400 with TEMPLATE_LIMIT_REACHED when limit is reached", async () => {
      (streamerSettingsService.createTemplate as jest.Mock).mockRejectedValue(
        new BadRequestError("Template limit reached (max 50)", "TEMPLATE_LIMIT_REACHED")
      );
      const req = makeReq({ body: { templateName: "Template A", title: "Live title" } });
      const res = makeRes();

      await streamerSettingsController.createTemplate(req, res);

      expect(logger.error).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Template limit reached (max 50)",
        code: "TEMPLATE_LIMIT_REACHED",
      });
    });
  });

  describe("updateTemplate", () => {
    it("returns 400 when template id is missing", async () => {
      const req = makeReq({ body: { name: "tpl" }, params: {} });
      const res = makeRes();

      await streamerSettingsController.updateTemplate(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Template ID is required",
        code: "BAD_REQUEST",
      });
    });
  });

  describe("deleteTemplate", () => {
    it("returns 400 when template id is missing", async () => {
      const req = makeReq({ params: {} });
      const res = makeRes();

      await streamerSettingsController.deleteTemplate(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: "Template ID is required",
        code: "BAD_REQUEST",
      });
    });
  });

  describe("updateTemplate", () => {
    it("returns 403 when streamer id is missing", async () => {
      const req = makeReq({ user: undefined, params: { id: "tpl-1" } });
      const res = makeRes();

      await streamerSettingsController.updateTemplate(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "Not a streamer or not authenticated",
        code: "FORBIDDEN",
      });
    });

    it("returns updated template on success", async () => {
      const updatedTemplate = { id: "tpl-1", templateName: "Updated" };
      (streamerSettingsService.updateTemplate as jest.Mock).mockResolvedValue(updatedTemplate);
      const req = makeReq({ params: { id: "tpl-1" }, body: { templateName: "Updated" } });
      const res = makeRes();

      await streamerSettingsController.updateTemplate(req, res);

      expect(streamerSettingsService.updateTemplate).toHaveBeenCalledWith("streamer-1", "tpl-1", {
        templateName: "Updated",
      });
      expect(res.json).toHaveBeenCalledWith(updatedTemplate);
    });

    it("returns 404 when template is not found", async () => {
      (streamerSettingsService.updateTemplate as jest.Mock).mockRejectedValue(
        new NotFoundError("Template not found or permission denied", "TEMPLATE_NOT_FOUND")
      );
      const req = makeReq({ params: { id: "tpl-404" }, body: { templateName: "Missing" } });
      const res = makeRes();

      await streamerSettingsController.updateTemplate(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: "Template not found or permission denied",
        code: "TEMPLATE_NOT_FOUND",
      });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("returns 500 and logs when unexpected error is thrown", async () => {
      const error = new Error("unexpected");
      (streamerSettingsService.updateTemplate as jest.Mock).mockRejectedValue(error);
      const req = makeReq({ params: { id: "tpl-1" }, body: { templateName: "Updated" } });
      const res = makeRes();

      await streamerSettingsController.updateTemplate(req, res);

      expect(logger.error).toHaveBeenCalledWith(
        "StreamerSettings",
        "Update template error:",
        error
      );
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Failed to update template",
        code: "INTERNAL_ERROR",
      });
    });
  });

  describe("deleteTemplate", () => {
    it("returns 403 when streamer id is missing", async () => {
      const req = makeReq({ user: undefined, params: { id: "tpl-1" } });
      const res = makeRes();

      await streamerSettingsController.deleteTemplate(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        error: "Not a streamer or not authenticated",
        code: "FORBIDDEN",
      });
    });

    it("returns success payload on delete success", async () => {
      (streamerSettingsService.deleteTemplate as jest.Mock).mockResolvedValue(true);
      const req = makeReq({ params: { id: "tpl-1" } });
      const res = makeRes();

      await streamerSettingsController.deleteTemplate(req, res);

      expect(streamerSettingsService.deleteTemplate).toHaveBeenCalledWith("streamer-1", "tpl-1");
      expect(res.json).toHaveBeenCalledWith({ success: true });
    });

    it("returns 404 when template is not found", async () => {
      (streamerSettingsService.deleteTemplate as jest.Mock).mockRejectedValue(
        new NotFoundError("Template not found or permission denied", "TEMPLATE_NOT_FOUND")
      );
      const req = makeReq({ params: { id: "tpl-404" } });
      const res = makeRes();

      await streamerSettingsController.deleteTemplate(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({
        error: "Template not found or permission denied",
        code: "TEMPLATE_NOT_FOUND",
      });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it("returns 500 and logs when unexpected error is thrown", async () => {
      const error = new Error("unexpected");
      (streamerSettingsService.deleteTemplate as jest.Mock).mockRejectedValue(error);
      const req = makeReq({ params: { id: "tpl-1" } });
      const res = makeRes();

      await streamerSettingsController.deleteTemplate(req, res);

      expect(logger.error).toHaveBeenCalledWith(
        "StreamerSettings",
        "Delete template error:",
        error
      );
      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: "Failed to delete template",
        code: "INTERNAL_ERROR",
      });
    });
  });

  // Twitch 上游失敗映射 502/429，不再 500
  describe("Twitch upstream mapping (AET #71)", () => {
    it("getSettings 上游 5xx 回 502 TWITCH_UPSTREAM_UNAVAILABLE", async () => {
      (streamerSettingsService.getChannelInfo as jest.Mock).mockRejectedValue(
        new TwitchUpstreamError("Twitch API error: 503", { upstreamStatus: 503 })
      );
      const res = makeRes();
      await streamerSettingsController.getSettings(makeReq(), res);
      expect(res.status).toHaveBeenCalledWith(502);
      expect(res.json).toHaveBeenCalledWith({
        error: "Twitch upstream unavailable. Please retry later.",
        code: "TWITCH_UPSTREAM_UNAVAILABLE",
      });
    });

    it("updateSettings 上游 429 回 429 TWITCH_RATE_LIMITED 帶 Retry-After", async () => {
      (streamerSettingsService.updateChannelInfo as jest.Mock).mockRejectedValue(
        new TwitchUpstreamError("Twitch API error: 429", {
          upstreamStatus: 429,
          retryAfterMs: 12_500,
        })
      );
      const res = makeRes();
      // controller 以 schema parse body，須傳合法 payload 才進 service
      await streamerSettingsController.updateSettings(makeReq({ body: { title: "t" } }), res);
      expect(res.setHeader).toHaveBeenCalledWith("Retry-After", "13");
      expect(res.status).toHaveBeenCalledWith(429);
      expect(res.json).toHaveBeenCalledWith({
        error: "Twitch rate limit exceeded. Please retry later.",
        code: "TWITCH_RATE_LIMITED",
      });
    });

    it("內部錯誤（DB 等）維持 500", async () => {
      (streamerSettingsService.getChannelInfo as jest.Mock).mockRejectedValue(new Error("db down"));
      const res = makeRes();
      await streamerSettingsController.getSettings(makeReq(), res);
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });
});
