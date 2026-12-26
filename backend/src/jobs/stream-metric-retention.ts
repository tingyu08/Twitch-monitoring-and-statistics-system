/**
 * stream_metrics 降採樣
 *
 * stream-status job 每 10 分鐘為每個直播中的頻道寫一筆，從沒清過：
 * 2026-01 到 10 月累積約 139 萬筆、近 400MB，是舊託管資料庫 0.5GB 容量上限被塞滿的主因；
 * 2026-10 搬到 VPS 本機 PostgreSQL 後仍會無限成長、吃掉 VM 磁碟，所以照樣需要降採樣。
 * 唯一的讀取端是單場直播的觀眾曲線（StreamHourlyDialog，X 軸只標到整點），
 * 直接刪除會讓它變成無採樣空圖（ADQ 起不再有模擬曲線），所以改成把舊資料合併為「每場每小時一筆」，保留真實曲線。
 */

import { Prisma } from "@prisma/client";

/**
 * 產生一批降採樣 SQL：挑出 [from, before) 內「同一場、同一小時有多筆」的區段，最多 batchSize 個，
 * 刪掉原始資料並插入一筆合併結果（平均觀眾數四捨五入、聊天數加總、時間取該小時最早一筆）。
 *
 * - 回傳筆數（executeRaw）= 本批合併的小時區段數；不足 batchSize 代表已處理完
 * - 冪等：合併後每個區段只剩一筆，不會再被 HAVING count(*) > 1 挑中
 * - 第 6 輪審查 OR：merged 只依 DELETE ... RETURNING 實際刪掉的列計算。
 *   多實例並行同視窗時，落敗者刪到 0 列就不插入；舊寫法 merged 用自己
 *   snapshot 計算，落敗者仍寫入重複合併列且水印推進後永不修正。
 */
/**
 * 第 6 輪審查 BT：原本只有上界，每天每批都對整張表的歷史做 GROUP BY。
 * 加上下界 from（由呼叫端的水印推進，見 data-retention.job），三個子句都以
 * "timestamp" 範圍過濾，配合 stream_metrics_timestamp_idx 只掃視窗內的列。
 * from/before 應對齊整點，讓每個小時區段完整落在同一個視窗裡。
 */
export function buildStreamMetricDownsampleSql(
  from: Date,
  before: Date,
  batchSize: number
): Prisma.Sql {
  return Prisma.sql`
    WITH target AS (
      SELECT "streamSessionId" AS session_id, date_trunc('hour', "timestamp") AS hour
      FROM stream_metrics
      WHERE "timestamp" >= ${from} AND "timestamp" < ${before}
      GROUP BY 1, 2
      HAVING count(*) > 1
      LIMIT ${batchSize}
    ),
    removed AS (
      DELETE FROM stream_metrics m
      USING target t
      WHERE m."streamSessionId" = t.session_id AND date_trunc('hour', m."timestamp") = t.hour
        AND m."timestamp" >= ${from} AND m."timestamp" < ${before}
      RETURNING m."streamSessionId" AS session_id, m."timestamp" AS sampled_at,
                m."viewerCount" AS viewer_count, m."chatCount" AS chat_count
    ),
    merged AS (
      SELECT session_id,
             min(sampled_at) AS sampled_at,
             round(avg(viewer_count))::int AS viewer_count,
             sum(chat_count)::int AS chat_count
      FROM removed
      GROUP BY session_id, date_trunc('hour', sampled_at)
    )
    INSERT INTO stream_metrics (id, "streamSessionId", "timestamp", "viewerCount", "chatCount")
    SELECT gen_random_uuid()::text, session_id, sampled_at, viewer_count, chat_count
    FROM merged
  `;
}
