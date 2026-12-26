/**
 * AEJ（rescore-2 #64）：request id middleware。
 *
 * - 上游帶 x-request-id 且通過格式驗證就透傳，否則產生 UUID。
 *   驗證擋 log injection（換行/控制字元）與過長 id 撐大 log
 *   與效能指標環形緩衝（上限 64 字元）。
 * - 回應一律帶 X-Request-Id 標頭（錯誤回應 body 形狀不動，
 *   靠標頭 + log 關聯）。
 * - 以 AsyncLocalStorage context 包住後續 middleware/route，
 *   logger 與效能指標從 context 讀 id。
 * 必須掛在所有 middleware 之前，429/404/500 才都帶 id。
 */
import { randomUUID } from "node:crypto";

import type { NextFunction, Request, Response } from "express";

import { runWithRequestContext } from "../utils/request-context";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId?: string;
    }
  }
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function resolveRequestId(headerValue: unknown): string {
  if (typeof headerValue === "string" && REQUEST_ID_PATTERN.test(headerValue)) {
    return headerValue;
  }
  return randomUUID();
}

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const requestId = resolveRequestId(req.headers["x-request-id"]);
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  runWithRequestContext(requestId, () => next());
}
