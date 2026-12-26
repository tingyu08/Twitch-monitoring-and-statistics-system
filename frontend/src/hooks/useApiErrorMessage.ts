"use client";

import { useCallback } from "react";
import { useTranslations } from "next-intl";

/**
 * 第 6 輪審查 VV（ERR-4）：把 API 錯誤對應成在地化訊息。
 *
 * 以前畫面直接顯示 error.message，中文使用者會看到後端英文技術字串
 * （只有 429 在 httpClient 就近本地化）。改依 HttpClientError.code
 * 優先、status 分類次之，對應 messages 的 error.api 翻譯；未知 code
 * 一律 generic/status 分類，不顯示後端 message 或 details（表單類
 * 操作已有專屬翻譯，不會損失驗證細節）。
 *
 * 用欄位判斷而非 instanceof：有測試 automock 了 httpClient 模組，
 * 且 React Query 快取的錯誤物件形狀只需 code/status 即可對應。
 * 靜態對照表而非 t.has：全域 next-intl mock 沒有 has 方法。
 */
const CODE_MESSAGE_KEYS: Record<string, string> = {
  RATE_LIMITED: "rateLimited",
  REQUEST_TIMEOUT: "timeout",
  QUERY_TIMEOUT: "timeout",
  SESSION_REFRESH_UNAVAILABLE: "sessionRefreshUnavailable",
  TWITCH_REAUTH_REQUIRED: "twitchReauthRequired",
  // AET（#71）：Twitch 上游失敗/限流專屬文案，不落 generic/serverError
  TWITCH_UPSTREAM_UNAVAILABLE: "twitchUpstreamUnavailable",
  TWITCH_RATE_LIMITED: "twitchRateLimited",
};

function statusMessageKey(status: number): string {
  if (status === 400) return "badRequest";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rateLimited";
  if (status >= 500) return "serverError";
  return "generic";
}

export function useApiErrorMessage(): (error: unknown) => string {
  const t = useTranslations("error.api");

  return useCallback(
    (error: unknown): string => {
      const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
      if (typeof code === "string" && CODE_MESSAGE_KEYS[code]) {
        return t(CODE_MESSAGE_KEYS[code]);
      }
      if (typeof status === "number") {
        return t(statusMessageKey(status));
      }
      // fetch 斷網丟 TypeError（無 status/code）
      if (error instanceof TypeError) {
        return t("network");
      }
      return t("generic");
    },
    [t]
  );
}
