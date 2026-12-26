import { randomUUID } from "crypto";
import { Prisma, type RefreshTokenFamily } from "@prisma/client";
import { z } from "zod";

import { parseRawRows } from "../db/raw-rows";

import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { readEnv } from "../config/env-schema";

/**
 * refresh token 輪換與重用偵測。
 *
 * 每次登入建一個 family（refresh_token_families 一列），refresh JWT 帶
 * fid + gen。換發時 generation 原子 +1，舊 token 立刻失效；cookie 外洩者
 * 與本人誰先換發，另一方手上的舊代次就會在寬限外重現而被察覺。
 *
 * 寬限 60 秒：並行分頁同時送同一代次時，先到者輪換、後到者在寬限內
 * 只重簽目前代次（不寫 DB），所有分頁收斂到同一代，哪個 Set-Cookie
 * 最後到都有效。60 秒涵蓋 BFF 中止 + 前端重試（約 22 秒）再加手動 F5。
 *
 * 重用分級（差 1 代且過寬限分不出回應遺失與被盜，前者常見得多）：
 * - 差 1 代過寬限：只刪該 family 回 401（攻擊者 access 最多再活 1 小時）。
 * - 差 2 代以上：正常瀏覽器幾乎不可能，判定外洩，bump tokenVersion
 *   並刪該 viewer 所有 family（全裝置登出，連帶殺 access/extension）。
 * - gen 大於 DB（備份還原等）：只回 401，不懲罰。
 *
 * tokenVersion 在 SQL 內比對，不用 60 秒本機 snapshot：登出後舊 token
 * 不可再觸發重用判定去 bump 掉重新登入的新 session。
 */

export const REFRESH_ROTATION_GRACE_SECONDS = 60;
const REFRESH_FAMILY_TTL_DAYS = 7;

/**
 * session 絕對上限（預設 30 天，2026-12-27 定案）。
 * SESSION_ABSOLUTE_MAX_DAYS 未設 = 30，設 0 = 停用（schema 內轉
 * undefined，無上限、只剩滑動 7 天）；family 自 createdAt 起超過
 * 上限即不可再換發（expiresAt 取兩者較小值，診斷分支同樣擋，
 * 避免正常到期被誤判重用）。family 表新建未回填，啟用當下無人
 * 超齡。定案記錄見 docs/technical/pending-decisions.md。
 * 每次呼叫讀 env（與其他 readEnv 一致）。
 */
function absoluteMaxDays(): number | undefined {
  return readEnv("SESSION_ABSOLUTE_MAX_DAYS");
}

export type RefreshRotationOutcome =
  | { kind: "rotated"; gen: number }
  | { kind: "grace"; gen: number }
  | { kind: "invalid" }
  | {
      kind: "reuse";
      /** true = 已 bump tokenVersion 全裝置撤銷；false = 只刪該 family */
      bumped: boolean;
      generationGap: number;
      secondsSinceRotation: number;
      twitchUserId: string;
    };

const familyDiagnosticRowSchema = z.object({
  viewerId: z.string(),
  generation: z.number(),
  createdAt: z.date(),
  rotatedAt: z.date(),
  expiresAt: z.date(),
  dbNow: z.date(),
  tokenVersion: z.number(),
  isAnonymized: z.boolean(),
  twitchUserId: z.string(),
});

/**
 * 登入 tx 內建立 family，回傳 fid。順刪該 viewer 已過期的 family，
 * 避免長期累積（全表清理由 data-retention job 負責）。
 * 用 raw SQL：node_modules 為 symlink 共用，Prisma client 未必已依新
 * schema 重新產生；輪換本身也是 raw SQL，寫法一致。
 */
export async function createRefreshTokenFamily(
  tx: Prisma.TransactionClient,
  viewerId: string
): Promise<string> {
  const fid = randomUUID();
  const absDays = absoluteMaxDays();
  await tx.$executeRaw`
    DELETE FROM "refresh_token_families"
    WHERE "viewerId" = ${viewerId} AND "expiresAt" <= now()`;
  await tx.$executeRaw`
    INSERT INTO "refresh_token_families"
      ("id", "viewerId", "generation", "createdAt", "rotatedAt", "expiresAt")
    VALUES (${fid}, ${viewerId}, 0, now(), now(),
            LEAST(now() + make_interval(days => ${REFRESH_FAMILY_TTL_DAYS}),
                  now() + make_interval(days => ${absDays ?? REFRESH_FAMILY_TTL_DAYS})))`;
  return fid;
}

/** 登出 tx 內刪該 viewer 所有 family（tokenVersion 已遞增後呼叫）。 */
export async function deleteRefreshTokenFamilies(
  tx: Prisma.TransactionClient,
  viewerId: string
): Promise<void> {
  await tx.$executeRaw`
    DELETE FROM "refresh_token_families" WHERE "viewerId" = ${viewerId}`;
}

/** data-retention 用：刪全表已過期 family，回傳刪除筆數。 */
export async function deleteExpiredRefreshTokenFamilies(): Promise<number> {
  return prisma.$executeRaw(
    Prisma.sql`DELETE FROM "refresh_token_families" WHERE "expiresAt" <= now()`
  );
}

export async function rotateRefreshTokenFamily(input: {
  fid: string;
  gen: number;
  viewerId: string;
  tokenVersion: number;
}): Promise<RefreshRotationOutcome> {
  const { fid, gen, viewerId, tokenVersion } = input;

  const absDays = absoluteMaxDays();
  const rotated = await prisma.$queryRaw<Array<Pick<RefreshTokenFamily, "generation">>>`
    UPDATE "refresh_token_families" f
    SET "generation" = f."generation" + 1,
        "rotatedAt" = now(),
        "expiresAt" = LEAST(now() + make_interval(days => ${REFRESH_FAMILY_TTL_DAYS}),
                            f."createdAt" + make_interval(days => ${absDays ?? 36500}))
    FROM "viewers" v
    WHERE f."id" = ${fid}
      AND f."viewerId" = ${viewerId}
      AND f."generation" = ${gen}
      AND f."expiresAt" > now()
      ${absDays ? Prisma.sql`AND f."createdAt" > now() - make_interval(days => ${absDays})` : Prisma.empty}
      AND v."id" = f."viewerId"
      AND v."tokenVersion" = ${tokenVersion}
      AND NOT v."isAnonymized"
    RETURNING f."generation"`;
  const rotatedRow = rotated[0];
  if (rotated.length === 1 && rotatedRow) {
    return { kind: "rotated", gen: rotatedRow.generation };
  }

  const rows = parseRawRows(
    "refresh-token-family-diagnostic",
    familyDiagnosticRowSchema,
    await prisma.$queryRaw`
    SELECT f."viewerId", f."generation", f."createdAt", f."rotatedAt", f."expiresAt",
           now() AS "dbNow", v."tokenVersion", v."isAnonymized", v."twitchUserId"
    FROM "refresh_token_families" f
    JOIN "viewers" v ON v."id" = f."viewerId"
    WHERE f."id" = ${fid}`
  );
  const row = rows[0];
  if (
    !row ||
    row.viewerId !== viewerId ||
    row.tokenVersion !== tokenVersion ||
    row.isAnonymized ||
    row.expiresAt.getTime() <= row.dbNow.getTime() ||
    // 絕對上限到期是正常到期，回 invalid 不可落入重用判定
    (absDays !== undefined &&
      row.createdAt.getTime() + absDays * 24 * 60 * 60 * 1000 <= row.dbNow.getTime()) ||
    gen > row.generation
  ) {
    return { kind: "invalid" };
  }

  const generationGap = row.generation - gen;
  if (generationGap < 1) {
    // 代次相符卻沒輪換成功（到期/上限/競態）：正常失效，不是重用
    return { kind: "invalid" };
  }
  const secondsSinceRotation = Math.max(
    0,
    Math.floor((row.dbNow.getTime() - row.rotatedAt.getTime()) / 1000)
  );

  if (generationGap === 1 && secondsSinceRotation <= REFRESH_ROTATION_GRACE_SECONDS) {
    return { kind: "grace", gen: row.generation };
  }

  if (generationGap === 1) {
    // 差 1 代過寬限：只刪該 family。帶 generation 條件防競態下
    // 刪掉剛被合法輪換推進的列。
    await prisma.$executeRaw`
      DELETE FROM "refresh_token_families"
      WHERE "id" = ${fid} AND "generation" = ${row.generation}`;
    logger.warn(
      "Auth",
      `Refresh token reuse suspected (gap=1, ${secondsSinceRotation}s since rotation); family revoked`
    );
    return {
      kind: "reuse",
      bumped: false,
      generationGap,
      secondsSinceRotation,
      twitchUserId: row.twitchUserId,
    };
  }

  // 差 2 代以上：判定外洩。tokenVersion 條件原子遞增，count=0 代表
  // 已被登出/他人 bump 搶先，不再重複懲罰。
  const bumped = await prisma.$transaction(async (tx) => {
    const updated = await tx.viewer.updateMany({
      where: { id: viewerId, tokenVersion },
      data: { tokenVersion: { increment: 1 } },
    });
    if (updated.count === 0) {
      return false;
    }
    await deleteRefreshTokenFamilies(tx, viewerId);
    return true;
  });
  logger.warn(
    "Auth",
    `Refresh token reuse detected (gap=${generationGap}, ${secondsSinceRotation}s since rotation); ` +
      (bumped ? "tokenVersion bumped, all sessions revoked" : "already revoked")
  );
  return {
    kind: "reuse",
    bumped,
    generationGap,
    secondsSinceRotation,
    twitchUserId: row.twitchUserId,
  };
}
