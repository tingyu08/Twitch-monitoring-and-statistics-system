import { Request, Response, NextFunction } from "express";
import { ZodError, ZodTypeAny } from "zod";

import { logger } from "../utils/logger";
import { sendError } from "../utils/error-response";

export interface ValidationTarget {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
}

/**
 * 通用的 Zod 驗證中間件
 * 用於驗證請求的 body, query, params
 */
export const validateRequest =
  (schema: ValidationTarget) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      // 驗證 body
      if (schema.body) {
        // 第 6 輪審查 VF／ZC：全域只有 express.json（預設 type 只認
        // application/json）解析 body，非 JSON 的 body（如 curl -d 預設
        // urlencoded、application/vnd.api+json 等 +json 型別）不會被
        // 解析、req.body 為 undefined，strict 空物件 schema 會誤放行
        // ——opt-all 帶 enabled=false、清全部訊息帶 channelId 這類誤用
        // 就繞過檢查（ZC 實測 +json 確實不解析）。判準直接看解析結果：
        // 有 body 內容卻沒被解析就 415，不另寫一份 Content-Type 比對
        // 與 parser 的 type-is 規則對齊（怪異 subtype、壞參數都會漂移）。
        // 無 body、Content-Length 0、chunked 空 body（parser 給 {}）
        // 不受影響；合法 client 只送 application/json，OpenAPI 的
        // requestBody 也只宣告 application/json。
        const headers = req.headers ?? {};
        const contentLength = Number(headers["content-length"] ?? 0);
        const hasBody =
          (Number.isFinite(contentLength) && contentLength > 0) ||
          headers["transfer-encoding"] !== undefined;
        if (hasBody && req.body === undefined) {
          return sendError(res, 415, "UNSUPPORTED_MEDIA_TYPE", "Unsupported Media Type");
        }
        req.body = await schema.body.parseAsync(req.body ?? {});
      }

      // 驗證 query
      if (schema.query) {
        // 第 6 輪審查 BQ：Express 5 的 req.query 是 prototype 上只有 getter 的
        // 屬性，直接賦值在 strict mode 會丟 TypeError（必定 500）。改在 req
        // 實例上 defineProperty 覆寫，呼叫端照舊讀 req.query 拿到解析後的值
        //（選這個而不是 res.locals，是為了與既有讀 req.query 的 handler 相容）。
        const parsedQuery: unknown = await schema.query.parseAsync(req.query);
        Object.defineProperty(req, "query", {
          value: parsedQuery,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }

      // 驗證 params
      if (schema.params) {
        req.params = (await schema.params.parseAsync(req.params)) as typeof req.params;
      }

      next();
    } catch (error) {
      if (error instanceof ZodError) {
        // VU（ERR-3）：統一 { error, code, details }，一處涵蓋所有驗證端點
        return sendError(
          res,
          400,
          "VALIDATION_ERROR",
          "Validation Error",
          error.issues.map((err) => ({
            path: err.path.join("."),
            message: err.message,
          }))
        );
      }

      // 其他錯誤（第 6 輪審查 BQ：以前靜默回 500，現在記錄原始錯誤；
      // 回應維持固定訊息，不洩漏細節）
      logger.error("Validation", "請求驗證時發生非預期錯誤", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
    }
  };
