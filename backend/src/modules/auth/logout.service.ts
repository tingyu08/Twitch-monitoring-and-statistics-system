/**
 * Logout Service（ZS / ARC-1 殘餘）
 * 登出交易邏輯自 auth.routes 的 logoutHandler 移出，比照 WG 把心跳/
 * 清訊息/CSV 抽到 modules/* service 的先例。只做 DB 交易，不清 cookie、
 * 不斷 socket、不撤銷 Twitch token——呼叫端義務：
 * - commit 後、回應前：失效 viewer auth snapshot 並斷開 viewer socket
 *   （僅 updatedTwitchUserId 非 null 時，條件由呼叫端判斷）；
 * - 回應後：以 encryptedTokens 撤銷 Twitch token（best-effort）。
 * 交易失敗原樣 throw、不記 log，由呼叫端回 500 且不清 cookie 供重試。
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { deleteRefreshTokenFamilies } from "../../services/refresh-token-family.service";

export interface LogoutTransactionInput {
  // key 必填（值可 undefined）：漏傳 tokenVersion 若能編譯，登出會回 200
  // 卻什麼都沒撤銷，比照 viewer-privacy.service 的 AuditContext 寫法。
  viewerId: string | undefined;
  streamerId: string | undefined;
  tokenVersion: number | undefined;
}

export interface LogoutTransactionResult {
  encryptedTokens: string[];
  updatedTwitchUserId: string | null;
}

export async function runLogoutTransaction(
  input: LogoutTransactionInput
): Promise<LogoutTransactionResult> {
  const { viewerId, streamerId, tokenVersion } = input;
  let encryptedTokens: string[] = [];
  let updatedTwitchUserId: string | null = null;

  // 第 6 輪審查 AY：token 列刪除與 tokenVersion 遞增必須同一個 tx。
  // 全有全無下，proxy 重試拿到 401（tokenVersion 已不符）就代表後端
  // 已撤銷；tx 失敗回 500 且不先清 cookie，refresh cookie 還能重試。
  // token 刪除不依 role 分支，viewerId/streamerId 任一命中都刪。
  await prisma.$transaction(async (tx) => {
    // 第 6 輪審查 GA：鎖順序比照刪帳/登入 tx（viewer 列先、token 後），
    // 原順序相反，登出與刪帳/登入交錯會死鎖（刪帳被中止延後一天）
    if (viewerId) {
      // TY：resolveLogoutUser 保證有 viewerId 的 token 必帶 tokenVersion
      // （無版本視為不符），舊 fallback 分支正式環境到不了、且無條件遞增
      // 會誤撤銷重新登入的新 token，移除；防禦性缺版本時不刪 token 直接返回。
      // ZS：guard 必須留在 tx 內——提前到 tx 外，DB 掛掉時缺版本登出會從
      // 「500、保留 cookie」變「200、清 cookie」；且 schema 未開
      // strictUndefinedChecks，where 帶 tokenVersion: undefined 會丟掉版本
      // 條件變無條件遞增，這個 guard 是正確性需求不只是防禦。
      if (typeof tokenVersion !== "number") {
        return;
      }
      // TI：版本條件原子遞增；count=0 代表已撤銷/已重新登入，不刪新 token。
      // ZS：updateMany 必須是 tx 第一句——先鎖 viewer 列，登入 tx（先 token
      // 後 family）與本 tx（viewer → family → twitch_tokens）才不死鎖。
      const updated = await tx.viewer.updateMany({
        where: { id: viewerId, tokenVersion },
        data: { tokenVersion: { increment: 1 } },
      });
      if (updated.count === 0) {
        return;
      }
      const viewer = await tx.viewer.findUnique({
        where: { id: viewerId },
        select: { twitchUserId: true },
      });
      updatedTwitchUserId = viewer?.twitchUserId ?? null;
      // WF（SEC-2）：bump 成功才刪 family；count=0 已在上方 return，
      // 不可刪掉重新登入新 session 的 family。
      await deleteRefreshTokenFamilies(tx, viewerId);
    }

    if (viewerId && streamerId) {
      const rows = await tx.$queryRaw<Array<{ accessToken: string; refreshToken: string | null }>>(
        Prisma.sql`DELETE FROM "twitch_tokens" WHERE "viewerId" = ${viewerId} OR "streamerId" = ${streamerId} RETURNING "accessToken", "refreshToken"`
      );
      encryptedTokens = rows.flatMap((row) => [
        row.accessToken,
        ...(row.refreshToken ? [row.refreshToken] : []),
      ]);
    } else if (viewerId) {
      const rows = await tx.$queryRaw<Array<{ accessToken: string; refreshToken: string | null }>>(
        Prisma.sql`DELETE FROM "twitch_tokens" WHERE "viewerId" = ${viewerId} RETURNING "accessToken", "refreshToken"`
      );
      encryptedTokens = rows.flatMap((row) => [
        row.accessToken,
        ...(row.refreshToken ? [row.refreshToken] : []),
      ]);
    } else if (streamerId) {
      const rows = await tx.$queryRaw<Array<{ accessToken: string; refreshToken: string | null }>>(
        Prisma.sql`DELETE FROM "twitch_tokens" WHERE "streamerId" = ${streamerId} RETURNING "accessToken", "refreshToken"`
      );
      encryptedTokens = rows.flatMap((row) => [
        row.accessToken,
        ...(row.refreshToken ? [row.refreshToken] : []),
      ]);
    }
  });

  return { encryptedTokens, updatedTwitchUserId };
}
