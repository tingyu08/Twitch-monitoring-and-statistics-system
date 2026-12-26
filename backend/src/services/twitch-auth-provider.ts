/**
 * Twurple RefreshingAuthProvider 共用工廠。
 *
 * 工廠統一 onRefresh 落庫與錯誤吞噬（Twurple 不 await 回調，DB
 * 失敗不可變 unhandledRejection）；onRefreshFailure 語意各異
 * （chat 斷線重試、helix 刪快取標 invalid、revenue 無），由
 * 呼叫端傳入，工廠負責註冊並附上當下世代集合。
 * addUserForToken 的 scope/逾時/錯誤映射亦各異，留呼叫端。
 *
 * 世代集合：工廠持有「上次成功落庫後持有過的 refresh 明文
 * 集合」。onRefresh 同步加入新值（同一 provider 可能並行觸發
 * 兩次 onRefresh，401 路徑無去重；先加集合才不會讓第二次把
 * 第一次的新 pair 當 superseded），落庫 applied 且期間無更新
 * 值時縮回最新值。標 INVALID 用同一集合快照：列上明文不在
 * 集合代表別路徑已換新 pair，不可標。superseded 不寫不撤，
 * 長駐 provider 的 access 繼續可用（沿用模式常態）。
 */

import { importTwurpleAuth } from "../utils/esm-import";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import type { TwurpleRefreshCallbackData } from "../types/twitch.types";
import { persistRefreshedToken, type PersistRefreshedTokenOptions } from "./token-persistence";
import type { TokenOwnerRef } from "./twitch-token-revocation";

export interface RefreshingAuthProviderOptions {
  clientId: string;
  clientSecret: string;
  tokenId: string;
  owner: TokenOwnerRef | null;
  /** log 標籤，如 "Twurple Chat" */
  logTag: string;
  /** provider 初始 refresh 明文（null = 無 refresh token） */
  initialRefreshToken: string | null;
  /** missing/revoked 撤銷新 pair 前呼叫，如 helix 刪快取 client */
  onPairRevoking?: () => void;
  /** 刷新失敗回調，附世代集合快照供標 INVALID 守衛 */
  onRefreshFailure?: (
    error: Error,
    knownRefreshTokens: ReadonlySet<string | null>
  ) => void | Promise<void>;
}

export async function createRefreshingAuthProvider(options: RefreshingAuthProviderOptions) {
  const { RefreshingAuthProvider } = await importTwurpleAuth();
  const authProvider = new RefreshingAuthProvider({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
  });

  const knownRefreshTokens = new Set<string | null>([options.initialRefreshToken]);
  let latestRefreshToken: string | null = options.initialRefreshToken;

  // onRefresh 回調型別回傳 void，async 函式內部已 try/catch 吞錯，
  // 以 void 明示不 await（Twurple 本就不 await 回調）。
  const handleRefresh = async (
    _userId: string,
    newTokenData: TwurpleRefreshCallbackData
  ): Promise<void> => {
    // 同步加入新值再落庫（見檔頭並行 onRefresh 說明）
    if (newTokenData.refreshToken) {
      knownRefreshTokens.add(newTokenData.refreshToken);
      latestRefreshToken = newTokenData.refreshToken;
    }
    const appliedRefreshToken = latestRefreshToken;
    try {
      // info log 不帶 userId，只記 tokenId
      logger.info(options.logTag, `Token 已刷新 (TokenID: ${options.tokenId})`);
      const outcome = await persistRefreshedToken(
        options.tokenId,
        newTokenData,
        options.owner,
        omitUndefined<PersistRefreshedTokenOptions>({
          knownRefreshTokens: new Set(knownRefreshTokens),
          onPairRevoking: options.onPairRevoking,
        })
      );
      if (outcome === "applied" && latestRefreshToken === appliedRefreshToken) {
        knownRefreshTokens.clear();
        knownRefreshTokens.add(latestRefreshToken);
      }
    } catch (error) {
      logger.error(options.logTag, "刷新後 Token 寫入 DB 失敗", error);
    }
  };
  authProvider.onRefresh((_userId, newTokenData) => {
    void handleRefresh(_userId, newTokenData);
  });

  if (options.onRefreshFailure) {
    const onRefreshFailure = options.onRefreshFailure;
    authProvider.onRefreshFailure((_userId: string, error: Error) => {
      void Promise.resolve(onRefreshFailure(error, new Set(knownRefreshTokens))).catch(
        (handlerError: unknown) =>
          logger.error(options.logTag, "處理 Token 刷新失敗回調時發生錯誤", handlerError)
      );
    });
  }

  return authProvider;
}
