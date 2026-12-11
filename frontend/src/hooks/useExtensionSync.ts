/**
 * Extension Sync Hook
 * 負責偵測擴充功能並同步用戶資訊
 *
 * P0 Security: Now fetches dedicated JWT token instead of passing raw viewerId
 */

import { useEffect, useLayoutEffect, useState, useCallback, useRef } from "react";
import { captureAuthEpoch, isAuthEpochCurrent } from "@/lib/api/auth";
import { httpClient } from "@/lib/api/httpClient";

interface ExtensionStatus {
  isInstalled: boolean;
  isConnected: boolean;
}

interface ExtensionTokenResponse {
  token: string;
  expiresIn: number;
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

  // 第 2 輪審查 M2：syncToExtension 的 fetch 是非同步的，fetch 期間使用者可能
  // 已經登出（userId 變 null 或換人）或元件已卸載；回來後若 userId 變了，
  // 就不再把舊 token 送進 extension（否則 BMAD_LOGOUT 之後又存回舊 token）。
  // ref 用 layout effect 同步：commit 階段同步執行，pending fetch 的
  // continuation 插不進來，保護力等同 render 期間寫入（且不違反
  // react-hooks/refs 規則）。
  const userIdRef = useRef<string | null>(userId);
  useLayoutEffect(() => {
    userIdRef.current = userId;
  }, [userId]);
  const mountedRef = useRef(true);
  useEffect(() => {
    // StrictMode 的 mount→cleanup→mount 會跑 cleanup 把它設 false，
    // effect 主體要設回 true，否則 dev 環境永遠同步不了。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 監聽 Extension 回應
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      // 第 1 輪審查次要項目：舊寫法檢查的是頁面自己的 origin，不是訊息
      // 來源，形同沒檢查。BMAD_* 回應只來自同頁的 content script，
      // 直接要求 event.origin === window.location.origin（同源訊息）。
      if (event.source !== window) return;
      if (event.origin !== window.location.origin) return;

      if (event.data?.type === "BMAD_EXTENSION_READY") {
        console.log("[Bmad] Extension detected");
        setStatus((prev) => ({ ...prev, isInstalled: true }));
      }

      if (event.data?.type === "BMAD_SYNC_SUCCESS") {
        console.log("[Bmad] Extension sync successful");
        setStatus((prev) => ({ ...prev, isConnected: true }));
      }
    };

    window.addEventListener("message", handleMessage);
    // 第 6 輪審查 AY：content script 在 document_end 只送一次 READY，
    // hydration 慢時 listener 還沒掛上就會錯過。掛上後主動 PING，
    // content script 會再回一次 READY。
    window.postMessage({ type: "BMAD_PING" }, window.location.origin);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  // P0 Security: Fetch dedicated JWT token and sync to extension
  const syncToExtension = useCallback(async () => {
    const userIdAtFetchStart = userIdRef.current;
    const authEpochAtFetchStart = captureAuthEpoch();

    // 第 6 輪審查 AV：logout() 已同步標記登出時，即使 React 尚未 commit、
    // userIdRef 仍是舊值，也不能再開始抓 token。
    if (authEpochAtFetchStart === null) {
      console.log("[Bmad] Logged out before token fetch, skipping extension sync");
      return;
    }

    try {
      // Fetch dedicated extension JWT from backend
      const response = await httpClient<ExtensionTokenResponse>("/api/extension/auth-token", {
        method: "POST",
      });

      // 第 2 輪審查 M2 + 第 6 輪 AV：fetch 期間登出或換人了，不再把舊 token
      // 送進 extension。epoch 不依賴 React commit，userIdRef 則保留給換帳號。
      if (
        !mountedRef.current ||
        !isAuthEpochCurrent(authEpochAtFetchStart) ||
        userIdRef.current !== userIdAtFetchStart
      ) {
        console.log("[Bmad] User changed during token fetch, skipping extension sync");
        return;
      }

      if (response.token) {
        // P0 Security: Use specific origin instead of "*"
        window.postMessage(
          {
            type: "BMAD_SYNC_TOKEN",
            token: response.token, // Now sending JWT instead of raw viewerId
          },
          window.location.origin
        );
        console.log("[Bmad] Sent extension JWT to Extension");
      }
    } catch (error) {
      console.error("[Bmad] Failed to fetch extension token:", error);
    }
  }, []);

  // 當用戶登入且 Extension 已安裝時，同步 JWT token
  useEffect(() => {
    if (userId && status.isInstalled) {
      syncToExtension();
    }
  }, [userId, status.isInstalled, syncToExtension]);

  return {
    ...status,
    syncToExtension,
  };
}
