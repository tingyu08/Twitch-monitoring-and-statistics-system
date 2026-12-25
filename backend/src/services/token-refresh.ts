/**
 * Shared Twitch token refresh helper (Round 3 review, stage P).
 *
 * Both the daily token-validation job and the streamer-settings channel API
 * need "refresh this token and persist the result". 落庫欄位統一在
 * token-persistence.ts（WI/QUA-4：先前四份分歧，本檔註解卻說只有一份）；
 * Twurple provider 的 onRefresh 落庫走 twitch-auth-provider.ts 工廠，
 * 最終都進 persistRefreshedToken。
 *
 * Error semantics:
 * - owner 查詢失敗（AAO，含 LONG 逾時）：在呼叫 Twitch 前原樣拋出、
 *   不旋轉 refresh token。查詢與 persist 同表同池，查詢失敗時寫入
 *   多半也失敗，先旋轉只會讓新 pair 既沒存下也沒撤銷；四個呼叫端
 *   都把非 invalid 錯誤當暫時失敗，不會誤標 INVALID。查詢成功但
 *   列已消失（owner=null）維持續行，missing 撤銷路徑照舊。
 * - 列已被手動 REVOKED（AAR）：刷新前 throw TokenRevokedError
 *   不旋轉（recover 長跑期間被 revoke 的顆直接 skipped）；刷新
 *   期間才被 revoke 由 persist outcome=revoked 撤 pair 後同樣
 *   throw。列上 refresh 已被別路徑換新時改用列上當下值刷新，
 *   不用呼叫端舊值（沿用模式兩並行請求都成功、輪替模式不拿
 *   已死舊值換 400）；persist superseded 不寫不撤、正常回傳
 *   access（別路徑 pair 正在用）。
 * - 400/401 from Twitch -> RefreshTokenInvalidError: the refresh token
 *   itself is dead, the user must re-authenticate.
 * - anything else -> "Failed to refresh access token": transient, the DB
 *   row must be left untouched.
 */
import { prisma } from "../db/prisma";
import { TwitchOAuthClient } from "../utils/twitch-oauth.client";
import { decryptToken } from "../utils/crypto.utils";
import { logger } from "../utils/logger";
import { RefreshTokenInvalidError, TokenRevokedError } from "../utils/errors";
import { API_TIMEOUT_MS, withTimeout } from "../utils/timeout.utils";
import type { TokenOwnerRef } from "./twitch-token-revocation";
import { persistRefreshedToken } from "./token-persistence";
import { TokenStatus } from "../types/db-values";

const twitchClient = new TwitchOAuthClient();

/** True when the error means the refresh token itself is dead. */
// 第 6 輪審查 VK（ERR-5）：以型別判斷，不再比對錯誤文案子字串。
export function isRefreshTokenInvalidError(error: unknown): boolean {
  return error instanceof RefreshTokenInvalidError;
}

/**
 * Refresh the token and persist the new pair.
 * @returns the new access token (decrypted) and its lifetime in seconds.
 * @throws the refresh error unchanged (see module docstring for semantics).
 */
export async function refreshAndPersistToken(
  tokenId: string,
  encryptedRefreshToken: string
): Promise<{ accessToken: string; expiresIn: number }> {
  // 第 6 輪審查 UZ：刷新前先記下擁有者，寫回 missing（列被重新登入換掉）
  // 時才能查現存列濾同值再撤銷（owner=null 時撤銷端只撤 access）。
  // AAO：純讀包 LONG（與批次 job 共用尺寸、比照 AAF 首查與 chat ZE
  // 同表 PK 查詢；大於 lock_timeout 20 秒，等鎖時 DB 先回 55P03
  // 釋放連線，SHORT 只會反覆放棄占池連線），且查詢任何失敗都在
  // 呼叫 Twitch 前拋出、不吞成 owner=null 照樣旋轉（理由見檔頭）。
  // AAR：同查 status/refreshToken 做 REVOKED 預檢與改用列上當下值。
  const row = await withTimeout(
    prisma.twitchToken.findUnique({
      where: { id: tokenId },
      select: { streamerId: true, viewerId: true, status: true, refreshToken: true },
    }),
    API_TIMEOUT_MS.LONG,
    "refreshAndPersistToken owner lookup timed out"
  );
  if (row?.status === TokenStatus.REVOKED) {
    throw new TokenRevokedError();
  }
  const owner: TokenOwnerRef | null = row
    ? { streamerId: row.streamerId, viewerId: row.viewerId }
    : null;
  const refreshToken = decryptToken(row?.refreshToken ?? encryptedRefreshToken);
  const newTokenData = await twitchClient.refreshAccessToken(refreshToken);

  const outcome = await persistRefreshedToken(
    tokenId,
    {
      accessToken: newTokenData.access_token,
      refreshToken: newTokenData.refresh_token,
      expiresIn: newTokenData.expires_in,
    },
    owner,
    { knownRefreshTokens: new Set([refreshToken]) }
  );
  // 第 6 輪審查 GK：列已被登出/刪帳刪除，新 token 已撤銷且不回傳使用
  if (outcome === "missing") {
    throw new Error("Token row deleted during refresh; new token revoked");
  }
  if (outcome === "revoked") {
    throw new TokenRevokedError();
  }
  // superseded：別路徑 pair 已落庫且正在用，本次 access 有效未撤，
  // 正常回傳（AAR，見 token-persistence 檔頭）。

  // ABS：Twitch refresh 沿用同值或輪替未實測，搭既有 info 行記布林
  // 供日後確認（出現一次 false 即確認輪替；連續 true 只代表目前
  // 沿用、不可據此拆 AAR 守衛）。只記布林不記 token 值；比對實際
  // 送出的明文 refreshToken（AAR 可能已改用列上值），不是參數密文。
  // 新值缺失記 unknown，記 false 會變成輪替的假證據。工廠 onRefresh
  // 不加：callback 不帶實際送出的舊值、並行時比對會誤判，本路徑
  // 每日 validate job 樣本足夠。確認後更新 token-persistence 檔頭
  // 註解並移除此欄位。
  const nextRefreshToken = newTokenData.refresh_token;
  const refreshReused = nextRefreshToken ? nextRefreshToken === refreshToken : "unknown";
  logger.info(
    "Token Refresh",
    `Token ${tokenId} refreshed successfully refreshReused=${refreshReused}`
  );
  return { accessToken: newTokenData.access_token, expiresIn: newTokenData.expires_in };
}
