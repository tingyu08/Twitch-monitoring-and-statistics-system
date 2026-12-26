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
import { HttpClientError } from "@/lib/api/httpClient";
import { queryClient } from "@/lib/queryClient";
import { useExtensionSync } from "@/hooks/useExtensionSync";
import { useCrossTabAuthSync } from "./hooks/useCrossTabAuthSync";

interface AuthContextType {
  user: UserInfo | null;
  loading: boolean;
  error: string | null;
  authUnknown: boolean;
  // SK：429 限流時登入流程仍可用，首頁不藏登入鈕
  authRateLimited: boolean;
  // ADD：登出進行中（logout 開始至整頁跳轉；跳轉被中止時約 10 秒後
  // 復位）。LoggingOutGate 以此取代整頁內容顯示登出中文案，避免各頁
  // 在等待 apiLogout（最長約 6 秒）期間顯示重試中/錯誤/空白或先
  // push 首頁露出登入鈕。
  loggingOut: boolean;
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

// 第 6 輪審查 HI：只重試真正的暫時性錯誤。401/403 是登出；
// "Logging out"、"Invalid response" 等確定性錯誤重試只會
// 放大 logout POST 並讓畫面多轉數秒
function isTransientAuthError(err: unknown): boolean {
  return err instanceof HttpClientError
    ? err.status >= 500 || err.status === 429
    : err instanceof TypeError ||
        // VV（ERR-4）：逾時改帶 code 判斷，訊息開頭保留相容
        (err as { code?: unknown })?.code === "REQUEST_TIMEOUT" ||
        (err instanceof Error && err.message.startsWith("Request timed out"));
}

function getRetryAfterMs(err: unknown): number {
  return err instanceof HttpClientError ? (err.retryAfterMs ?? 0) : 0;
}

// 第 6 輪審查 AV：getMe 在 logout 前開始、logout 後才回來時，舊 user
// 不能復活。若 fetch 是在 logout 後開始，getMe 成功會解除登出狀態，
// captureAuthEpoch() 重新有值，才允許同頁重新登入寫入 user。
// epoch 初始值是 0，必須以 === null 判斷登出狀態。
function isAuthStillCurrent(authEpochAtFetchStart: number | null): boolean {
  return authEpochAtFetchStart === null
    ? captureAuthEpoch() !== null
    : isAuthEpochCurrent(authEpochAtFetchStart);
}

// 第 6 輪審查 HF：暫時性失敗（5xx/網路/逾時）退避重試，
// 不把有效 cookie 的使用者當未登入踢回首頁；401/403 才判定登出
async function getMeWithRetry(): Promise<UserInfo> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await getMe();
    } catch (err) {
      if (!isTransientAuthError(err) || attempt >= 3) throw err;
      // QQ/QR：429 尊重 retryAfterMs，但超過 10 秒直接進錯誤 UI，
      // 不讓 loading 掛十幾分鐘（全域 limiter 視窗最長約 900 秒）
      const retryAfterMs = getRetryAfterMs(err);
      if (retryAfterMs > 10_000) throw err;
      const delay = Math.max(1000 * 2 ** attempt, retryAfterMs);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [authUnknown, setAuthUnknown] = useState(false);
  const [authRateLimited, setAuthRateLimited] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  // ADD：logout 重入守衛（防禦性：登出鈕多隨 user 清空卸載，但
  // consent/settings/DashboardHeader 等入口在 commit 前仍可能重入，
  // 重複送 logout POST 與整頁跳轉）；state 供呈現、ref 供同步判斷。
  const loggingOutRef = useRef(false);
  const loggingOutResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // P0 Fix: 防止重複初始化
  const isInitializedRef = useRef(false);
  const isFetchingRef = useRef(false);

  // XD：react-hooks/immutability 禁止 useCallback 內遞迴引用尚未宣告完成
  // 的自己（同 useExtensionSync VS），背景重抓改走 ref（layout effect 同步）。
  const fetchUserRef = useRef<(() => Promise<void>) | null>(null);
  // ACW：背景重抓計時器單鏈化（防禦性）：保存 ref，fetchUser 開頭
  // 清待觸發計時器（手動 refresh 與計時器自觸發收斂成一條鏈、成功
  // 後不殘留計時器再打 getMe 翻回 authUnknown），卸載時清；mounted
  // 守衛擋 getMeWithRetry 進行中卸載後 catch 又排程。
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      if (loggingOutResetTimerRef.current) clearTimeout(loggingOutResetTimerRef.current);
      loggingOutResetTimerRef.current = null;
    };
  }, []);

  // ACL：fetchUser 成功時要知道本次是否為 authUnknown 後的延遲解析，
  // 跨分頁登出同步也要讀當下值；用 ref 鏡像避免 fetchUser 依賴
  // authUnknown 而改變 identity（mount effect 會重打、繞過退避）。
  const authUnknownRef = useRef(false);
  useEffect(() => {
    authUnknownRef.current = authUnknown;
  }, [authUnknown]);

  const fetchUser = useCallback(async () => {
    // 防止並發請求
    if (isFetchingRef.current) {
      return;
    }
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }

    const authEpochAtFetchStart = captureAuthEpoch();

    try {
      isFetchingRef.current = true;
      // ACL：loading 只代表初載（初始 true、首次 settle 後恆 false）。
      // 背景重試再翻 true 會讓首頁/viewer/settings/footprint 整頁
      // 載入中卸載內容（ACI 只修了 channel 頁）；重試期間各頁靠
      // authUnknown 續顯。error 同理只在成功時清，重試開始不動 state。

      const userData = await getMeWithRetry();

      if (!isAuthStillCurrent(authEpochAtFetchStart)) {
        return;
      }

      if (authUnknownRef.current) {
        // ACL：延遲解析期間無 auth gate 的 query（viewer 清單、
        // channel-detail；revenue/videos 已於 ACQ 補 gate）可能
        // 已用舊 cookie 把前一位使用者的資料抓進快取（key 多數
        // 不含身分），別分頁換帳號後會續顯舊資料至下次輪詢。
        // inactive 直接移除（重掛重抓），
        // active 只 invalidate 背景重抓：同帳號續顯不閃 spinner、
        // 不卸載選擇器（resetQueries 會退回 ACI 之前）。
        queryClient.removeQueries({ type: "inactive" });
        void queryClient.invalidateQueries();
      }
      setError(null);
      setAuthUnknown(false);
      setAuthRateLimited(false);
      setUser(userData);
      isInitializedRef.current = true;
    } catch (err) {
      const authStillCurrent = isAuthStillCurrent(authEpochAtFetchStart);
      const transient = isTransientAuthError(err);
      if (authStillCurrent && transient) {
        // RV/RY：暫時無法確認身分不當登出，authUnknown 擋導頁、背景重抓
        setError(err instanceof Error ? err.message : "Failed to fetch user");
        setAuthUnknown(true);
        setAuthRateLimited(err instanceof HttpClientError && err.status === 429);
        const retryAfterMs = getRetryAfterMs(err);
        if (mountedRef.current) {
          retryTimerRef.current = setTimeout(
            () => void fetchUserRef.current?.(),
            Math.min(Math.max(retryAfterMs, 15000), 120000)
          );
        }
        return;
      }
      if (authStillCurrent && !transient) {
        setAuthUnknown(false);
        setAuthRateLimited(false);
        setError(err instanceof Error ? err.message : "Failed to fetch user");
        setUser(null);
      }
    } finally {
      // SF/ACZ：epoch 失效＝本分頁已登出（logout/補撤銷遞增 epoch），
      // 成功結果丟棄、失敗不排程；authUnknown 必須恆有進行中 fetch
      // 或待觸發計時器支撐，失效時三旗標一併清，勿殘留「重試中」
      // 卻無重試的矛盾組合（成功路徑先前漏清、catch 只清 authUnknown
      // 殘留 authRateLimited/error）。集中 finally 免再漏分支；清旗標
      // 後同文件若再 fetch 成功會跳過 ACL 快取清理，但失效後無計時器、
      // refresh 無正式呼叫端、登出整頁跳轉，SF 原本即同性質。
      if (!isAuthStillCurrent(authEpochAtFetchStart)) {
        setAuthUnknown(false);
        setAuthRateLimited(false);
        setError(null);
      }
      setLoading(false);
      isFetchingRef.current = false;
    }
  }, []);

  useLayoutEffect(() => {
    fetchUserRef.current = fetchUser;
  }, [fetchUser]);

  const logout = async () => {
    if (loggingOutRef.current) {
      return;
    }
    loggingOutRef.current = true;
    setLoggingOut(true);
    // 先執行本地清理，確保 UI 立即響應。ADD：authUnknown/
    // authRateLimited 一併清（原殘留到整頁跳轉為止，期間顯示「重試
    // 中」文案；目前 authUnknown 時無登出鈕可點，屬防禦性對齊 ACZ
    // 不變量），背景重抓計時器一併停（登出途中觸發會打 getMe 見
    // logout_pending 再補送一次登出；已在退避中的 getMeWithRetry
    // 停不掉，該補送無害）。清旗標不影響 ACL 快取清理：apiLogout
    // 同步遞增 epoch，進行中 fetch 在讀 authUnknownRef 前即失效返回。
    setUser(null);
    setError(null);
    setAuthUnknown(false);
    setAuthRateLimited(false);
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }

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
    // ADD：跳轉被中止（使用者按停止）時文件存活，
    // loggingOut 不復位會讓 LoggingOutGate 永久擋住整頁（含首頁
    // 登入鈕的補撤銷路徑）成死路；約 10 秒後復位 ref+state 讓
    // 頁面重新掛載。正常跳轉後文件已換，計時器不會觸發；bfcache
    // 還原由 useCrossTabAuthSync 的 pageshow reload 收斂（ADH）；不立刻
    // 復位以免登入鈕在跳轉前閃現。
    loggingOutResetTimerRef.current = setTimeout(() => {
      loggingOutRef.current = false;
      setLoggingOut(false);
      loggingOutResetTimerRef.current = null;
    }, 10000);
  };

  // P0 Fix: 只在首次掛載時執行一次
  useEffect(() => {
    /* istanbul ignore next -- guard against React strict-mode double-invoke */
    if (shouldInitializeAuth(isInitializedRef.current, isFetchingRef.current)) {
      void fetchUser();
    }
  }, [fetchUser]);

  useCrossTabAuthSync(user, setUser, setError, authUnknownRef);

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
        loggingOut,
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
