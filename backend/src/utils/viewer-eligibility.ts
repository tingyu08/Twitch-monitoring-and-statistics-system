import { Prisma, type Streamer, type Viewer } from "@prisma/client";
import { AccountType, type AccountTypeValue } from "../types/db-values";
import { consentVersionThreshold } from "../config/consent-version";

/**
 * 刪帳匿名化後 twitchUserId 的前綴（viewer 與 streamer 共用）。
 * account-deletion.service 寫入端與各資格檢查共用同一常數，避免兩邊不一致。
 */
export const ANONYMIZED_USER_ID_PREFIX = "DELETED_USER_";

/**
 * 刪帳互斥 invariant 的共用資格檢查：在呼叫端的 transaction 內以
 * FOR SHARE 鎖 viewer 列，與刪帳 tx 第一條 UPDATE viewers 互斥。刪帳先走，
 * 本檢查等它提交後讀到 isAnonymized=true 而回 false；本檢查先走，刪帳等
 * 本 tx 提交後再刪掉新寫入的列。只看 isAnonymized（衍生資料重算語意，
 * 不含 collectionPaused/consent 條件）。viewer 不存在也回 false。
 * 呼叫端 tx 應給足 timeout（先例 maxWait 5000、timeout 15000），FOR SHARE
 * 可能要等一個正在跑的刪帳 tx。
 */
export async function lockViewerEligible(
  tx: Prisma.TransactionClient,
  viewerId: string
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<Pick<Viewer, "id">>>(Prisma.sql`
    SELECT id FROM viewers
    WHERE id = ${viewerId}::text
      AND "isAnonymized" = false
    FOR SHARE
  `);
  return rows.length > 0;
}

/**
 * user_follows 寫入端的資格檢查。viewer 型別鎖 viewers 列
 * 查 isAnonymized；streamer 型別鎖 streamers 列（刪帳 tx 更新其
 * twitchUserId 為匿名 id，unique 欄位拿 FOR UPDATE，與 FOR SHARE 互斥），
 * 檢查 twitchUserId 未被匿名化。streamer 型別不改查 viewers：舊資料不一定
 * 有對應 viewer 列，誤擋合法使用者。
 */
export async function lockFollowOwnerEligible(
  tx: Prisma.TransactionClient,
  userId: string,
  userType: AccountTypeValue,
  options?: { requireCollectionActive?: boolean }
): Promise<boolean> {
  if (userType === AccountType.VIEWER) {
    if (!options?.requireCollectionActive) {
      return lockViewerEligible(tx, userId);
    }
    // 追蹤同步寫入交易內重查暫停與同意狀態（抓取途中暫停或
    // 尚未明確同意也不寫入）。只給 follow-sync 用；登入/彙總等
    // 其他呼叫端不加此條件。
    const rows = await tx.$queryRaw<Array<Pick<Viewer, "id">>>(Prisma.sql`
      SELECT id FROM viewers
      WHERE id = ${userId}::text
        AND "isAnonymized" = false
        AND "collectionPaused" = false
        AND "consentedAt" IS NOT NULL
        AND COALESCE("consentVersion", 1) >= ${consentVersionThreshold()}
      FOR SHARE
    `);
    return rows.length > 0;
  }
  const rows = await tx.$queryRaw<Array<Pick<Streamer, "id">>>(Prisma.sql`
    SELECT id FROM streamers
    WHERE id = ${userId}::text
      AND "twitchUserId" NOT LIKE ${`${ANONYMIZED_USER_ID_PREFIX.replace(/_/g, "\\_")}%`}
    FOR SHARE
  `);
  return rows.length > 0;
}
