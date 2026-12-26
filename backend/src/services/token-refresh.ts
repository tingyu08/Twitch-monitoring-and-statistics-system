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
 * - ACC：同 tokenId+參數密文並行呼叫合併為 single-flight（見
 *   refreshAndPersistToken 註解），共享結果/錯誤，flight 120 秒
 *   上限到期全員收 TimeoutError。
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
 * ACC：同行程 single-flight。設定 get/save、validate、recover、chat
 * 四路並行撞同一顆 token 時只打一次 Twitch refresh，共用結果/錯誤
 * （呼叫端各自錯誤處理不變）；輪替模式下後到者不再拿舊 refresh
 * 換 400 靠守衛兜底。
 *
 * key 帶參數密文、不只 tokenId：後到者帶較新世代 refresh（列已被
 * Twurple onRefresh 等別路徑換新）若加入舊世代 flight 收到 invalid，
 * 會以自己的 known 集合誤標從未被試過的新 pair，世代守衛擋不住。
 * 同世代並行各呼叫端讀同一列密文、正常合併；世代不同（或 reencrypt
 * 只換密文）不合併、維持原行為。Map 檢查與寫入之間無 await，
 * 查列在 flight 內，joiner 不重查。密文只當 key、不進 log。
 *
 * flight 包 120 秒上限（Claude 辯論補強）：查列 LONG 30 秒＋OAuth
 * 重試約 61.2 秒（TWITCH_OAUTH_* 調高須同步此值）後留約 29 秒給
 * persist/撤銷（該段 DB 無 statement_timeout）；無上限時卡死的
 * flight 會吸住所有後來同 key 呼叫直到重啟。到期全員收
 * TimeoutError（四呼叫端皆不標 INVALID：settings 暫時失敗、
 * validate/recover 中止整批、chat 保留排重試），entry 清除；
 * 被放棄的 run 晚到 commit 仍寫回 ACTIVE 新 pair、無害。
 *
 * 殘餘：Twurple RefreshingAuthProvider 路徑（chat addUserForToken、
 * helix follow-sync、revenue onRefresh）不經此函式不合併，靠
 * AAR/ABS 守衛；不同 key 仍可能經 AAR 改用列上值同時送同一支
 * refresh（DB 終態正確、可能誤回一次 reauth）；flight 結束後才
 * 到的舊密文呼叫會再刷一次（不可直接回列上 access，可能正是
 * 剛被 401 的那顆）；多實例部署不防。
 */
const REFRESH_FLIGHT_TIMEOUT_MS = 120_000;
const refreshFlights = new Map<string, Promise<{ accessToken: string; expiresIn: number }>>();

/**
 * Refresh the token and persist the new pair.
 * @returns the new access token (decrypted) and its lifetime in seconds.
 * @throws the refresh error unchanged (see module docstring for semantics).
 */
export async function refreshAndPersistToken(
  tokenId: string,
  encryptedRefreshToken: string
): Promise<{ accessToken: string; expiresIn: number }> {
  const key = `${tokenId}\0${encryptedRefreshToken}`;
  const existing = refreshFlights.get(key);
  if (existing) {
    return existing;
  }
  const flight = withTimeout(
    runRefreshAndPersistToken(tokenId, encryptedRefreshToken),
    REFRESH_FLIGHT_TIMEOUT_MS,
    "refreshAndPersistToken flight timed out"
  );
  refreshFlights.set(key, flight);
  const cleanup = () => {
    if (refreshFlights.get(key) === flight) {
      refreshFlights.delete(key);
    }
  };
  // 建立時註冊，先於呼叫端 await 的 continuation：順序 await 後
  // 立即再呼叫不會吃到已 settle 的舊 flight；失敗也清除不回放。
  flight.then(cleanup, cleanup);
  return flight;
}

async function runRefreshAndPersistToken(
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
