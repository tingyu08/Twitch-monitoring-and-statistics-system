/**
 * Twitch token 刷新落庫的唯一實作（第 6 輪審查 WI / QUA-4）。
 *
 * 先前有四份：token-refresh（不寫 lastValidatedAt）、chat（不寫
 * lastValidatedAt、refresh 缺失時把初始化抓到的舊加密值寫回）、
 * helix（全寫）、revenue（不寫 status/failureCount）。欄位已分歧，
 * token-refresh 註解卻說只有一份。現統一為：
 * accessToken / refreshToken（有新值才寫，缺失不覆寫）/ expiresAt
 * （expiresIn 缺失寫 null——舊到期時間屬於舊 access token）/
 * status=ACTIVE / failureCount=0 / lastValidatedAt=now。
 * updatedAt 由 Prisma @updatedAt 自動維護，不再手寫。
 *
 * status 寫回 ACTIVE 的依據：刷新成功證明 refresh token 有效，
 * 機器判定的 INVALID/EXPIRED 應被反證推翻。admin 手動設的 REVOKED
 * 不在此列——但呼叫端只挑 ACTIVE 列（revenue/chat picker），同步
 * 進行中被手動 revoke 的短窗口可能被寫回 ACTIVE，與 chat 長駐連線
 * 既有行為相同，本批接受；重新登入換新列 id，不復活舊列。
 *
 * 列已被登出/刪帳/重新登入換掉（updateMany count=0）時：先執行
 * onRowDeleted（helix 刪快取 client——必須在撤銷網路呼叫之前，
 * 否則即將失效的 client 還會被取用），再撤銷新 token。
 */

import { prisma } from "../db/prisma";
import { encryptToken } from "../utils/crypto.utils";
import { retryDatabaseOperation } from "../utils/db-retry";
import { TokenStatus } from "../types/db-values";
import {
  revokeRefreshedTokensAfterRowDeleted,
  type TokenOwnerRef,
} from "./twitch-token-revocation";

export interface RefreshedTokenData {
  accessToken: string;
  refreshToken?: string | null;
  expiresIn?: number | null;
}

/**
 * 把刷新後的新 token 落庫。updateMany 冪等，暫時性 DB 錯誤統一重試
 * （原僅 chat 有 retry）。
 * @returns 更新筆數；0 表示列已消失（新 token 已撤銷）。
 */
export async function persistRefreshedToken(
  tokenId: string,
  newTokenData: RefreshedTokenData,
  owner: TokenOwnerRef | null,
  onRowDeleted?: () => void
): Promise<number> {
  const now = new Date();
  const updated = await retryDatabaseOperation(() =>
    prisma.twitchToken.updateMany({
      where: { id: tokenId },
      data: {
        accessToken: encryptToken(newTokenData.accessToken),
        refreshToken: newTokenData.refreshToken
          ? encryptToken(newTokenData.refreshToken)
          : undefined,
        expiresAt:
          newTokenData.expiresIn != null
            ? new Date(now.getTime() + newTokenData.expiresIn * 1000)
            : null,
        status: TokenStatus.ACTIVE,
        failureCount: 0,
        lastValidatedAt: now,
      },
    })
  );

  if (updated.count === 0) {
    // 列已被登出/刪帳刪除：先讓呼叫端清快取，再撤銷新 token
    onRowDeleted?.();
    await revokeRefreshedTokensAfterRowDeleted(
      newTokenData.accessToken,
      newTokenData.refreshToken,
      owner
    );
  }

  return updated.count;
}
