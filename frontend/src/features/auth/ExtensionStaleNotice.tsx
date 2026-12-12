"use client";

import { useEffect } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";

export const EXTENSION_STALE_TOAST_ID = "bmad-extension-stale";

/**
 * 第 6 輪審查 DH：extension 更新後，這個分頁裡舊的 content script 會失效，
 * token 同步 / 登出轉送不到 background。content script 偵測到時會送
 * BMAD_EXTENSION_STALE，這裡提示使用者重新整理頁面（固定 toast id 去重）。
 * 放在 [locale] layout（NextIntlClientProvider 內）才能用 t()；AuthProvider 在其外。
 */
export function ExtensionStaleNotice() {
  const t = useTranslations("common.notifications");

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      // 只收同頁 content script 的同源訊息（與 useExtensionSync 一致）
      if (event.source !== window) return;
      if (event.origin !== window.location.origin) return;
      if (event.data?.type !== "BMAD_EXTENSION_STALE") return;

      toast.warning(t("extensionStale"), {
        id: EXTENSION_STALE_TOAST_ID,
        duration: Infinity,
        action: {
          label: t("extensionStaleRefresh"),
          onClick: () => window.location.reload(),
        },
      });
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [t]);

  return null;
}
