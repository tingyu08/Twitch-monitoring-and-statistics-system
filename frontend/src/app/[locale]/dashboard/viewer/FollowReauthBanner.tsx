"use client";

import { useTranslations } from "next-intl";

import { AuthorizationBanner } from "@/components/AuthorizationBanner";
import { missingViewerScopes } from "@/lib/auth/twitch-scopes";

/**
 * 觀眾的 Twitch 授權失效提示：後端每小時的追蹤同步只處理授權有效的
 * 帳號，失效後清單會停在最後一次同步的內容，不說明的話看起來像正常
 * 資料。重新授權只要求觀眾權限；需要收益等權限的實況主再由實況主頁
 * 的橫幅升級。
 */
export function FollowReauthBanner({
  grantedScopes,
}: {
  grantedScopes: readonly string[] | null | undefined;
}) {
  const t = useTranslations();
  if (!missingViewerScopes(grantedScopes)) return null;
  return (
    <AuthorizationBanner
      title={t("streamer.reauthorizeTitle")}
      description={t("viewer.followReauthDescription")}
      buttonLabel={t("streamer.reauthorizeButton")}
      loginMode="viewerReauth"
    />
  );
}
