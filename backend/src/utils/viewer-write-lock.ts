import { Prisma } from "@prisma/client";

/**
 * viewer 寫入序列化 advisory lock（第 6 輪審查 KT）。
 *
 * 心跳 flush、訊息 flush 與 lifetime 完整重算共用同一把 per-viewer
 * advisory lock：完整重算無條件覆寫 lifetime 列，若與 flush 的 delta
 * 遞增並行，flush 先 commit 的增量會被舊快照算出的值蓋掉。列鎖
 * （FOR UPDATE）擋不住 lifetime 列尚不存在時 flush 先插入的情況，
 * advisory lock 與列存不存在無關。
 *
 * 命名空間沿用心跳 flush 原本的 727001（兩參數版 pg_advisory_xact_lock
 * 的第一個 key），值不可改，否則新舊程式並行部署期間鎖不到同一把。
 * 取鎖順序一律 advisory → viewers FOR SHARE，與心跳 flush 一致；
 * 多 viewer 交易在這裡統一去重並以 code-unit 排序取鎖，避免各呼叫端
 * 排序方式不同（localeCompare）造成死鎖。
 */
export const VIEWER_WRITE_ADVISORY_LOCK_NAMESPACE = 727001;

interface AdvisoryLockTx {
  $executeRaw: (query: Prisma.Sql) => Promise<number>;
}

export async function lockViewerWrites(
  tx: AdvisoryLockTx,
  viewerIds: readonly string[]
): Promise<void> {
  const sorted = Array.from(new Set(viewerIds)).sort();
  if (sorted.length === 0) return;
  // UW：單一語句取全部鎖，取代逐一往返（心跳滿批 200 筆時省 199 次
  // round-trip，期間還佔著連線池一條連線與已取得的鎖）。unnest 依陣列
  // 順序產列、volatile 的 pg_advisory_xact_lock 逐列求值，取鎖順序與
  // JS 端排序後的順序一致，防死鎖性質不變。
  await tx.$executeRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(${VIEWER_WRITE_ADVISORY_LOCK_NAMESPACE}, hashtext(viewer_id))
    FROM unnest(ARRAY[${Prisma.join(sorted.map((id) => Prisma.sql`${id}::text`))}]) AS viewer_id
  `);
}
