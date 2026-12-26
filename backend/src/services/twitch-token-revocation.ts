/**
 * Twitch Token 撤銷（共用模組）
 *
 * 盡力向 Twitch 撤銷 token（best-effort，失敗不擋呼叫端）。
 * 第 2 輪審查 M1：登出也要撤銷 Twitch 端 token（不只刪 DB 列），否則
 * Twitch 刷新 token（confidential client 不過期）殘留在備份等處仍可用。
 * 與帳號刪除共用：原本在 account-deletion.service.ts 的同名函式移過來。
 *
 * 注意：DB 裡的 token 列由呼叫端自行刪除，這裡只讓 Twitch 端的 token 失效。
 * 第 6 輪審查 GE：呼叫端同時傳 access 與 refresh token 逐一撤銷。
 * access token 約 4 小時過期，過期 token 撤銷回 400 且 refresh token
 * （confidential client 不過期）仍有效；撤銷 refresh token 才能真正斷開。
 * 函式本身不會 reject（每筆 token 各包 try/catch，clientId 缺失時直接 return）。
 */
import { logger } from "../utils/logger";
import { readEnv } from "../config/env-schema";
import { prisma } from "../db/prisma";
import { decryptToken, encryptToken } from "../utils/crypto.utils";

export async function revokeTwitchTokensBestEffort(encryptedAccessTokens: string[]): Promise<void> {
  const clientId = readEnv("TWITCH_CLIENT_ID");
  if (!clientId) {
    logger.warn("TwitchTokenRevocation", "TWITCH_CLIENT_ID 未設定，跳過 Twitch 端 token 撤銷");
    return;
  }

  for (const encrypted of encryptedAccessTokens) {
    try {
      const accessToken = decryptToken(encrypted);
      const response = await fetch("https://id.twitch.tv/oauth2/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, token: accessToken }),
        // 第 2 輪審查 M1：fetch 沒有逾時，Twitch 端卡住時呼叫端會一直掛著。
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        logger.warn(
          "TwitchTokenRevocation",
          `Twitch token 撤銷失敗（HTTP ${response.status}），繼續執行`
        );
      }
    } catch (error) {
      // 撤銷失敗不擋呼叫端：DB 列刪除後 app 內已無法使用該 token
      logger.warn("TwitchTokenRevocation", "Twitch token 撤銷失敗，繼續執行", error);
    }
  }
}

// 第 6 輪審查 GK：刷新寫回時列已被登出/刪帳刪除，新 token 無人撤銷。
// 寫回失敗（P2025/count=0）的呼叫端用明文新 token 立即撤銷。
export async function revokePlainTokensBestEffort(
  accessToken: string,
  refreshToken?: string | null
): Promise<void> {
  const tokens = [encryptToken(accessToken)];
  if (refreshToken) tokens.push(encryptToken(refreshToken));
  await revokeTwitchTokensBestEffort(tokens);
}

export interface TokenOwnerRef {
  streamerId?: string | null;
  viewerId?: string | null;
  /** 呼叫端只有 Twitch user id 時（helix follow-sync），由此反查擁有者列。 */
  twitchUserId?: string | null;
}

// 第 6 輪審查 WZ：擁有者反查與現存 token 值收集自
// revokeRefreshedTokensAfterRowDeleted 抽出（純搬移）。兩者都必須在
// 呼叫端原 try 內 await：查詢/解密失敗要拋回原 catch 只撤 access，
// 不可逐列 catch 跳過解密失敗（可能誤撤新登入列仍在用的 refresh）。
async function resolveTokenOwnerIds(
  owner: TokenOwnerRef | null
): Promise<{ streamerId: string | null; viewerId: string | null }> {
  let streamerId = owner?.streamerId ?? null;
  let viewerId = owner?.viewerId ?? null;
  if (!streamerId && !viewerId && owner?.twitchUserId) {
    const [streamer, viewer] = await Promise.all([
      prisma.streamer.findUnique({
        where: { twitchUserId: owner.twitchUserId },
        select: { id: true },
      }),
      prisma.viewer.findUnique({
        where: { twitchUserId: owner.twitchUserId },
        select: { id: true },
      }),
    ]);
    streamerId = streamer?.id ?? null;
    viewerId = viewer?.id ?? null;
  }
  return { streamerId, viewerId };
}

async function collectExistingTokenValues(
  streamerId: string | null,
  viewerId: string | null
): Promise<Set<string>> {
  const rows = await prisma.twitchToken.findMany({
    where: {
      OR: [...(streamerId ? [{ streamerId }] : []), ...(viewerId ? [{ viewerId }] : [])],
    },
    select: { accessToken: true, refreshToken: true },
  });
  const existingValues = new Set<string>();
  for (const row of rows) {
    for (const encrypted of [row.accessToken, row.refreshToken]) {
      if (typeof encrypted !== "string") continue;
      // 解密失敗無法確認與候選不同值，保守只撤 access
      existingValues.add(decryptToken(encrypted));
    }
  }
  return existingValues;
}

/**
 * 第 6 輪審查 UZ：刷新寫回 count=0（列已被重新登入換掉/登出/刪帳）時
 * 撤銷新 token 前，先查擁有者現存的 token 列濾掉同值（LB 情境：Twitch
 * refresh token 可能沿用同值，新登入列若持有同一個 refresh，誤撤會讓
 * 新列失效、使用者被迫再登入）。擁有者未知、查詢失敗或現存列解密失敗
 * （無法確認不同值）時只撤 access（每次刷新核發新 access，refresh 同值
 * 風險無法排除故不撤），與 LD 的 revokeFailedLoginTokens 同原則。
 * 本函式不 reject。
 */
export async function revokeRefreshedTokensAfterRowDeleted(
  accessToken: string,
  refreshToken: string | null | undefined,
  owner: TokenOwnerRef | null
): Promise<void> {
  const candidates = [accessToken, refreshToken].filter(
    (value): value is string => typeof value === "string" && value.length > 0
  );
  try {
    const { streamerId, viewerId } = await resolveTokenOwnerIds(owner);
    if (!streamerId && !viewerId) {
      await revokePlainTokensBestEffort(accessToken);
      return;
    }
    const existingValues = await collectExistingTokenValues(streamerId, viewerId);
    const toRevoke = candidates.filter((value) => !existingValues.has(value));
    if (toRevoke.length > 0) {
      await revokeTwitchTokensBestEffort(toRevoke.map((value) => encryptToken(value)));
    }
  } catch (error) {
    logger.warn("TwitchTokenRevocation", "查現存 token 列失敗，只撤銷 access token", error);
    await revokePlainTokensBestEffort(accessToken);
  }
}
