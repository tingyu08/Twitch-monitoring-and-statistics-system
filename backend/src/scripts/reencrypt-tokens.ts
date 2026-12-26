/**
 * 把 twitch_tokens 存量密文重加密到現行金鑰。
 *
 * 金鑰輪換流程（見 utils/crypto.utils.ts 檔頭）：
 * 1. VIEWER_TOKEN_ENCRYPTION_KEY=新金鑰、
 *    VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS=舊金鑰，重建容器。
 * 2. 本腳本 --apply 重加密存量，再 dry-run 確認殘留為 0。
 * 3. 移除 PREVIOUS，重建容器。
 *
 * 預設 dry-run 只報計數（仍實際解密驗證可解性），--apply 才寫入。
 * 任一欄解不開整列跳過並計失敗；有失敗或仍有殘留時 exit code 非 0，
 * 方便部署腳本判斷。更新帶舊值條件，併發寫入不被覆蓋；不動 updatedAt。
 * 全程不印 token 或密文。
 *
 * 本機：npx ts-node src/scripts/reencrypt-tokens.ts [--apply]
 * 正式容器：node backend/dist/scripts/reencrypt-tokens.js [--apply]
 */
import {
  decryptToken,
  encryptToken,
  isEncryptedWithCurrentKey,
  parseCiphertextFingerprint,
} from "../utils/crypto.utils";
import type { TwitchToken } from "@prisma/client";

export type TokenCiphertextRow = Pick<TwitchToken, "id" | "accessToken" | "refreshToken">;

export interface ReencryptClient {
  findBatch(afterId: string, limit: number): Promise<TokenCiphertextRow[]>;
  /** 帶舊值條件更新，回傳實際更新列數（0 = 併發已被改動）。 */
  updateRow(
    row: TokenCiphertextRow,
    newAccessToken: string,
    newRefreshToken: string | null
  ): Promise<number>;
}

export interface ReencryptSummary {
  scanned: number;
  alreadyCurrent: number;
  /** dry-run = 待重加密；apply = 已重加密 */
  reencrypted: number;
  /** apply 時因併發改動跳過 */
  concurrentSkipped: number;
  failed: number;
  /** 依密文指紋分佈（"legacy" = 無版本前綴的舊格式） */
  fingerprintCounts: Record<string, number>;
}

export async function reencryptTokens(
  client: ReencryptClient,
  options: { apply: boolean; batchSize?: number }
): Promise<ReencryptSummary> {
  const batchSize = options.batchSize ?? 200;
  const summary: ReencryptSummary = {
    scanned: 0,
    alreadyCurrent: 0,
    reencrypted: 0,
    concurrentSkipped: 0,
    failed: 0,
    fingerprintCounts: {},
  };

  let afterId = "";
  for (;;) {
    const rows = await client.findBatch(afterId, batchSize);
    if (rows.length === 0) {
      break;
    }
    for (const row of rows) {
      afterId = row.id;
      summary.scanned += 1;
      for (const value of [row.accessToken, row.refreshToken]) {
        if (value === null) continue;
        const fingerprint = parseCiphertextFingerprint(value) ?? "legacy";
        summary.fingerprintCounts[fingerprint] = (summary.fingerprintCounts[fingerprint] ?? 0) + 1;
      }

      const accessNeeds = !isEncryptedWithCurrentKey(row.accessToken);
      const refreshNeeds =
        row.refreshToken !== null && !isEncryptedWithCurrentKey(row.refreshToken);
      if (!accessNeeds && !refreshNeeds) {
        summary.alreadyCurrent += 1;
        continue;
      }

      let newAccessToken = row.accessToken;
      let newRefreshToken = row.refreshToken;
      try {
        if (accessNeeds) {
          newAccessToken = encryptToken(decryptToken(row.accessToken));
        }
        if (refreshNeeds && row.refreshToken !== null) {
          newRefreshToken = encryptToken(decryptToken(row.refreshToken));
        }
      } catch {
        // 任一欄解不開整列跳過，不寫入半套結果
        summary.failed += 1;
        continue;
      }

      if (!options.apply) {
        summary.reencrypted += 1;
        continue;
      }
      const updated = await client.updateRow(row, newAccessToken, newRefreshToken);
      if (updated === 1) {
        summary.reencrypted += 1;
      } else {
        summary.concurrentSkipped += 1;
      }
    }
    if (rows.length < batchSize) {
      break;
    }
  }
  return summary;
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const { prisma } = await import("../db/prisma");
  const client: ReencryptClient = {
    findBatch: (afterId, limit) =>
      prisma.$queryRaw<TokenCiphertextRow[]>`
        SELECT "id", "accessToken", "refreshToken" FROM "twitch_tokens"
        WHERE "id" > ${afterId} ORDER BY "id" ASC LIMIT ${limit}`,
    updateRow: (row, newAccessToken, newRefreshToken) =>
      prisma.$executeRaw`
        UPDATE "twitch_tokens"
        SET "accessToken" = ${newAccessToken}, "refreshToken" = ${newRefreshToken}
        WHERE "id" = ${row.id}
          AND "accessToken" = ${row.accessToken}
          AND "refreshToken" IS NOT DISTINCT FROM ${row.refreshToken}`,
  };

  try {
    console.log(`[REencrypt] 模式：${apply ? "apply（實際寫入）" : "dry-run（只報計數）"}`);
    const summary = await reencryptTokens(client, { apply });
    console.log(
      `[REencrypt] 掃描 ${summary.scanned} 列，已是現行金鑰 ${summary.alreadyCurrent} 列`
    );
    console.log(
      `[REencrypt] ${apply ? "已重加密" : "待重加密"} ${summary.reencrypted} 列，` +
        `併發跳過 ${summary.concurrentSkipped} 列，解密失敗 ${summary.failed} 列`
    );
    console.log(`[REencrypt] 密文指紋分佈：${JSON.stringify(summary.fingerprintCounts)}`);
    const residual = apply ? summary.concurrentSkipped : summary.reencrypted;
    if (summary.failed > 0 || residual > 0) {
      console.error(
        "[REencrypt] 仍有殘留或失敗列；確認 PREVIOUS 金鑰設定正確後重跑，勿移除 PREVIOUS。"
      );
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("[REencrypt] 執行失敗：", error instanceof Error ? error.name : "UnknownError");
    process.exitCode = 1;
  });
}
