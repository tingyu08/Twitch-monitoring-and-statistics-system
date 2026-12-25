/**
 * Twurple RefreshingAuthProvider 共用工廠（第 6 輪審查 WI / QUA-4）。
 *
 * chat / helix / revenue 先前各自 new provider 並註冊 onRefresh
 * 落庫，欄位分歧（見 token-persistence.ts）。工廠只統一 onRefresh
 * 落庫與錯誤吞噬（Twurple 不 await 回調，DB 失敗不可變
 * unhandledRejection）；onRefreshFailure 語意各異（chat 斷線重試、
 * helix 刪快取標 invalid、revenue 無），由呼叫端在回傳的 provider
 * 上自行註冊。addUserForToken 的 scope/逾時/錯誤映射亦各異，留呼叫端。
 */

import { importTwurpleAuth } from "../utils/esm-import";
import { logger } from "../utils/logger";
import type { TwurpleRefreshCallbackData } from "../types/twitch.types";
import { persistRefreshedToken } from "./token-persistence";
import type { TokenOwnerRef } from "./twitch-token-revocation";

export interface RefreshingAuthProviderOptions {
  clientId: string;
  clientSecret: string;
  tokenId: string;
  owner: TokenOwnerRef | null;
  /** log 標籤，如 "Twurple Chat" */
  logTag: string;
  /** token 列已消失時（撤銷前）呼叫，如 helix 刪快取 client */
  onRowDeleted?: () => void;
}

export async function createRefreshingAuthProvider(options: RefreshingAuthProviderOptions) {
  const { RefreshingAuthProvider } = await importTwurpleAuth();
  const authProvider = new RefreshingAuthProvider({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
  });

  // XJ：onRefresh 回調型別回傳 void，async 函式內部已 try/catch 吞錯，
  // 以 void 明示不 await（Twurple 本就不 await 回調）。
  const handleRefresh = async (
    _userId: string,
    newTokenData: TwurpleRefreshCallbackData
  ): Promise<void> => {
    try {
      // info log 不帶 userId，只記 tokenId
      logger.info(options.logTag, `Token 已刷新 (TokenID: ${options.tokenId})`);
      await persistRefreshedToken(
        options.tokenId,
        newTokenData,
        options.owner,
        options.onRowDeleted
      );
    } catch (error) {
      logger.error(options.logTag, "刷新後 Token 寫入 DB 失敗", error);
    }
  };
  authProvider.onRefresh((_userId, newTokenData) => {
    void handleRefresh(_userId, newTokenData);
  });

  return authProvider;
}
