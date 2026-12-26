/**
 * Shared Twitch token refresh helper.
 *
 * Both the daily token-validation job and the streamer-settings channel API
 * need "refresh this token and persist the result". 落庫欄位統一在
 * token-persistence.ts（先前四份分歧，本檔註解卻說只有一份）；
 * Twurple provider 的 onRefresh 落庫走 twitch-auth-provider.ts 工廠，
 * 最終都進 persistRefreshedToken。
 *
 * Error semantics:
 * - owner 查詢失敗（含 LONG 逾時）：在呼叫 Twitch 前原樣拋出、
 *   不旋轉 refresh token。查詢與 persist 同表同池，查詢失敗時寫入
 *   多半也失敗，先旋轉只會讓新 pair 既沒存下也沒撤銷；四個呼叫端
 *   都把非 invalid 錯誤當暫時失敗，不會誤標 INVALID。查詢成功但
 *   列已消失（owner=null）維持續行，missing 撤銷路徑照舊。
 * - 列已被手動 REVOKED：刷新前 throw TokenRevokedError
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
 * - 同 tokenId+參數密文並行呼叫合併為 single-flight（見
 *   refreshAndPersistToken 註解），共享結果/錯誤，flight 120 秒
 *   上限到期全員收 TimeoutError。
 * - 參數舊世代且列上已換新 pair、access 新鮮時直接回列上
 *   access 不再刷（遲到舊密文/一舊一新並行）；送出收 invalid 時
 *   重讀列，世代已換新且 access 新鮮同樣回列上 access、期間被
 *   REVOKED 改拋 TokenRevokedError，重讀失敗往外拋不吞成 invalid。
 */
import { prisma } from "../db/prisma";
import { TwitchOAuthClient } from "../utils/twitch-oauth.client";
import { decryptToken } from "../utils/crypto.utils";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import { RefreshTokenInvalidError, TokenRevokedError } from "../utils/errors";
import { API_TIMEOUT_MS, withTimeout } from "../utils/timeout.utils";
import type { TokenOwnerRef } from "./twitch-token-revocation";
import { persistRefreshedToken, type RefreshedTokenData } from "./token-persistence";
import { TokenStatus } from "../types/db-values";

const twitchClient = new TwitchOAuthClient();

/** True when the error means the refresh token itself is dead. */
// 以型別判斷，不再比對錯誤文案子字串。
export function isRefreshTokenInvalidError(error: unknown): boolean {
  return error instanceof RefreshTokenInvalidError;
}

/**
 * 同行程 single-flight。設定 get/save、validate、recover、chat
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
 * persist/撤銷。該段 DB 語句由主池
 * statement_timeout 預設 60 秒封頂，但單句 60 秒已大於 29 秒
 * 餘裕、persist 又可能多句（CAS 多圈加重試），卡死時仍是
 * 120 秒 flight 上限先到；env 設 0 且 role 無預設或網路停滯時
 * 無 DB 封頂，無此上限卡死的 flight 會吸住所有後來同 key
 * 呼叫直到重啟。到期全員收
 * TimeoutError（四呼叫端皆不標 INVALID：settings 暫時失敗、
 * validate/recover 中止整批、chat 保留排重試），entry 清除；
 * 被放棄的 run 晚到 commit 仍寫回 ACTIVE 新 pair、無害。
 * invalid 重讀再加 LONG，理論最壞 30+61.2+30 略超 120（invalid
 * 須先收到 400/401，OAuth 重試通常未跑滿；真撞到就是全員
 * TimeoutError 暫時失敗、重讀被放棄只是唯讀，無害）。
 *
 * 世代預檢＋invalid 重讀（交接殘餘兩項）：不同 key 兩
 * flight 經改用列上值仍可能同時送同一支 refresh，輪替模式
 * 輸家收 invalid 誤回一次；flight 結束後遲到的舊密文呼叫也會
 * 再輪替一次。修法不用 TTL 結果快取（Claude 辯論否決：沿用
 * 模式重刷無害、輪替模式由預檢覆蓋，且快取要在記憶體留明文
 * access）：查列後參數明文與列上不同世代、列 ACTIVE 且 access
 * 新鮮（剩 >60 秒）就直接回列上 access——同世代不可回（正是
 * 剛被 401 的那顆），不同世代代表呼叫端 pair 已被別路徑換掉、
 * 列上 access 不是被拒的那顆；status 非 ACTIVE（如 recover 的
 * INVALID 需 persist 翻回）與 access 過期/到期未知照刷。送出
 * 收 invalid 時重讀列一次（LONG、失敗往外拋不吞成 invalid，
 * recover 不標記、吞掉會掩蓋 DB 故障）：世代已換新且 access
 * 新鮮回列上 access（救贏家不經本函式的 Twurple/他實例路徑，
 * 以及預檢時 access 已過期的雙 flight 輸家），期間被 REVOKED
 * 改拋 TokenRevokedError，其餘原樣拋 invalid。不用新世代重試
 * 刷新（世代剛變 access 必然新鮮、known 集合會與送出值脫節）。
 * 預檢/重讀命中即證明列上 refresh 明文換過＝輪替直接證據，
 * 記 info 只帶 tokenId、不記 refreshReused（沒送出無從比對）。
 *
 * 殘餘：Twurple RefreshingAuthProvider 路徑（chat addUserForToken、
 * helix follow-sync、revenue onRefresh）不經此函式不合併，靠
 * 守衛；輸家 invalid 早於贏家 persist 時重讀世代未變，
 * 參數正是送出值的輸家 known 集合與列上相同、mark 會 applied
 * 短暫標 INVALID 並誤回一次（贏家 persist 後翻回 ACTIVE，DB
 * 終態正確；不延遲重讀，真正失效的每顆都多等不值得）；chat
 * 參數永遠是重讀的列上當下值、同世代不預檢，auth failure 後
 * 即使 access 新鮮也會再輪替一次；沿用模式明文永遠相同、預檢
 * 不命中，兩項殘餘在該模式只是多打一次請求；多實例部署不防。
 */
const REFRESH_FLIGHT_TIMEOUT_MS = 120_000;
const refreshFlights = new Map<
  string,
  Promise<{ accessToken: string; expiresIn: number | null }>
>();

/**
 * Refresh the token and persist the new pair.
 * @returns the new access token (decrypted) and its lifetime in seconds.
 * @throws the refresh error unchanged (see module docstring for semantics).
 */
export async function refreshAndPersistToken(
  tokenId: string,
  encryptedRefreshToken: string
): Promise<{ accessToken: string; expiresIn: number | null }> {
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

/** 列上 access 剩餘壽命門檻（重送上限 10 秒、expiresAt 最多
 *  因回應延遲高估約 20 秒，60 秒足夠；expiresIn 無呼叫端依賴）。 */
const ROW_ACCESS_FRESH_MARGIN_MS = 60_000;

interface RowTokenSnapshot {
  status: string;
  refreshToken: string | null;
  accessToken?: string | null;
  expiresAt?: Date | null;
}

/**
 * 列上 pair 已是別的世代且 access 新鮮時回列上 access，
 * 否則 null（照刷/原樣拋錯）。世代認明文（reencrypt 只換密文
 * 不算換世代）；解密失敗回 null 不拋錯，維持行為。
 */
function freshRowAccess(
  row: RowTokenSnapshot,
  otherRefreshPlain: string
): { accessToken: string; expiresIn: number } | null {
  if (
    row.status !== TokenStatus.ACTIVE ||
    !row.refreshToken ||
    !row.accessToken ||
    !row.expiresAt
  ) {
    return null;
  }
  const remainingMs = row.expiresAt.getTime() - Date.now();
  if (remainingMs <= ROW_ACCESS_FRESH_MARGIN_MS) {
    return null;
  }
  try {
    if (decryptToken(row.refreshToken) === otherRefreshPlain) {
      return null;
    }
    return {
      accessToken: decryptToken(row.accessToken),
      expiresIn: Math.floor(remainingMs / 1000),
    };
  } catch {
    return null;
  }
}

/**
 * 世代預檢：參數與列上密文相同＝同世代直接跳過（不解密
 * 參數）；密文不同才解密參數比明文，參數解不開不預檢照刷
 * 列上值（原行為本來就不解密參數）。
 */
function supersededRowAccess(
  row: RowTokenSnapshot,
  encryptedRefreshToken: string
): { accessToken: string; expiresIn: number } | null {
  if (!row.refreshToken || row.refreshToken === encryptedRefreshToken) {
    return null;
  }
  let callerRefreshPlain: string;
  try {
    callerRefreshPlain = decryptToken(encryptedRefreshToken);
  } catch {
    return null;
  }
  return freshRowAccess(row, callerRefreshPlain);
}

async function runRefreshAndPersistToken(
  tokenId: string,
  encryptedRefreshToken: string
): Promise<{ accessToken: string; expiresIn: number | null }> {
  // 刷新前先記下擁有者，寫回 missing（列被重新登入換掉）
  // 時才能查現存列濾同值再撤銷（owner=null 時撤銷端只撤 access）。
  // 純讀包 LONG（與批次 job 共用尺寸、首查與 chat
  // 同表主鍵查詢；大於 lock_timeout 20 秒，等鎖時 DB 先回 55P03
  // 釋放連線，SHORT 只會反覆放棄占池連線），且查詢任何失敗都在
  // 呼叫 Twitch 前拋出、不吞成 owner=null 照樣旋轉（理由見檔頭）。
  // 同查 status/refreshToken 做 REVOKED 預檢與改用列上當下值。
  const row = await withTimeout(
    prisma.twitchToken.findUnique({
      where: { id: tokenId },
      select: {
        streamerId: true,
        viewerId: true,
        status: true,
        refreshToken: true,
        accessToken: true,
        expiresAt: true,
      },
    }),
    API_TIMEOUT_MS.LONG,
    "refreshAndPersistToken owner lookup timed out"
  );
  if (row?.status === TokenStatus.REVOKED) {
    throw new TokenRevokedError();
  }
  const supersededHit = row ? supersededRowAccess(row, encryptedRefreshToken) : null;
  if (supersededHit) {
    logger.info(
      "Token Refresh",
      `Token ${tokenId} caller generation superseded, returning fresh row access (ACG)`
    );
    return supersededHit;
  }
  const owner: TokenOwnerRef | null = row
    ? { streamerId: row.streamerId, viewerId: row.viewerId }
    : null;
  const refreshToken = decryptToken(row?.refreshToken ?? encryptedRefreshToken);
  let newTokenData: Awaited<ReturnType<TwitchOAuthClient["refreshAccessToken"]>>;
  try {
    newTokenData = await twitchClient.refreshAccessToken(refreshToken);
  } catch (refreshError) {
    if (!(refreshError instanceof RefreshTokenInvalidError)) {
      throw refreshError;
    }
    // invalid 重讀：世代已換新且 access 新鮮回列上 access，
    // 不誤回 reauth；期間被 REVOKED 改拋型別化錯誤。重讀失敗
    // （含 LONG 逾時）往外拋不吞成 invalid——recover 不標記，
    // 吞掉會掩蓋 DB 故障繼續整批（Claude 辯論必改）；死掉的
    // refresh 下次仍回 400，往外拋安全。
    const reread = await withTimeout(
      prisma.twitchToken.findUnique({
        where: { id: tokenId },
        select: { status: true, refreshToken: true, accessToken: true, expiresAt: true },
      }),
      API_TIMEOUT_MS.LONG,
      "refreshAndPersistToken invalid re-read timed out"
    );
    if (reread?.status === TokenStatus.REVOKED) {
      throw new TokenRevokedError();
    }
    const hit = reread ? freshRowAccess(reread, refreshToken) : null;
    if (hit) {
      logger.info(
        "Token Refresh",
        `Token ${tokenId} refresh invalid but generation superseded, returning fresh row access (ACG)`
      );
      return hit;
    }
    throw refreshError;
  }

  const outcome = await persistRefreshedToken(
    tokenId,
    omitUndefined<RefreshedTokenData>({
      accessToken: newTokenData.access_token,
      refreshToken: newTokenData.refresh_token,
      expiresIn: newTokenData.expires_in,
    }),
    owner,
    { knownRefreshTokens: new Set([refreshToken]) }
  );
  // 列已被登出/刪帳刪除，新 token 已撤銷且不回傳使用
  if (outcome === "missing") {
    throw new Error("Token row deleted during refresh; new token revoked");
  }
  if (outcome === "revoked") {
    throw new TokenRevokedError();
  }
  // superseded：別路徑 pair 已落庫且正在用，本次 access 有效未撤，
  // 正常回傳（見 token-persistence 檔頭）。

  // Twitch refresh 沿用同值或輪替未實測，搭既有 info 行記布林
  // 供日後確認（出現一次 false 即確認輪替；連續 true 只代表目前
  // 沿用、不可據此拆守衛）。只記布林不記 token 值；比對實際
  // 送出的明文 refreshToken（可能已改用列上值），不是參數密文。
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
  // expires_in 缺失回 null（不假裝 0 秒），呼叫端目前不依賴此值。
  return { accessToken: newTokenData.access_token, expiresIn: newTokenData.expires_in ?? null };
}
