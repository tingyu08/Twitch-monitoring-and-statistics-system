/**
 * AEJ（rescore-2 #64）：request id 的 AsyncLocalStorage context。
 *
 * request-id middleware 在請求入口建立 context，logger 與效能指標
 * 從這裡讀 id 做 log 關聯，不必把 id 一路透傳每個函式簽名。
 * 本模組刻意不 import logger，避免循環依賴。
 *
 * 注意 timer 洩漏：在請求 context 內排的 setTimeout/setInterval
 * callback 會繼承該請求的 id；共用 flush timer 的入口必須用
 * runWithoutRequestContext 明確清掉（heartbeat buffer、summary
 * refresh、watch-time recalc 已處理）。
 */
import { AsyncLocalStorage } from "node:async_hooks";

interface RequestContext {
  requestId: string;
}

const requestContext = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(requestId: string, fn: () => T): T {
  return requestContext.run({ requestId }, fn);
}

/** 背景工作入口用：清掉繼承來的 request id，避免 log 掛錯請求。 */
export function runWithoutRequestContext<T>(fn: () => T): T {
  return requestContext.exit(fn);
}

export function getRequestId(): string | undefined {
  return requestContext.getStore()?.requestId;
}
