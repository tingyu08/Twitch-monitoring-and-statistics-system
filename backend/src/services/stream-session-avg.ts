/**
 * Stream Session 平均觀眾數
 *
 * 第 6 輪審查 BM：直播中 stream_sessions.avgViewers 以 EMA 近似（避免每輪
 * 聚合 stream_metrics），但 EMA 偏重近期樣本，不是整場平均。session 結束時
 * 改用 stream_metrics 的 AVG(viewerCount) 寫回真平均。所有結束 session 的路徑
 *（stream-status job、EventSub webhook、Twurple EventSub）都要走這裡。
 */

import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";

/**
 * 回傳 session 的 stream_metrics 平均觀眾數（四捨五入為整數）。
 * 沒有任何 metrics 或查詢失敗時回傳 null，呼叫端應保留既有 avgViewers；
 * 這裡失敗不能擋住 session 結束。
 */
export async function computeFinalAvgViewers(streamSessionId: string): Promise<number | null> {
  try {
    const result = await prisma.streamMetric.aggregate({
      where: { streamSessionId },
      _avg: { viewerCount: true },
    });
    const avg = result?._avg?.viewerCount;
    return typeof avg === "number" && Number.isFinite(avg) ? Math.round(avg) : null;
  } catch (error) {
    logger.warn("StreamSession", `計算 session ${streamSessionId} 平均觀眾數失敗，保留現值`, error);
    return null;
  }
}

/** 給 prisma update data 用：有真平均才覆寫 avgViewers，否則不動。 */
export function finalAvgViewersData(avg: number | null): { avgViewers?: number } {
  return avg === null ? {} : { avgViewers: avg };
}
