/**
 * Extension Sync Hook
 * 負責偵測擴充功能並同步用戶資訊
 *
 * Security: Now fetches dedicated JWT token instead of passing raw viewerId
 */

import { omitUndefined } from "@/lib/omit-undefined";
import { useEffect, useLayoutEffect, useState, useCallback, useRef, type RefObject } from "react";
import { captureAuthEpoch, isAuthEpochCurrent } from "@/lib/api/auth";
import { httpClient } from "@/lib/api/httpClient";
import { isRecord, optionalNumber } from "@/lib/api/response-guards";

interface ExtensionStatus {
  isInstalled: boolean;
  isConnected: boolean;
}

interface ExtensionTokenResponse {
  token: string;
  expiresIn: number;
}

// 抓專用 JWT 並送進 extension。ok: true 也包含登出/換人/卸載而跳過，
// 意思是「不需重試」；只有抓取失敗或回應無 token 才回 ok: false。
// 必須傳 ref 物件而非 .current，await 後的換人/卸載守衛才看得到最新值。
async function fetchAndPostExtensionToken({
  userIdRef,
  mountedRef,
}: {
  userIdRef: RefObject<string | null>;
  mountedRef: RefObject<boolean>;
}): Promise<{ ok: boolean; retryAfterMs?: number }> {
  const userIdAtFetchStart = userIdRef.current;
  const authEpochAtFetchStart = captureAuthEpoch();

  // logout 已同步標記登出時，即使 React 尚未 commit、
  // userIdRef 仍是舊值，也不能再開始抓 token。
  if (authEpochAtFetchStart === null) {
    console.log("[Bmad] Logged out before token fetch, skipping extension sync");
    return { ok: true }; // 登出不重試
  }

  try {
    // Fetch dedicated extension JWT from backend
    const response = await httpClient<ExtensionTokenResponse>("/api/extension/auth-token", {
      method: "POST",
      // token 必須是非空字串才送進 extension，
      // 以前只看 truthy，形狀錯誤的非字串也會被 postMessage 過去。
      validate: (data): data is ExtensionTokenResponse =>
        isRecord(data) &&
        typeof data.token === "string" &&
        data.token.length > 0 &&
        optionalNumber(data, "expiresIn"),
    });

    // fetch 期間登出或換人了，不再把舊 token
    // 送進 extension。epoch 不依賴 React commit，userIdRef 則保留給換帳號。
    if (
      !mountedRef.current ||
      !isAuthEpochCurrent(authEpochAtFetchStart) ||
      userIdRef.current !== userIdAtFetchStart
    ) {
      console.log("[Bmad] User changed during token fetch, skipping extension sync");
      return { ok: true };
    }

    if (response.token) {
      // Security: Use specific origin instead of "*"
      window.postMessage(
        {
          type: "BMAD_SYNC_TOKEN",
          token: response.token, // Now sending JWT instead of raw viewerId
        },
        window.location.origin
      );
      console.log("[Bmad] Sent extension JWT to Extension");
      return { ok: true };
    }
    return { ok: false };
  } catch (error) {
    console.error("[Bmad] Failed to fetch extension token:", error);
    return omitUndefined<{ ok: boolean; retryAfterMs?: number }>({
      ok: false,
      retryAfterMs:
        typeof (error as { retryAfterMs?: unknown })?.retryAfterMs === "number"
          ? (error as { retryAfterMs: number }).retryAfterMs
          : undefined,
    });
  }
}

/**
 * 偵測並同步 Extension
 * @param userId 用戶 ID (viewerId) - used to trigger token fetch
 */
export function useExtensionSync(userId: string | null) {
  const [status, setStatus] = useState<ExtensionStatus>({
    isInstalled: false,
    isConnected: false,
  });

  // syncToExtension 的 fetch 是非同步的，fetch 期間使用者可能
  // 已經登出（userId 變 null 或換人）或元件已卸載；回來後若 userId 變了，
  // 就不再把舊 token 送進 extension（否則 BMAD_LOGOUT 之後又存回舊 token）。
  // ref 用 layout effect 同步：commit 階段同步執行，pending fetch 的
  // continuation 插不進來，保護力等同 render 期間寫入（且不違反
  // react-hooks/refs 規則）。
  const userIdRef = useRef<string | null>(userId);
  useLayoutEffect(() => {
    userIdRef.current = userId;
  }, [userId]);
  // READY 重複觸發的防護。頁面載入時 content script 會送
  // 兩次 READY（document_end + 回應 PING），auth-token 端點限額嚴
  // （每位 viewer 15 分鐘 30 次，沒有可辨識的登入 cookie 才以 IP 計），
  // 同步必須 in-flight 去重 + 最小間隔。
  const syncInFlightRef = useRef(false);
  const lastSyncAtRef = useRef(0);
  const lastSyncUserIdRef = useRef<string | null>(null);
  const isInstalledRef = useRef(false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptRef = useRef(0);

  const mountedRef = useRef(true);
  useEffect(() => {
    // StrictMode 的 mount→cleanup→mount 會跑 cleanup 把它設 false，
    // effect 主體要設回 true，否則 dev 環境永遠同步不了。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, []);

  // 換帳號/登出時重置重試計數並清 timer
  useEffect(() => {
    retryAttemptRef.current = 0;
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, [userId]);

  // eslint-config-next 16.5 react-hooks/immutability 禁止在
  // useCallback 內遞迴引用尚未宣告完成的自己，改走 ref（layout effect 同步）。
  const syncToExtensionRef = useRef<(() => Promise<void>) | null>(null);

  // Security: Fetch dedicated JWT token and sync to extension
  const syncToExtension = useCallback(async () => {
    if (syncInFlightRef.current) return;
    // 換帳號不受最小間隔限制，否則新帳號 token 會被擋下
    const sameUser = lastSyncUserIdRef.current === userIdRef.current;
    if (sameUser && Date.now() - lastSyncAtRef.current < 10_000) {
      // 被最小間隔擋下時排延遲同步（重裝 extension 後 READY 在
      // 10 秒內被丟掉會一直未登入），間隔結束後補做一次
      if (!retryTimerRef.current) {
        const wait = 10_000 - (Date.now() - lastSyncAtRef.current);
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          if (mountedRef.current && userIdRef.current) void syncToExtensionRef.current?.();
        }, wait);
      }
      return;
    }
    syncInFlightRef.current = true;
    lastSyncAtRef.current = Date.now();
    lastSyncUserIdRef.current = userIdRef.current;
    try {
      const { ok, retryAfterMs } = await fetchAndPostExtensionToken({ userIdRef, mountedRef });
      // fetch 期間換帳號時，新帳號的 effect 同步已被 in-flight 擋下，
      // 舊 fetch 又因守衛不送舊 token 回 ok:true。lastSyncUserIdRef 只在
      // 同步開始時寫入，in-flight 期間就是這次 fetch 替誰抓的快照；
      // 與當下 userId 不同就代表換了人，finally 後立即補抓新帳號，
      // 否則新帳號要等下次 READY 或 24 小時續期。失敗也一樣立即補抓：
      // auth-token 限流 key 按 viewer 分，舊帳號的 429/退避不該讓新帳號等。
      const switchedUser = userIdRef.current !== lastSyncUserIdRef.current;
      // 送出 token 不算成功（背景可能拒收），歸零改在 SYNC_SUCCESS，
      // 否則 FAILED 重試計數每輪歸零、無限打 auth-token 端點
      if (
        !ok &&
        !switchedUser &&
        mountedRef.current &&
        userIdRef.current &&
        retryAttemptRef.current < 5
      ) {
        // 同步失敗退避重試，否則新安裝 extension 觀看時數無聲遺失
        // 429 時延遲至少等 retryAfterMs，不白白耗掉重試額度
        const delay = Math.max(
          Math.min(15_000 * 2 ** retryAttemptRef.current, 120_000),
          retryAfterMs ?? 0
        );
        retryAttemptRef.current += 1;
        lastSyncAtRef.current = 0;
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          if (mountedRef.current && userIdRef.current) void syncToExtensionRef.current?.();
        }, delay);
      }
    } finally {
      syncInFlightRef.current = false;
    }
    // 補抓（見上）：清完 in-flight 後才比對，換人時序沒有漏接窗口；
    // 新舊 userId 不同，補抓本來就繞過 10 秒最小間隔。未安裝時不補抓
    // （不浪費限額），之後 READY 的 effect 會同步新帳號。
    if (
      mountedRef.current &&
      isInstalledRef.current &&
      userIdRef.current &&
      userIdRef.current !== lastSyncUserIdRef.current
    ) {
      void syncToExtensionRef.current?.();
    }
  }, []);

  useLayoutEffect(() => {
    syncToExtensionRef.current = syncToExtension;
  }, [syncToExtension]);

  // 監聽 Extension 回應
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      // 舊寫法檢查的是頁面自己的 origin，不是訊息
      // 來源，形同沒檢查。BMAD_* 回應只來自同頁的 content script，
      // 直接要求 event.origin === window.location.origin（同源訊息）。
      if (event.source !== window) return;
      if (event.origin !== window.location.origin) return;

      if (event.data?.type === "BMAD_EXTENSION_READY") {
        console.log("[Bmad] Extension detected");
        // 解除安裝後重新安裝時 chrome.storage 是空的，
        // 新 content script 會再送 READY，但 isInstalled 本來就是 true、
        // 同步 effect 依賴沒變不會重跑，extension 會一直停在未登入。
        // 已安裝狀態下再收到 READY 且已登入，就重新同步一次（防護在
        // syncToExtension 內：in-flight 去重 + 10 秒最小間隔）。
        const wasInstalled = isInstalledRef.current;
        isInstalledRef.current = true;
        setStatus((prev) => ({ ...prev, isInstalled: true }));
        if (wasInstalled && userIdRef.current) {
          retryAttemptRef.current = 0; // 新一輪同步重置重試
          void syncToExtension();
        }
      }

      if (event.data?.type === "BMAD_SYNC_FAILED") {
        setStatus((prev) => ({ ...prev, isConnected: false }));
        // 背景拒收 token，走退避重試（重新整理解決不了）
        if (userIdRef.current && retryAttemptRef.current < 5 && !retryTimerRef.current) {
          const delay = Math.min(15_000 * 2 ** retryAttemptRef.current, 120_000);
          retryAttemptRef.current += 1;
          lastSyncAtRef.current = 0;
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (mountedRef.current && userIdRef.current) void syncToExtension();
          }, delay);
        }
      }

      if (event.data?.type === "BMAD_SYNC_SUCCESS") {
        retryAttemptRef.current = 0; // 背景確認收下才歸零
        console.log("[Bmad] Extension sync successful");
        setStatus((prev) => ({ ...prev, isConnected: true }));
      }
    };

    window.addEventListener("message", handleMessage);
    // content script 在 document_end 只送一次 READY，
    // hydration 慢時 listener 還沒掛上就會錯過。掛上後主動 PING，
    // content script 會再回一次 READY。
    window.postMessage({ type: "BMAD_PING" }, window.location.origin);
    return () => window.removeEventListener("message", handleMessage);
  }, [syncToExtension]);

  // 當用戶登入且 Extension 已安裝時，同步 JWT token
  useEffect(() => {
    if (userId && status.isInstalled) {
      void syncToExtension();
    }
  }, [userId, status.isInstalled, syncToExtension]);

  // extension token 7 天到期，分頁回前景且距上次同步逾 1 天就續期
  useEffect(() => {
    const onVisible = () => {
      if (
        document.visibilityState === "visible" &&
        userIdRef.current &&
        isInstalledRef.current &&
        !retryTimerRef.current &&
        Date.now() - lastSyncAtRef.current > 24 * 60 * 60 * 1000
      ) {
        void syncToExtension();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [syncToExtension]);

  return {
    ...status,
    syncToExtension,
  };
}
