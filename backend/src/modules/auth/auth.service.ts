import { randomUUID } from "crypto";
import { Prisma, type TwitchToken } from "@prisma/client";
import {
  exchangeCodeForToken,
  fetchTwitchUser,
  parseStoredScopes,
  shouldKeepExistingToken,
  TWITCH_LOGIN_SCOPES,
  TWITCH_VIEWER_SCOPES,
} from "../../utils/twitch-oauth.client";
import { signAccessToken, signRefreshToken, type JWTPayload } from "../../utils/jwt.utils";
import { prisma } from "../../db/prisma";
import { decryptToken, encryptToken, isCiphertextKeyKnown } from "../../utils/crypto.utils";
import { env } from "../../config/env";
import { readEnv } from "../../config/env-schema";
import { logger } from "../../utils/logger";
import { omitUndefined } from "../../utils/omit-undefined";
import { warnUnknownImageHost } from "../../utils/image-host-warn";
import { retryDatabaseOperation } from "../../utils/db-retry";
import { isDataError } from "../../utils/db-errors";
import { AccountType, ChannelSource, TokenStatus } from "../../types/db-values";
import { triggerFollowSyncForUser } from "../../services/follow-sync.service";
import { cacheManager } from "../../utils/cache-manager";
import { CacheKeys } from "../../constants";
import { lockViewerEligible, lockFollowOwnerEligible } from "../../utils/viewer-eligibility";
import { revokeTwitchTokensBestEffort } from "../../services/twitch-token-revocation";
import { createRefreshTokenFamily } from "../../services/refresh-token-family.service";
import { probeKeepCandidateToken, type TokenLivenessProbe } from "../../services/token-liveness";

/**
 * 登入與刪帳競態時，upsert 拿到的 viewer/streamer 列在
 * token 寫入前已被匿名化。登入必須失敗（controller 回 409），使用者重新
 * 走授權流程時 upsert 會建新列。訊息不可含 "timeout"（controller 會誤判 504）。
 */
export class LoginAccountStateError extends Error {
  // ACCOUNT_STATE_CHANGED 不可改名，前端 callback route 靠它分流專屬提示
  readonly code = "ACCOUNT_STATE_CHANGED";
  constructor() {
    super("Account state changed during login, please sign in again");
    this.name = "LoginAccountStateError";
  }
}

// Streamer 介面（與 Prisma model 對應）
export interface Streamer {
  id: string;
  twitchUserId: string;
  displayName: string;
  avatarUrl: string;
  channelUrl: string; // 從 Channel 關聯取得
}

const CHANNEL_UPSERT_MAX_ATTEMPTS = 5;
// 登入 OAuth（token 交換 + userinfo）總預算 35 秒（定案值）。
// 前端交換逾時預設 75 秒（frontend callback route）；其後舊
// token 存活探測合計上限 10 秒、token 交易最壞約 21 秒，
// 35 + 10 + 21 = 66 秒 < 75 秒（守衛測試鎖住此關係）。66 秒是
// 一般情況而非絕對最壞：streamer/viewer upsert 等連線與鎖的
// 極端情況可再疊加，機率低、不為此放寬。代價：OAuth 花
// 35–60 秒才會成功的登入改為失敗。Vercel 函式上限與 VPS
// 代理逾時的設定清單見 docs/technical/pending-decisions.md。
const LOGIN_OAUTH_DEADLINE_MS = 35_000;
const LOGIN_TOKEN_PROBE_BUDGET_MS = 10_000;
const CHANNEL_UPSERT_BASE_DELAY_MS = 2000;

type ChannelUpsertPayload = {
  streamerId: string;
  twitchChannelId: string;
  channelName: string;
  channelUrl: string;
};

type ViewerServiceModule = {
  getFollowedChannels: (viewerId: string) => Promise<unknown>;
};

type ChatServiceModule = {
  twurpleChatService: { initialize: () => Promise<unknown> };
};

async function upsertChannelWithCompensation(payload: ChannelUpsertPayload): Promise<void> {
  // 外層手刻重試迴圈收斂到 retryDatabaseOperation。
  // 語意：共 5 次嘗試、退避 2→4→8→16 秒、逐次 warn、最終 error 後吞掉
  // （呼叫端 void，漏接會變 unhandledRejection）；資料錯誤（毒丸）不重試，
  // 不再白等 30 秒。內層短重試用預設 isTransientDbError 以 error code 分類
  // （舊 isLockContentionError 比對 SQLite 的 database is locked／busy 已移除；
  // raw SQL 的 SQLSTATE 藏在 P2010 meta，手列 code 會漏）。
  let attempt = 0;
  try {
    const upserted = await retryDatabaseOperation(
      async () => {
        attempt += 1;
        return retryDatabaseOperation(
          () =>
            // 補償重試最長約 30 秒，期間帳號可能已被刪除
            // （甚至刪帳後重新登入建了新列），舊補償晚到會把頻道接回匿名
            // streamer 列並永久監控。tx 內先 FOR SHARE 鎖 streamer 資格，
            // 不合格直接跳過不重試（重試也只會再撞匿名列）。
            prisma.$transaction(
              async (tx) => {
                const eligible = await lockFollowOwnerEligible(
                  tx,
                  payload.streamerId,
                  AccountType.STREAMER
                );
                if (!eligible) {
                  return false;
                }
                // 登入必須把頻道標回 platform 並重新啟用監控。
                // follow-sync 先建成的頻道 source="external"，舊寫法不改 source /
                // isMonitored，實況主本人登入後仍可能被 cleanup 停用，或登入前已
                // 停用就永遠不監控。用 raw upsert + CASE 原子處理「停用轉啟用」
                // 的直播快取重設，與 cleanup 的重新檢查互斥（先讀再寫有競態）。
                // 帳號刪除時頻道改為外部頻道（streamerId 設 null），
                // 重新登入時接回新的 Streamer 列，否則新 Streamer 沒有頻道。
                await tx.$executeRaw(
                  Prisma.sql`
              INSERT INTO channels (id, "twitchChannelId", "channelName", "channelUrl", "streamerId", source, "isMonitored", "updatedAt")
              VALUES (${randomUUID()}::text, ${payload.twitchChannelId}::text, ${payload.channelName}::text, ${payload.channelUrl}::text, ${payload.streamerId}::text, ${ChannelSource.PLATFORM}::text, ${true}::boolean, ${new Date()}::timestamptz)
              ON CONFLICT("twitchChannelId") DO UPDATE SET
                "channelName" = excluded."channelName",
                "channelUrl" = excluded."channelUrl",
                "streamerId" = excluded."streamerId",
                source = 'platform',
                "isMonitored" = true,
                "isLive" = CASE WHEN channels."isMonitored"
                  THEN channels."isLive" ELSE false END,
                "currentViewerCount" = CASE WHEN channels."isMonitored"
                  THEN channels."currentViewerCount" ELSE 0 END,
                "currentStreamStartedAt" = CASE WHEN channels."isMonitored"
                  THEN channels."currentStreamStartedAt" ELSE NULL END,
                "lastLiveCheckAt" = CASE WHEN channels."isMonitored"
                  THEN channels."lastLiveCheckAt" ELSE NULL END,
                "updatedAt" = excluded."updatedAt"
              `
                );
                return true;
              },
              { maxWait: 6000, timeout: 15000 }
            ),
          {
            maxRetries: 1,
            initialDelayMs: 300,
            maxDelayMs: 1500,
          }
        );
      },
      {
        maxRetries: CHANNEL_UPSERT_MAX_ATTEMPTS - 1,
        initialDelayMs: CHANNEL_UPSERT_BASE_DELAY_MS,
        maxDelayMs: 30000,
        backoffMultiplier: 2,
        jitterMs: 0,
        silent: true,
        // 辯論定案：外層刻意重試 57014——這是背景補償、退避
        // 2→16 秒的單列 upsert，不是立即重跑長語句（內層短重試走
        // 預設已排除 57014）；此處是唯一把 source 寫回 platform 的
        // 地方，一次逾時就放棄會讓頻道停在 external 直到下次登入。
        shouldRetry: (error) => !isDataError(error),
        onRetry: (error, failedAttempt, delayMs) =>
          logger.warn(
            "Auth",
            `Channel upsert attempt ${failedAttempt} failed, retrying in ${delayMs}ms`,
            error
          ),
      }
    );

    if (!upserted) {
      logger.info("Auth", "Channel upsert skipped: streamer no longer eligible");
      return;
    }
    logger.info("Auth", `Channel upserted (attempt ${attempt}/${CHANNEL_UPSERT_MAX_ATTEMPTS})`);
    // 頻道接回後失效 streamer 快取，登入當下可能已
    // 快取的零值 summary/time-series/game-stats 不要留到 TTL 到期。
    await cacheManager.invalidateTag(`streamer:${payload.streamerId}`).catch((err) => {
      logger.warn("Auth", "Failed to invalidate streamer cache after channel upsert:", err);
    });
  } catch (error) {
    logger.error("Auth", `Channel upsert permanently failed after ${attempt} attempts`, error);
  }
}

export function warmupFollowedChannelsCache(
  viewerId: string,
  viewerServiceLoader: () => Promise<ViewerServiceModule> = () =>
    import("../../services/viewer-followed-channels.service") as unknown as Promise<ViewerServiceModule>
): void {
  try {
    viewerServiceLoader()
      .then((viewerService) => {
        viewerService
          .getFollowedChannels(viewerId)
          .catch((err: unknown) => logger.error("Auth", "Cache warmup failed after login", err));
      })
      .catch((err: unknown) => logger.error("Auth", "Cache warmup failed after login", err));
  } catch (err) {
    logger.error("Auth", "Cache warmup failed after login", err);
  }
}

export function reinitializeChatServiceAfterLogin(
  chatServiceLoader: () => Promise<ChatServiceModule> = () =>
    import("../../services/twitch-chat.service")
): void {
  try {
    chatServiceLoader()
      .then((chatService) => {
        chatService.twurpleChatService
          .initialize()
          .catch((err: unknown) =>
            logger.error("Auth", "Chat service reinit failed after login", err)
          );
      })
      .catch((err: unknown) => logger.error("Auth", "Chat service reinit failed after login", err));
  } catch (err) {
    logger.error("Auth", "Chat service reinit failed after login", err);
  }
}

// 交換 token 成功後登入失敗（fetchTwitchUser、upsert、
// token tx 任一步），新核發的 access/refresh 沒存 DB 也沒撤銷，在 Twitch
// 端仍有效。tx commit 前失敗就背景撤銷；撤銷前查現存 token 列濾掉同值
// （refresh 可能沿用同值，誤撤會弄壞仍在用的舊 token）。
// streamer 未知（fetchTwitchUser 失敗）或查詢失敗時只撤 access
// （每次交換核發新 access；refresh 同值風險無法排除故不撤）。
interface LoginTokenState {
  persisted: boolean;
  twitchUserId: string | null;
}

async function revokeFailedLoginTokens(
  tokenData: Awaited<ReturnType<typeof exchangeCodeForToken>>,
  twitchUserId: string | null
): Promise<void> {
  const candidates = [tokenData.access_token, tokenData.refresh_token].filter(
    (value): value is string => typeof value === "string" && value.length > 0
  );
  if (!twitchUserId) {
    await revokeTwitchTokensBestEffort([encryptToken(tokenData.access_token)]);
    return;
  }
  let existingValues: Set<string>;
  try {
    const [streamer, viewer] = await Promise.all([
      prisma.streamer.findUnique({ where: { twitchUserId }, select: { id: true } }),
      prisma.viewer.findUnique({ where: { twitchUserId }, select: { id: true } }),
    ]);
    const rows = await prisma.twitchToken.findMany({
      where: {
        OR: [
          ...(streamer ? [{ streamerId: streamer.id }] : []),
          ...(viewer ? [{ viewerId: viewer.id }] : []),
        ],
      },
      select: { accessToken: true, refreshToken: true },
    });
    existingValues = new Set(
      rows.flatMap((row) =>
        [row.accessToken, row.refreshToken]
          .filter((value): value is string => typeof value === "string")
          .flatMap((encrypted) => {
            try {
              return [decryptToken(encrypted)];
            } catch {
              return [];
            }
          })
      )
    );
  } catch (err) {
    logger.warn("Auth", "Failed to load existing tokens before revoking failed-login tokens:", err);
    await revokeTwitchTokensBestEffort([encryptToken(tokenData.access_token)]);
    return;
  }
  const toRevoke = candidates.filter((value) => !existingValues.has(value));
  if (toRevoke.length > 0) {
    await revokeTwitchTokensBestEffort(toRevoke.map((value) => encryptToken(value)));
  }
}

/**
 * 處理 Twitch OAuth callback
 * - 交換 code 為 access token
 * - 取得使用者資訊
 * - 建立/更新 Streamer 和 Channel 記錄
 * - 儲存 access token
 * - 回傳 JWT token
 */
export async function handleStreamerTwitchCallback(
  code: string,
  redirectUri?: string
): Promise<{
  streamer: Streamer;
  accessToken: string;
  refreshToken: string;
}> {
  const startTime = Date.now();

  // 1. 交換 code 為 access token
  // 使用前端傳來的 redirectUri（Twitch 要求必須與授權時相同）
  // 如果沒傳則使用後端預設值（向後相容直接後端 callback 的流程）
  const oauthDeadlineAt = Date.now() + LOGIN_OAUTH_DEADLINE_MS;
  const tokenData = await exchangeCodeForToken(code, {
    redirectUri: redirectUri || env.twitchRedirectUri,
    deadlineAt: oauthDeadlineAt,
  });

  const loginTokenState: LoginTokenState = { persisted: false, twitchUserId: null };
  try {
    return await completeStreamerLogin(tokenData, startTime, loginTokenState, oauthDeadlineAt);
  } catch (error) {
    // tx 未 commit 就失敗，背景撤銷新 token，不蓋原錯誤
    if (!loginTokenState.persisted) {
      void revokeFailedLoginTokens(tokenData, loginTokenState.twitchUserId).catch((err) => {
        logger.warn("Auth", "Failed to revoke tokens after failed login:", err);
      });
    }
    throw error;
  }
}

// 以下兩個 helper 由 completeStreamerLogin 原樣抽出（行數豁免拆分），
// 呼叫點位置與時序不變。
function revokeReplacedTokensIfDifferent(
  replacedEncryptedTokens: string[],
  tokenData: Awaited<ReturnType<typeof exchangeCodeForToken>>
): void {
  // commit 後背景撤銷被取代的舊 token，不擋登入。
  // RETURNING 只保證列不同、不保證值不同：Twitch refresh token 可能
  // 沿用同值，撤銷前先解密濾掉與新 access/refresh 明文相同者；
  // 解密失敗無法確認不同值，保守不撤，但要記 warn 分辨密文損壞
  // 與金鑰指紋未知（缺前任金鑰或金鑰設錯），不可靜默跳過。
  if (replacedEncryptedTokens.length > 0) {
    const newTokenValues = new Set(
      [tokenData.access_token, tokenData.refresh_token].filter(
        (value): value is string => typeof value === "string" && value.length > 0
      )
    );
    let undecryptableKnownKey = 0;
    let undecryptableUnknownKey = 0;
    const tokensToRevoke = replacedEncryptedTokens.filter((encrypted) => {
      try {
        return !newTokenValues.has(decryptToken(encrypted));
      } catch {
        if (isCiphertextKeyKnown(encrypted)) {
          undecryptableKnownKey += 1;
        } else {
          undecryptableUnknownKey += 1;
        }
        return false;
      }
    });
    if (undecryptableKnownKey + undecryptableUnknownKey > 0) {
      logger.warn(
        "Auth",
        `Replaced token cannot be decrypted, skipping revoke (corrupt=${undecryptableKnownKey}, unknownKey=${undecryptableUnknownKey})`
      );
    }
    if (tokensToRevoke.length > 0) {
      void revokeTwitchTokensBestEffort(tokensToRevoke).catch((err) => {
        logger.warn("Auth", "Failed to revoke replaced Twitch tokens on login:", err);
      });
    }
  }
}

function schedulePostLoginTasks(viewerId: string, accessTokenValue: string): void {
  // 立即預熱快取（不阻塞登入回應）
  // 這樣當前端請求 /api/viewer/channels 時，快取已經準備好了
  if (process.env.NODE_ENV !== "test") {
    setImmediate(() => {
      warmupFollowedChannelsCache(viewerId);
    });
  }

  // 延遲執行後台任務，避免阻塞登入回應或讓回應被代理逾時切斷
  setTimeout(() => {
    // 非同步觸發追蹤名單同步（不阻塞登入流程）
    triggerFollowSyncForUser(viewerId, accessTokenValue).catch((err: unknown) =>
      logger.error("Auth", "Follow sync failed after login", err)
    );

    // 非同步觸發聊天室服務重新初始化（不阻塞登入流程）
    if (process.env.NODE_ENV !== "test") {
      reinitializeChatServiceAfterLogin();
    }
  }, 30000); // 延遲 30 秒，避開 Dashboard 初次載入高峰，讓登入回應先完成
}

// 實際 scope 含清單以外項目時記 warn 抓前後端漂移；已存 token 在
// 重新登入前仍保有舊 scope，refresh 不會縮減。
function warnExtraScopes(grantedScopes: string[]): void {
  const extraScopes = grantedScopes.filter((scope) => !TWITCH_LOGIN_SCOPES.includes(scope));
  if (extraScopes.length > 0) {
    logger.warn(
      "Auth",
      `Twitch 授權回應含 TWITCH_LOGIN_SCOPES 以外的 scope：${extraScopes.join(", ")}`
    );
  }
}

// 登入落庫後撤銷被取代/未落庫的 token。保留舊 token 時新授權 token
// 不落庫，等登入後追蹤同步用完（延遲 30 秒）再撤銷，避免同步中途失效。
function revokeAfterLogin(options: {
  keptExistingToken: boolean;
  keptEncryptedTokens: string[];
  replacedEncryptedTokens: string[];
  encryptedAccess: string;
  encryptedRefresh: string | null;
  tokenData: Awaited<ReturnType<typeof exchangeCodeForToken>>;
}): void {
  if (!options.keptExistingToken) {
    revokeReplacedTokensIfDifferent(options.replacedEncryptedTokens, options.tokenData);
    return;
  }
  // 同值保護：新舊 token 值可能相同（refresh 沿用同值），撤銷前
  // 濾掉與保留列明文相同者，否則會撤掉剛保留的 token；任一保留值
  // 解密失敗無法確認不同值，保守全不撤。
  let keptValues: Set<string>;
  try {
    keptValues = new Set(options.keptEncryptedTokens.map((encrypted) => decryptToken(encrypted)));
  } catch {
    logger.warn("Auth", "Kept token decrypt failed; skipping superseded token revoke");
    return;
  }
  const newEncrypted = [
    options.encryptedAccess,
    ...(options.encryptedRefresh ? [options.encryptedRefresh] : []),
  ].filter((encrypted) => {
    try {
      return !keptValues.has(decryptToken(encrypted));
    } catch {
      return false;
    }
  });
  if (newEncrypted.length === 0) return;
  setTimeout(() => {
    void revokeTwitchTokensBestEffort(newEncrypted).catch((err) => {
      logger.warn("Auth", "Failed to revoke superseded login token:", err);
    });
  }, 60_000).unref?.();
  logger.info("Auth", "Login kept existing token with broader scopes (no downgrade)");
}

function signLoginTokens(options: {
  streamerRecord: {
    id: string;
    twitchUserId: string;
    displayName: string;
    avatarUrl: string | null;
  };
  channelUrl: string;
  viewerId: string;
  consentedAt: Date | null;
  consentVersion: number | null;
  tokenVersion: number;
  refreshFamilyId: string;
}): { streamer: Streamer; accessToken: string; refreshToken: string } {
  const streamer: Streamer = {
    id: options.streamerRecord.id,
    twitchUserId: options.streamerRecord.twitchUserId,
    displayName: options.streamerRecord.displayName,
    avatarUrl: options.streamerRecord.avatarUrl || "",
    channelUrl: options.channelUrl,
  };
  const jwtPayload: Omit<JWTPayload, "tokenType"> = {
    streamerId: streamer.id,
    viewerId: options.viewerId,
    twitchUserId: streamer.twitchUserId,
    displayName: streamer.displayName,
    avatarUrl: streamer.avatarUrl,
    channelUrl: streamer.channelUrl,
    // 保持 role 為 streamer，但在 middleware 允許其存取 viewer 資源
    role: "streamer",
    consentedAt: options.consentedAt?.toISOString() ?? null,
    consentVersion: options.consentVersion,
    tokenVersion: options.tokenVersion,
  };
  return {
    streamer,
    accessToken: signAccessToken(jwtPayload),
    refreshToken: signRefreshToken({ ...jwtPayload, fid: options.refreshFamilyId, gen: 0 }),
  };
}

// 非阻塞 Channel upsert，避免被 update-live-status Job 寫入鎖阻塞
function scheduleChannelUpsert(payload: ChannelUpsertPayload): void {
  setImmediate(() => {
    void upsertChannelWithCompensation(payload);
  });
}

// 登入不降級判定：新授權是舊 token 真子集時保留舊列（實況主用
// 預設觀眾登入不靜默失去收益/設定權限；bot 釘選帳號缺 chat:read
// 時保留，聊天監聽不斷）。例外是舊列確定已死或 refresh 解不開：
// 留著也救不回權限，改用本次新 token，之後以實況主或 bot 模式
// 重新授權恢復。存活探測在交易前完成（交易內不打 HTTP 持鎖），
// 本函式重讀列為權威：scope 判定、refresh 解密檢查，以及探測
// dead 判定綁同一列同一 refresh 明文才套用（世代認明文，
// 重加密只換密文不算換世代；探測後列已被刷新旋轉或換新列時
// 不套用舊判定）。access 解不開但 refresh 解得開仍保留，
// 之後刷新會重寫 access。保留時回傳舊列加密值，供延遲撤銷新
// token 前做同值比對。
async function checkKeepExistingToken(
  tx: Prisma.TransactionClient,
  streamerId: string,
  grantedScopes: string[],
  probe: TokenLivenessProbe | null
): Promise<{ kept: boolean; keptEncryptedTokens: string[] }> {
  const existingTokens = await tx.twitchToken.findMany({
    where: {
      streamerId,
      ownerType: AccountType.STREAMER,
      status: TokenStatus.ACTIVE,
      refreshToken: { not: null },
    },
    select: { id: true, scopes: true, accessToken: true, refreshToken: true },
    orderBy: { updatedAt: "desc" },
    take: 1,
  });
  const existing = existingTokens[0];
  const scopeKeeps = shouldKeepExistingToken({
    existingScopes: parseStoredScopes(existing?.scopes),
    newScopes: grantedScopes,
    isPinnedBot: readEnv("TWITCH_CHAT_BOT_STREAMER_ID") === streamerId,
  });
  if (!scopeKeeps || !existing || !existing.refreshToken) {
    return { kept: false, keptEncryptedTokens: [] };
  }
  let refreshPlain: string;
  try {
    refreshPlain = decryptToken(existing.refreshToken);
  } catch {
    logger.warn("Auth", "Existing token refresh cannot be decrypted; using new login token");
    return { kept: false, keptEncryptedTokens: [] };
  }
  if (
    probe?.verdict === "dead" &&
    probe.tokenId === existing.id &&
    probe.refreshPlain !== null &&
    probe.refreshPlain === refreshPlain
  ) {
    return { kept: false, keptEncryptedTokens: [] };
  }
  return {
    kept: true,
    keptEncryptedTokens: [existing.accessToken, existing.refreshToken],
  };
}

// 不降級保留前先探測舊 token 是否還活著（交易內不打 HTTP
// 持鎖）。探測永不拋錯、合計有總時限；這裡再兜一層 catch，
// 探測任何失敗都不可讓登入失敗，交易內判定照常進行。
async function probeExistingTokenForLogin(
  streamerId: string,
  grantedScopes: string[],
  twitchUserId: string
): Promise<TokenLivenessProbe | null> {
  return probeKeepCandidateToken({
    streamerId,
    grantedScopes,
    isPinnedBot: readEnv("TWITCH_CHAT_BOT_STREAMER_ID") === streamerId,
    twitchUserId,
    budgetMs: LOGIN_TOKEN_PROBE_BUDGET_MS,
  }).catch((error: unknown) => {
    logger.warn("Auth", "Token liveness probe failed; continuing login", {
      message: error instanceof Error ? error.message : "Unknown error",
    });
    return null;
  });
}

async function completeStreamerLogin(
  tokenData: Awaited<ReturnType<typeof exchangeCodeForToken>>,
  startTime: number,
  loginTokenState: LoginTokenState,
  oauthDeadlineAt: number
): Promise<{
  streamer: Streamer;
  accessToken: string;
  refreshToken: string;
}> {
  // 2. 取得 Twitch 使用者資訊
  const user = await fetchTwitchUser(tokenData.access_token, { deadlineAt: oauthDeadlineAt });
  // 登入頭像 host 不在前端白名單時記 warn（只加 log、行為不變）
  warnUnknownImageHost("avatar", user.profile_image_url);
  loginTokenState.twitchUserId = user.id;

  const channelLogin = user.login ?? user.display_name ?? `twitch-${user.id}`;
  const channelUrl = `https://www.twitch.tv/${channelLogin}`;

  // 3. 併發執行資料庫操作以減少網路延遲（減少序列等待）
  // Step 1: 先建立/更新 Streamer 和 Viewer（可以併發執行）
  // 不再寫入 Streamer.email（不請求 user:read:email，email 從未使用）；
  // 既有資料由 migration 20261212000000_clear_streamer_email 清成 null。
  const [streamerRecord, viewerRecord] = await Promise.all([
    prisma.streamer.upsert({
      where: { twitchUserId: user.id },
      update: omitUndefined<Prisma.StreamerUpdateInput>({
        displayName: user.display_name,
        avatarUrl: user.profile_image_url,
      }),
      create: omitUndefined<Prisma.StreamerCreateInput>({
        twitchUserId: user.id,
        displayName: user.display_name,
        avatarUrl: user.profile_image_url,
      }),
    }),
    prisma.viewer.upsert({
      where: { twitchUserId: user.id },
      // 不要每次登入覆寫 consentedAt，保留首次同意時間（稽核語意）；
      // 僅 login 回滾模式下，既有列 consentedAt 為 null 時在下方補寫。
      update: omitUndefined<Prisma.ViewerUpdateInput>({
        displayName: user.display_name,
        avatarUrl: user.profile_image_url,
      }),
      create: omitUndefined<Prisma.ViewerCreateInput>({
        twitchUserId: user.id,
        displayName: user.display_name,
        avatarUrl: user.profile_image_url,
        // 預設 explicit：登入不寫同意，等橫幅接受全部、自訂確認
        // 或同意頁主動接受才寫。login 僅緊急回滾用。
        ...(readEnv("CONSENT_MODE") === "explicit"
          ? {}
          : { consentedAt: new Date(), consentVersion: 1 }),
      }),
    }),
  ]);

  // consentedAt 補寫搬進下方 token tx 的資格鎖之後，
  // 避免刪帳 commit 後把 consentedAt 寫回匿名列（刪帳刻意清成 null）。

  // 登入 log 不帶使用者名稱（觀眾也走這裡），只留內部 id
  // info log 連內部 viewer id 也不帶（每次登入一筆＝行為時間軸），只記事件
  logger.info("Auth", "Processing unified login: viewer record upserted");

  // 訊息入口對未註冊者寫 null sentinel（存活 10 分鐘）並直接丟棄訊息；
  // 登入完成後刪掉 lookup 快取，新註冊者的訊息不用等 sentinel 過期。
  // 直接刪 key（格式集中在 constants.CacheKeys.viewerLookup），
  // 不 import repository 以免循環依賴。
  // lookup 失效移到 tx commit 後（見下方），
  // consentedAt 補寫前刪會讓並行訊息把 null sentinel 寫回存活 10 分鐘

  // 4. Token 處理：簡化流程，先刪除舊 token 再建立新的（減少查詢）

  const encryptedAccess = encryptToken(tokenData.access_token);
  const encryptedRefresh = tokenData.refresh_token ? encryptToken(tokenData.refresh_token) : null;

  const expiresAt = tokenData.expires_in
    ? new Date(Date.now() + tokenData.expires_in * 1000)
    : null;

  // 實際授權 scope；回應沒帶時只認 viewer 最小集，不假造授權紀錄
  // （升級提示會引導重新授權，勝過存全集讓功能以為有權限）。
  const grantedScopes = tokenData.scope ?? [...TWITCH_VIEWER_SCOPES];
  warnExtraScopes(grantedScopes);

  const livenessProbe = await probeExistingTokenForLogin(streamerRecord.id, grantedScopes, user.id);

  // token 寫入改互動式 tx，先 FOR SHARE 鎖 viewer 再鎖
  // streamer（順序比照刪帳 tx，避免死鎖）。刪帳先走時資格檢查等它 commit
  // 後讀到匿名化而失敗登入，不再把未撤銷的 active token 留在匿名列上被
  // 持續刷新；本 tx 先走時刪帳等它 commit 後再刪掉這筆 token 並撤銷。
  // consentedAt 補寫也在同一把鎖下完成。
  // 舊 token 列刪除時 RETURNING 取回加密值，tx commit 後
  // 向 Twitch 撤銷；只刪列不撤銷，舊 refresh token 對 Twitch 仍有效。
  let replacedEncryptedTokens: string[] = [];
  let keptExistingToken = false;
  let keptEncryptedTokens: string[] = [];
  // family 與 token 同 tx 建立，避免 token 已存、session
  // 卻沒建成而簽出無法換發的 refresh token。
  let refreshFamilyId = "";
  await prisma.$transaction(
    async (tx) => {
      // 資格鎖是 FOR SHARE 不互斥，兩個登入 tx 並行會
      // 各留一筆 active token、被取代者不撤銷。tx 一開始先取 per-streamer
      // advisory lock 序列化登入，後到者的 DELETE 才看得到先到者的列。
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`login-token:${streamerRecord.id}`}))`;
      const viewerEligible = await lockViewerEligible(tx, viewerRecord.id);
      const streamerEligible = viewerEligible
        ? await lockFollowOwnerEligible(tx, streamerRecord.id, "streamer")
        : false;
      if (!viewerEligible || !streamerEligible) {
        throw new LoginAccountStateError();
      }

      // explicit 模式不補寫；切回 login 後下次登入會補寫，
      // 等於把未同意者記成已同意——login 僅緊急回滾（見
      // docs/technical/pending-decisions.md 已定案節）。
      if (!viewerRecord.consentedAt && readEnv("CONSENT_MODE") !== "explicit") {
        const consentedAt = new Date();
        await tx.viewer.update({
          where: { id: viewerRecord.id },
          data: { consentedAt, consentVersion: viewerRecord.consentVersion ?? 1 },
        });
        viewerRecord.consentedAt = consentedAt;
        viewerRecord.consentVersion = viewerRecord.consentVersion ?? 1;
      }

      ({ kept: keptExistingToken, keptEncryptedTokens } = await checkKeepExistingToken(
        tx,
        streamerRecord.id,
        grantedScopes,
        livenessProbe
      ));
      if (!keptExistingToken) {
        // 刪除該 streamer 的所有舊 token 並取回加密值供 commit 後撤銷
        const replacedRows = await tx.$queryRaw<
          Array<Pick<TwitchToken, "accessToken" | "refreshToken">>
        >(
          Prisma.sql`DELETE FROM "twitch_tokens" WHERE "streamerId" = ${streamerRecord.id} AND "ownerType" = 'streamer' RETURNING "accessToken", "refreshToken"`
        );
        replacedEncryptedTokens = replacedRows.flatMap((row) => [
          row.accessToken,
          ...(row.refreshToken ? [row.refreshToken] : []),
        ]);
        // 建立新 token，存實際授權 scope（見 grantedScopes）
        await tx.twitchToken.create({
          data: {
            ownerType: AccountType.STREAMER,
            streamerId: streamerRecord.id,
            viewerId: viewerRecord.id,
            accessToken: encryptedAccess,
            refreshToken: encryptedRefresh,
            expiresAt,
            status: TokenStatus.ACTIVE,
            failureCount: 0,
            scopes: JSON.stringify(grantedScopes),
          },
        });
      }
      refreshFamilyId = await createRefreshTokenFamily(tx, viewerRecord.id);
    },
    { maxWait: 6000, timeout: 15000 }
  );

  loginTokenState.persisted = true;

  cacheManager.delete(CacheKeys.viewerLookup(user.id));

  revokeAfterLogin({
    keptExistingToken,
    keptEncryptedTokens,
    replacedEncryptedTokens,
    encryptedAccess,
    encryptedRefresh,
    tokenData,
  });

  const { streamer, accessToken, refreshToken } = signLoginTokens({
    streamerRecord,
    channelUrl,
    viewerId: viewerRecord.id,
    consentedAt: viewerRecord.consentedAt,
    consentVersion: viewerRecord.consentVersion,
    tokenVersion: viewerRecord.tokenVersion,
    refreshFamilyId,
  });

  const totalTime = Date.now() - startTime;
  logger.info("Auth", `OAuth callback completed in ${totalTime}ms`);

  scheduleChannelUpsert({
    streamerId: streamerRecord.id,
    twitchChannelId: user.id,
    channelName: channelLogin,
    channelUrl,
  });

  schedulePostLoginTasks(viewerRecord.id, tokenData.access_token);

  return { streamer, accessToken, refreshToken };
}

// (handleViewerTwitchCallback removed)
