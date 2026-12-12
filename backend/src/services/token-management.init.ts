/**
 * Token Management Status
 *
 * 第 6 輪審查 DJ N1：原本這裡的 initializeTokenManagement 會向
 * twurpleAuthService 註冊刷新失敗回調，但那個回調只掛在
 * createUserAuthProvider 建出的 provider 上，而正式程式碼沒有任何地方用它
 * （chat 與 Helix follow-sync 各自建 RefreshingAuthProvider 並自行註冊
 * onRefreshFailure），等於死碼；server 啟動時還據此把 "tokenManagement"
 * 標成啟動成功，是假健康狀態。兩者都已移除，只保留 admin 統計用的查詢。
 */

import { twurpleAuthService } from "./twurple-auth.service";
import { tokenValidationService } from "./token-validation.service";

/**
 * 獲取 Token 管理系統狀態
 */
export async function getTokenManagementStatus(): Promise<{
  authProviderCount: number;
  tokenStats: Record<string, number>;
  activeUserIds: string[];
}> {
  const authStatus = twurpleAuthService.getStatus();
  const tokenStats = await tokenValidationService.getTokenStats();

  return {
    authProviderCount: authStatus.userProviderCount,
    tokenStats,
    activeUserIds: twurpleAuthService.getActiveUserIds(),
  };
}
