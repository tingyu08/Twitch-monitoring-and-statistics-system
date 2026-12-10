/**
 * Extension Sync Hook
 * 負責偵測擴充功能並同步用戶資訊
 *
 * P0 Security: Now fetches dedicated JWT token instead of passing raw viewerId
 */

import { useEffect, useState, useCallback, useRef } from "react";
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
  // ref 在 render 時直接同步，保證 fetch 前抓到的值是最新的。
  const userIdRef = useRef<string | null>(userId);
  userIdRef.current = userId;
  const mountedRef = useRef(true);
  useEffect(() => {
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
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  // P0 Security: Fetch dedicated JWT token and sync to extension
  const syncToExtension = useCallback(async () => {
    const userIdAtFetchStart = userIdRef.current;
    try {
      // Fetch dedicated extension JWT from backend
      const response = await httpClient<ExtensionTokenResponse>("/api/extension/auth-token", {
        method: "POST",
      });

      // 第 2 輪審查 M2：fetch 期間登出或換人了，不再把舊 token 送進 extension。
      if (!mountedRef.current || userIdRef.current !== userIdAtFetchStart) {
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
