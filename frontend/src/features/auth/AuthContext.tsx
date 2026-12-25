"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import {
  captureAuthEpoch,
  getMe,
  isAuthEpochCurrent,
  logout as apiLogout,
  type UserInfo,
  isStreamer as checkIsStreamer,
  isViewer as checkIsViewer,
} from "@/lib/api/auth";
import { authLogger } from "@/lib/logger";
import { HttpClientError } from "@/lib/api/httpClient";
import { useExtensionSync } from "@/hooks/useExtensionSync";

interface AuthContextType {
  user: UserInfo | null;
  loading: boolean;
  error: string | null;
  authUnknown: boolean;
  // SK：429 限流時登入流程仍可用，首頁不藏登入鈕
  authRateLimited: boolean;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  isStreamer: boolean;
  isViewer: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function shouldInitializeAuth(isInitialized: boolean, isFetching: boolean) {
  return !isInitialized && !isFetching;
}

export function resolveViewerId(user: UserInfo | null) {
  // WU：streamerId/viewerId 在合約上選填，缺席一律回 null
  // （extension sync 只認 string | null）。
  return user?.viewerId || user?.streamerId || null;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [authUnknown, setAuthUnknown] = useState(false);
  const [authRateLimited, setAuthRateLimited] = useState(false);

  // P0 Fix: 防止重複初始化
  const isInitializedRef = useRef(false);
  const isFetchingRef = useRef(false);

  // XD：react-hooks/immutability 禁止 useCallback 內遞迴引用尚未宣告完成
  // 的自己（同 useExtensionSync VS），背景重抓改走 ref（layout effect 同步）。
  const fetchUserRef = useRef<(() => Promise<void>) | null>(null);

  const fetchUser = useCallback(async () => {
    // 防止並發請求
    if (isFetchingRef.current) {
      return;
    }

    const authEpochAtFetchStart = captureAuthEpoch();

    try {
      isFetchingRef.current = true;
      setLoading(true);
      setError(null);

      // 第 6 輪審查 HF：暫時性失敗（5xx/網路/逾時）退避重試，
      // 不把有效 cookie 的使用者當未登入踢回首頁；401/403 才判定登出
      let userData: UserInfo;
      for (let attempt = 0; ; attempt++) {
        try {
          userData = await getMe();
          break;
        } catch (err) {
          // 第 6 輪審查 HI：只重試真正的暫時性錯誤。401/403 是登出；
          // "Logging out"、"Invalid response" 等確定性錯誤重試只會
          // 放大 logout POST 並讓畫面多轉數秒
          const transient =
            err instanceof HttpClientError
              ? err.status >= 500 || err.status === 429
              : err instanceof TypeError ||
                // VV（ERR-4）：逾時改帶 code 判斷，訊息開頭保留相容
                (err as { code?: unknown })?.code === "REQUEST_TIMEOUT" ||
                (err instanceof Error && err.message.startsWith("Request timed out"));
          if (!transient || attempt >= 3) throw err;
          // QQ/QR：429 尊重 retryAfterMs，但超過 10 秒直接進錯誤 UI，
          // 不讓 loading 掛十幾分鐘（全域 limiter 視窗最長約 900 秒）
          const retryAfterMs = err instanceof HttpClientError ? (err.retryAfterMs ?? 0) : 0;
          if (retryAfterMs > 10_000) throw err;
          const delay = Math.max(1000 * 2 ** attempt, retryAfterMs);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }

      // 第 6 輪審查 AV：getMe 在 logout 前開始、logout 後才回來時，舊 user
      // 不能復活。若 fetch 是在 logout 後開始，getMe 成功會解除登出狀態，
      // captureAuthEpoch() 重新有值，才允許同頁重新登入寫入 user。
      const authStillCurrent =
        authEpochAtFetchStart === null
          ? captureAuthEpoch() !== null
          : isAuthEpochCurrent(authEpochAtFetchStart);
      if (!authStillCurrent) {
        return;
      }

      setAuthUnknown(false);
      setAuthRateLimited(false);
      setUser(userData);
      isInitializedRef.current = true;
    } catch (err) {
      const authStillCurrent =
        authEpochAtFetchStart === null
          ? captureAuthEpoch() !== null
          : isAuthEpochCurrent(authEpochAtFetchStart);
      const transient =
        err instanceof HttpClientError
          ? err.status >= 500 || err.status === 429
          : err instanceof TypeError ||
            (err as { code?: unknown })?.code === "REQUEST_TIMEOUT" ||
            (err instanceof Error && err.message.startsWith("Request timed out"));
      if (!authStillCurrent) setAuthUnknown(false); // SF：epoch 失效勿永久卡住
      if (authStillCurrent && transient) {
        // RV/RY：暫時無法確認身分不當登出，authUnknown 擋導頁、背景重抓
        setError(err instanceof Error ? err.message : "Failed to fetch user");
        setAuthUnknown(true);
        setAuthRateLimited(err instanceof HttpClientError && err.status === 429);
        const retryAfterMs = err instanceof HttpClientError ? (err.retryAfterMs ?? 0) : 0;
        setTimeout(
          () => void fetchUserRef.current?.(),
          Math.min(Math.max(retryAfterMs, 15000), 120000)
        );
        return;
      }
      if (authStillCurrent && !transient) {
        setAuthUnknown(false);
        setAuthRateLimited(false);
        setError(err instanceof Error ? err.message : "Failed to fetch user");
        setUser(null);
      }
    } finally {
      setLoading(false);
      isFetchingRef.current = false;
    }
  }, []);

  useLayoutEffect(() => {
    fetchUserRef.current = fetchUser;
  }, [fetchUser]);

  const logout = async () => {
    // 先執行本地清理，確保 UI 立即響應
    setUser(null);
    setError(null);

    // 清除所有 localStorage 和 sessionStorage，但保留 logout_pending
    try {
      localStorage.clear();
      localStorage.setItem("logout_pending", "true");
      sessionStorage.clear();
    } catch {
      // 忽略錯誤
    }

    // 非同步調用後端登出 API。client timeout 必須大於 proxy 的 4 秒，
    // 否則跳轉可能中斷 proxy 回應，cookie 清除/保留結果沒被瀏覽器套用。
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Timeout")), 6000)
    );

    try {
      await Promise.race([apiLogout(), timeoutPromise]);
    } catch {
      // 即使 API 調用失敗或超時，也繼續跳轉
    }

    // XD：整頁跳首頁清記憶體/React Query 快取（router.push 會留下舊身分
    // 快取）；用 replace 不把登出前的 dashboard 留在上一頁，同跨分頁登出路徑。
    window.location.replace("/");
  };

  // P0 Fix: 只在首次掛載時執行一次
  useEffect(() => {
    /* istanbul ignore next -- guard against React strict-mode double-invoke */
    if (shouldInitializeAuth(isInitializedRef.current, isFetchingRef.current)) {
      void fetchUser();
    }
  }, [fetchUser]);

  // 第 6 輪審查 UN：跨分頁登出/換帳號同步。cookie 全分頁共用，但 user 與
  // React Query 快取是各分頁記憶體狀態：A 在分頁 2 登出（或 B 直接登入換
  // 帳號）後，分頁 1 仍顯示 A 的資料，設定頁操作還會以 B 的 cookie 送出。
  // logout() 本來就會寫 logout_pending，storage 事件只在其他分頁觸發；
  // 沒按登出直接換帳號沒有 storage 訊號，靠回前景時重打 getMe 比對身分。
  // 身分不一致/已登出就清 user 並整頁跳首頁，記憶體快取隨重載一併清除。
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
      if (event.key === "logout_pending" && event.newValue === "true" && userRef.current) {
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
            (err instanceof Error && err.message === "Logging out");
          // 暫時性失敗（5xx/429/網路）不踢人，與 fetchUser 的 HF/HI 原則一致
          if (loggedOut && userRef.current) leaveAsLoggedOut();
        } finally {
          checkInFlight = false;
        }
      })();
    };

    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", revalidateOnReturn);
    document.addEventListener("visibilitychange", revalidateOnReturn);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", revalidateOnReturn);
      document.removeEventListener("visibilitychange", revalidateOnReturn);
    };
  }, []);

  const isStreamer = useMemo(() => user !== null && checkIsStreamer(user), [user]);
  const isViewer = useMemo(() => user !== null && checkIsViewer(user), [user]);

  // 同步用戶資訊到擴充功能
  const viewerId = useMemo(() => resolveViewerId(user), [user]);

  useExtensionSync(viewerId);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        error,
        authUnknown,
        authRateLimited,
        logout,
        refresh: fetchUser,
        isStreamer,
        isViewer,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuthSession() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuthSession must be used within an AuthProvider");
  }
  return context;
}
