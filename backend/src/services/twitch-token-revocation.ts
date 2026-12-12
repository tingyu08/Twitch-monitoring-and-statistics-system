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
import { decryptToken, encryptToken } from "../utils/crypto.utils";

export async function revokeTwitchTokensBestEffort(
  encryptedAccessTokens: string[]
): Promise<void> {
  const clientId = process.env.TWITCH_CLIENT_ID;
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
