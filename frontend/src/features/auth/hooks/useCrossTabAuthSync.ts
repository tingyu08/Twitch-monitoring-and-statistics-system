"use client";

import { useEffect, useRef, type RefObject } from "react";
import { getMe, type UserInfo } from "@/lib/api/auth";
import { HttpClientError } from "@/lib/api/httpClient";
import { reloadPage } from "@/lib/reload-page";

// 第 6 輪審查 UN：跨分頁登出/換帳號同步。cookie 全分頁共用，但 user 與
// React Query 快取是各分頁記憶體狀態：A 在分頁 2 登出（或 B 直接登入換
// 帳號）後，分頁 1 仍顯示 A 的資料，設定頁操作還會以 B 的 cookie 送出。
// logout() 本來就會寫 logout_pending，storage 事件只在其他分頁觸發；
// 沒按登出直接換帳號沒有 storage 訊號，靠回前景時重打 getMe 比對身分。
// 身分不一致/已登出就清 user 並整頁跳首頁，記憶體快取隨重載一併清除。
// 第 6 輪審查 AAM：自 AuthContext 逐字搬出（函式行數上限），setter 以
// 參數傳入（身分穩定，effect 依賴列入不改變註冊次數）。
export function useCrossTabAuthSync(
  user: UserInfo | null,
  setUser: (user: UserInfo | null) => void,
  setError: (error: string | null) => void,
  authUnknownRef: RefObject<boolean>
) {
  const userRef = useRef<UserInfo | null>(null);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    const leaveAsLoggedOut = () => {
      setUser(null);
      setError(null);
      window.location.replace("/");
    };

    const onStorage = (event: StorageEvent) => {
      // ACL：authUnknown 期間 user 為 null 但畫面可能續顯前一位使用者
      // 的內容（ACI），別分頁登出（換帳號的正常路徑第一步）也要離開，
      // 否則最長約 120 秒仍顯示舊內容。一般未登入（401）不動作。
      if (
        event.key === "logout_pending" &&
        event.newValue === "true" &&
        (userRef.current || authUnknownRef.current)
      ) {
        leaveAsLoggedOut();
      }
    };

    let lastCheckAt = 0;
    let checkInFlight = false;
    const revalidateOnReturn = () => {
      const current = userRef.current;
      if (!current || document.hidden || checkInFlight) return;
      // focus 與 visibilitychange 回前景時會接連觸發，短窗去重即可；
      // 窗口拉長會漏掉快速切分頁換帳號後立刻操作的情況
      if (Date.now() - lastCheckAt < 3000) return;
      lastCheckAt = Date.now();
      checkInFlight = true;
      void (async () => {
        try {
          const fresh = await getMe();
          if (userRef.current && fresh.twitchUserId !== current.twitchUserId) {
            leaveAsLoggedOut();
          }
        } catch (err) {
          const loggedOut =
            (err instanceof HttpClientError && (err.status === 401 || err.status === 403)) ||
            (err as { code?: unknown } | null)?.code === "LOGGING_OUT";
          // 暫時性失敗（5xx/429/網路）不踢人，與 fetchUser 的 HF/HI 原則一致
          if (loggedOut && userRef.current) leaveAsLoggedOut();
        } finally {
          checkInFlight = false;
        }
      })();
    };

    // ADH：bfcache 還原（pageshow persisted）整頁重載。凍結期間的身分
    // 變化（別分頁登出/換帳號、storage 事件未達）與本文件登出進行中
    // 離開再返回（loggingOut gate 續擋、logout() 續跑 replace 競態）
    // 都無法靠局部復位收斂：loggingOut 時 user=null 且 authUnknown 已
    // 清，條件式判斷會漏；authUnknown 時 revalidateOnReturn 直接返回。
    // 無條件 reload 由新文件 getMe 重新判定（logout_pending 補撤銷），
    // 快取/socket 隨重載清除；非 persisted（初載）不動、無迴圈。
    // 正式環境動態頁多半進不了 bfcache，進得了時正確性優先於即時還原。
    const onPageshow = (event: PageTransitionEvent) => {
      if (event.persisted) reloadPage();
    };

    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", onPageshow);
    window.addEventListener("focus", revalidateOnReturn);
    document.addEventListener("visibilitychange", revalidateOnReturn);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", onPageshow);
      window.removeEventListener("focus", revalidateOnReturn);
      document.removeEventListener("visibilitychange", revalidateOnReturn);
    };
  }, [setUser, setError, authUnknownRef]);
}
