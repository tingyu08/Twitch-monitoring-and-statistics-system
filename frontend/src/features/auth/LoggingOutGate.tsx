"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { useAuthSession } from "./AuthContext";

/**
 * 第 6 輪審查 ADD：登出等待 apiLogout（最長約 6 秒 timeout race）期間，
 * 各頁原呈現不一致：viewer/settings/consent 空白並先 push("/") 露出
 * 首頁登入鈕（點登入補撤銷與原 logout 的 replace("/") 競態）、streamer
 * 顯示載入失敗紅字、authUnknown 殘留時顯示重試中文案。收斂到 layout
 * 一處：loggingOut 期間整頁改顯示登出中文案並卸載 children，各頁
 * 導頁 effect/gate 錯誤/登入鈕都不會出現；不碰各頁與守衛檔案。
 * 放在 [locale] layout（NextIntlClientProvider 內）才能用 t()；
 * AuthProvider 在其外。跳轉被中止時 AuthContext 約 10 秒後復位
 * loggingOut，children 重新掛載（首頁登入鈕補撤銷路徑恢復）。
 * 登出鈕隨 children 卸載焦點掉 body，role="status" 播報登出中，
 * 整頁跳轉在即不另做焦點還原（aria-disabled 先例適用鈕仍掛載的
 * busy 情境，此處不適用）。
 */
export function LoggingOutGate({ children }: { children: ReactNode }) {
  const { loggingOut } = useAuthSession();
  const t = useTranslations("common");

  if (!loggingOut) {
    return <>{children}</>;
  }

  return (
    <main className="min-h-screen flex items-center justify-center">
      <p role="status" className="animate-pulse theme-text-secondary">
        {t("loggingOut")}
      </p>
    </main>
  );
}
