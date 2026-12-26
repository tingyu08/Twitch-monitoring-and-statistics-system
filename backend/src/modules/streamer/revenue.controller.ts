import { sendError } from "../../utils/error-response";
import type { Response } from "express";
import type { AuthRequest } from "../auth/auth.middleware";
import { revenueService } from "./revenue.service";
import { getRevenueCsvExportData, type RevenueCsvSubscriptionRow } from "./revenue-export.service";
import PDFDocument from "pdfkit";
import { cacheManager } from "../../utils/cache-manager";
import {
  SYNC_TIMEOUT_MS,
  PDF_EXPORT,
  QUERY_LIMITS,
  BITS_TO_USD_RATE,
} from "../../config/revenue.config";
import { logger } from "../../utils/logger";
import { TimeoutError, withTimeout } from "../../utils/timeout.utils";
import {
  SubscriptionLimitExceededError,
  TwitchPermissionDeniedError,
  TwitchReauthRequiredError,
} from "../../utils/errors";

/**
 * 從已驗證的請求中提取 streamerId
 * 在 requireStreamer middleware 之後使用，確保 streamerId 存在
 */
function getStreamerId(req: AuthRequest): string {
  const streamerId = req.user?.streamerId;
  if (!streamerId) {
    throw new Error("Streamer ID not found in authenticated request");
  }
  return streamerId;
}

// 查詢逾時以前回 200 + 全 0 / 空陣列，前端會當成「真的沒有收入」
// 顯示。改回 504 + 穩定 code，讓前端走錯誤 UI。
// days/limit 嚴格驗證（與 viewer 端點一致），不合法回 400 而非
// 悄悄夾值/用預設，匯出範圍才不會與請求不符
function parseIntParam(
  value: unknown,
  defaultValue: number,
  min: number,
  max: number
): number | null {
  if (value === undefined) return defaultValue;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return parsed >= min && parsed <= max ? parsed : null;
}

// VW（QUA-7）：查詢逾時統一走 withTimeout，不再三處手刻 Promise.race。
// 25 秒須短於反向代理請求逾時；訊息維持 QUERY_TIMEOUT 供 catch 判斷。
const QUERY_TIMEOUT_MS = 25000;

function sendQueryTimeout(res: Response) {
  return sendError(res, 504, "QUERY_TIMEOUT", "Revenue query timeout - please try again later");
}

export class RevenueController {
  /**
   * GET /api/streamer/revenue/overview - 收益總覽
   */
  async getOverview(req: AuthRequest, res: Response) {
    try {
      const streamerId = getStreamerId(req);

      const overview = await withTimeout(
        revenueService.getRevenueOverview(streamerId),
        QUERY_TIMEOUT_MS,
        "QUERY_TIMEOUT"
      );

      return res.json(overview);
    } catch (error) {
      const err = error as Error;

      if (err.message === "QUERY_TIMEOUT") {
        logger.warn("RevenueController", "Revenue overview query timeout");
        return sendQueryTimeout(res);
      }

      logger.error("RevenueController", "Get revenue overview error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Failed to get revenue overview");
    }
  }

  /**
   * GET /api/streamer/revenue/subscriptions?days=30 - 訂閱統計趨勢
   */
  async getSubscriptionStats(req: AuthRequest, res: Response) {
    try {
      const streamerId = getStreamerId(req);

      const days = parseIntParam(
        req.query.days,
        QUERY_LIMITS.DEFAULT_DAYS,
        QUERY_LIMITS.MIN_DAYS,
        QUERY_LIMITS.MAX_DAYS
      );
      if (days === null) {
        return sendError(res, 400, "BAD_REQUEST", "Invalid days parameter");
      }

      const stats = await withTimeout(
        revenueService.getSubscriptionStats(streamerId, days),
        QUERY_TIMEOUT_MS,
        "QUERY_TIMEOUT"
      );

      return res.json(stats);
    } catch (error) {
      const err = error as Error;

      if (err.message === "QUERY_TIMEOUT") {
        logger.warn("RevenueController", "Subscription stats query timeout");
        return sendQueryTimeout(res);
      }

      logger.error("RevenueController", "Get subscription stats error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Failed to get subscription stats");
    }
  }

  /**
   * GET /api/streamer/revenue/bits?days=30 - Bits 統計趨勢
   */
  async getBitsStats(req: AuthRequest, res: Response) {
    try {
      const streamerId = getStreamerId(req);

      const days = parseIntParam(
        req.query.days,
        QUERY_LIMITS.DEFAULT_DAYS,
        QUERY_LIMITS.MIN_DAYS,
        QUERY_LIMITS.MAX_DAYS
      );
      if (days === null) {
        return sendError(res, 400, "BAD_REQUEST", "Invalid days parameter");
      }

      const stats = await withTimeout(
        revenueService.getBitsStats(streamerId, days),
        QUERY_TIMEOUT_MS,
        "QUERY_TIMEOUT"
      );

      return res.json(stats);
    } catch (error) {
      const err = error as Error;

      if (err.message === "QUERY_TIMEOUT") {
        logger.warn("RevenueController", "Bits stats query timeout");
        return sendQueryTimeout(res);
      }

      logger.error("RevenueController", "Get bits stats error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Failed to get bits stats");
    }
  }

  /**
   * GET /api/streamer/revenue/top-supporters?limit=10 - Top 贊助者
   */
  async getTopSupporters(req: AuthRequest, res: Response) {
    try {
      const streamerId = getStreamerId(req);

      const limit = parseIntParam(
        req.query.limit,
        QUERY_LIMITS.DEFAULT_LIMIT,
        QUERY_LIMITS.MIN_LIMIT,
        QUERY_LIMITS.MAX_LIMIT
      );
      if (limit === null) {
        return sendError(res, 400, "BAD_REQUEST", "Invalid limit parameter");
      }
      // ZM：比照 overview/subscriptions/bits 加外層 25 秒上限（同一
      // 代理假設、前端 client 給 30 秒）。service 內不另加 20 秒：
      // 單條全歷史聚合查詢，內層逾時會讓快取 factory reject、晚到
      // 結果不寫快取且重試疊加查詢；只包外層時底層繼續跑、完成後
      // 寫快取（期間 tag 失效則丟棄），重試可命中。查詢若真卡死，
      // 同 key 請求併入同一 pending、各等 25 秒回 504，直到查詢
      // 結束或 tag 失效才解除（AEM：ADP 後主池 statement_timeout
      // 預設 60 秒封頂，57014 使 factory reject、pending 清除；
      // env 設 0 且 role 無預設或網路停滯時仍可能久占）。
      const supporters = await withTimeout(
        revenueService.getTopSupporters(streamerId, limit),
        QUERY_TIMEOUT_MS,
        "QUERY_TIMEOUT"
      );
      return res.json(supporters);
    } catch (error) {
      if ((error as Error).message === "QUERY_TIMEOUT") {
        logger.warn("RevenueController", "Top supporters query timeout");
        return sendQueryTimeout(res);
      }
      logger.error("RevenueController", "Get top supporters error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Failed to get top supporters");
    }
  }

  /**
   * POST /api/streamer/revenue/sync - 手動同步訂閱
   */
  async syncSubscriptions(req: AuthRequest, res: Response) {
    try {
      const streamerId = getStreamerId(req);

      // 超時須短於反向代理的請求逾時（VW：統一 withTimeout）
      const syncPromise = revenueService.syncSubscriptionSnapshot(streamerId);
      try {
        await withTimeout(syncPromise, SYNC_TIMEOUT_MS, "SYNC_TIMEOUT");
      } catch (error) {
        // 逾時回 504 後背景同步完成時再清一次快取，
        // 避免期間回填的舊值留到 TTL 到期
        if (error instanceof TimeoutError) {
          void syncPromise.then(
            () => cacheManager.deleteRevenueCache(streamerId),
            (): void => undefined
          );
        }
        throw error;
      }

      // 同步成功後清除所有相關快取（包含 overview、subscriptions、bits）
      void cacheManager
        .deleteRevenueCache(streamerId)
        .then(() => revenueService.prewarmRevenueCache(streamerId));

      return res.json({ success: true, message: "Subscription data synced" });
    } catch (error) {
      logger.error("RevenueController", "Sync subscriptions error:", error);

      const err = error as Error;

      // 更友善的錯誤訊息
      // 以型別判斷，不再比對 SYNC_TIMEOUT 等文案子字串。
      // 分頁/addUserForToken 的 TimeoutError 同屬同步逾時，回 504
      if (err instanceof TimeoutError) {
        // 504 時 sync 可能已部分寫入，清快取避免舊數字。
        try {
          // XJ：deleteRevenueCache 內部 invalidateTag/prefix 刪除皆已
          // catch、不會 reject，void 標明不等待（504 不延遲回應）。
          void cacheManager.deleteRevenueCache(getStreamerId(req));
        } catch {
          // 取不到 streamerId 就跳過
        }
        return sendError(
          res,
          504,
          "GATEWAY_TIMEOUT",
          "Sync timeout - try again later",
          "The sync operation took too long. This may happen for channels with many subscribers."
        );
      }

      if (err instanceof TwitchReauthRequiredError) {
        // Twitch 授權失效不是本站 session 失效，回 401 會讓
        // 前端 fetchWithRefresh 誤以為 app session 過期去刷新 / 登出；改回 403
        // 並帶穩定 code 讓前端辨識。
        return sendError(
          res,
          403,
          "TWITCH_REAUTH_REQUIRED",
          "Token expired - please re-login",
          "Your Twitch authorization has expired. Please log out and log in again."
        );
      }

      if (err instanceof TwitchPermissionDeniedError) {
        return sendError(
          res,
          403,
          err.code,
          "Permission denied",
          "This feature requires Twitch Affiliate or Partner status to access subscription data."
        );
      }

      if (err instanceof SubscriptionLimitExceededError) {
        return sendError(res, 507, err.code, "Subscription limit exceeded", err.details);
      }

      // ZP：500 形狀收斂為 Error（details 僅 development 帶訊息；
      // stack 已進 log、前端不讀，不再回傳，與 OpenAPI 合約一致）。
      return sendError(
        res,
        500,
        "INTERNAL_ERROR",
        "Failed to sync subscriptions",
        process.env.NODE_ENV === "development" ? err.message : undefined
      );
    }
  }

  /**
   * GET /api/streamer/revenue/export?format=csv&days=30 - 匯出報表
   */
  async exportReport(req: AuthRequest, res: Response) {
    try {
      const streamerId = getStreamerId(req);

      const days = parseIntParam(
        req.query.days,
        QUERY_LIMITS.DEFAULT_DAYS,
        QUERY_LIMITS.MIN_DAYS,
        QUERY_LIMITS.MAX_DAYS
      );
      if (days === null) {
        return sendError(res, 400, "BAD_REQUEST", "Invalid days parameter");
      }
      const format = (req.query.format as string) || "csv";

      if (format !== "csv" && format !== "pdf") {
        return sendError(res, 400, "BAD_REQUEST", "Only CSV and PDF formats are supported");
      }

      // PDF 生成較消耗記憶體，匯出範圍已由 PDF_EXPORT 上限控制
      // 如果資料量過大，建議使用 CSV 格式
      if (format === "pdf" && days > PDF_EXPORT.MAX_DAYS) {
        return res.status(400).json({
          error: `PDF export is limited to ${PDF_EXPORT.MAX_DAYS} days maximum`,
          code: "BAD_REQUEST",
          suggestion: "Please use CSV format for longer periods or reduce the date range",
        });
      }

      if (format === "csv") {
        // 資料全到齊才寫出（非邊查邊串流，見 streamCsvExport）
        return await this.streamCsvExport(res, streamerId, days);
      } else {
        // PDF 格式 - 使用 streaming 直接 pipe 到 response
        try {
          // 先獲取數據。ZI：外加與其他收益查詢相同的 25 秒上限——
          // service 內部每段查詢 20 秒、bits/overview 各串兩段，最久
          // 約 40 秒才丟 QUERY_TIMEOUT，可能先被反向代理切斷（代理
          // 實際逾時在 VPS、未確認，見 PROJECT-STATUS 待使用者事項；
          // 25 秒沿用既有假設、不另定值）。逾時不取消底層查詢，
          // 晚到結果仍寫快取，重試可命中（重試耗匯出額度）。
          const [subscriptionStats, bitsStats, overview] = await withTimeout(
            Promise.all([
              revenueService.getSubscriptionStats(streamerId, days),
              revenueService.getBitsStats(streamerId, days),
              revenueService.getRevenueOverview(streamerId),
            ]),
            QUERY_TIMEOUT_MS,
            "QUERY_TIMEOUT"
          );

          // 使用 streaming PDF export
          return this.streamPdfExport(res, overview, subscriptionStats, bitsStats, days);
        } catch (pdfError) {
          // service 逾時改往上丟 QUERY_TIMEOUT，PDF 匯出也回 504，
          // 不再產生空表格 / 全 0 的報表或籠統的 500。
          if ((pdfError as Error).message === "QUERY_TIMEOUT") {
            logger.warn("RevenueController", "Revenue PDF export query timeout");
            return sendQueryTimeout(res);
          }
          logger.error("RevenueController", "PDF generation failed:", pdfError);
          // ZP：渲染中途失敗時 PDF header 已設定（Express json 不覆寫
          // 既有 Content-Type，JSON 會帶 application/pdf + attachment
          // 送出）；未送出先清 header，已送出（部分 PDF 已串流、狀態碼
          // 改不了）直接 destroy 讓客戶端看到截斷而非假成功。
          if (res.headersSent) {
            res.destroy(pdfError as Error);
            return;
          }
          res.removeHeader("Content-Type");
          res.removeHeader("Content-Disposition");
          // 降級策略：如果 PDF 生成失敗，建議使用 CSV
          return res.status(500).json({
            error: "PDF generation failed",
            code: "INTERNAL_ERROR",
            suggestion: "Please try CSV format instead or reduce the date range",
            details:
              process.env.NODE_ENV === "development" ? (pdfError as Error).message : undefined,
          });
        }
      }
    } catch (error) {
      // ZM：CSV 資料查詢逾時回 504（與 PDF 一致），不再籠統 500。
      // PDF 分支有自己的 catch 並 return，能到這裡的 QUERY_TIMEOUT
      // 只來自 CSV 資料段，且必在寫 header 之前，可乾淨回 JSON。
      if ((error as Error).message === "QUERY_TIMEOUT") {
        logger.warn("RevenueController", "Revenue CSV export query timeout");
        return sendQueryTimeout(res);
      }
      logger.error("RevenueController", "Export report error:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Failed to export report");
    }
  }

  /**
   * CSV Export - 資料全到齊才寫出（訂閱快照分批讀、最多約 365 列，
   * 全部載入記憶體無虞；非邊查邊串流，查詢失敗或逾時不會留下
   * 200 殘缺 CSV）
   */
  private async streamCsvExport(res: Response, streamerId: string, days: number): Promise<void> {
    // ZM：只包資料段加外層 25 秒上限（與 PDF/其他收益查詢同一
    // 假設），寫入迴圈不包——資料到齊計時器即清除，逾時必發生在
    // setHeader 之前。逾時不取消底層查詢、CSV 無快取可寫，但
    // getRevenueCsvExportData 有同範圍 in-flight 去重，逾時後
    // 重試併入同一查詢而非從零疊加（跨實例/不同天數仍各自跑，
    // 靠匯出限流兜底；重試耗匯出額度）。
    const { bitsByDate: bitsMap, subsByDate } = await withTimeout(
      getRevenueCsvExportData(streamerId, days),
      QUERY_TIMEOUT_MS,
      "QUERY_TIMEOUT"
    );

    // 資料到齊才寫出；訂閱與 bits 的日期合併後按日期排序
    // （以前只有 bits 的日期被接在檔案最後，沒有排序）。
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="revenue-${days}days.csv"`);
    res.write("\ufeff");
    res.write("Date,Tier1,Tier2,Tier3,Total,SubRevenue,Bits,BitsRevenue\n");

    const allDates = Array.from(new Set([...subsByDate.keys(), ...bitsMap.keys()])).sort();
    for (const dateStr of allDates) {
      const bits = bitsMap.get(dateStr);
      const bitsRevenue = bits ? bits.totalBits * BITS_TO_USD_RATE : 0;
      const rows: Array<RevenueCsvSubscriptionRow | undefined> = subsByDate.get(dateStr) ?? [
        undefined,
      ];

      for (const sub of rows) {
        res.write(
          `${dateStr},${sub?.tier1Count ?? 0},${sub?.tier2Count ?? 0},${sub?.tier3Count ?? 0},` +
            `${sub?.totalSubscribers ?? 0},${(sub?.estimatedRevenue || 0).toFixed(2)},` +
            `${bits?.totalBits || 0},${bitsRevenue.toFixed(2)}\n`
        );
      }
    }

    res.end();
  }

  /**
   * Streaming PDF Export - 直接 pipe 到 Response
   * 優化記憶體使用：禁用緩衝、啟用壓縮
   */
  private streamPdfExport(
    res: Response,
    overview: Awaited<ReturnType<typeof revenueService.getRevenueOverview>>,
    subscriptionStats: Awaited<ReturnType<typeof revenueService.getSubscriptionStats>>,
    bitsStats: Awaited<ReturnType<typeof revenueService.getBitsStats>>,
    days: number
  ): void {
    // 設定 response headers
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="revenue-report-${days}days.pdf"`);

    // 建立 PDF document，禁用緩衝、啟用壓縮
    const doc = new PDFDocument({
      margin: 50,
      bufferPages: false, // 禁用頁面緩衝
      compress: true, // 啟用壓縮
      autoFirstPage: true,
      size: "A4",
    });

    // 直接 pipe 到 response
    doc.pipe(res);

    try {
      this.renderPdf(doc, overview, subscriptionStats, bitsStats, days);
    } catch (error) {
      // ZP：渲染中途拋錯先斷開 pipe 並銷毀 doc，避免緩衝中的 PDF
      // bytes 在外層 catch 回 JSON 500 後才 flush 進同一 response。
      doc.unpipe(res);
      // @types/pdfkit 的 PDFDocument 只宣告 ReadableStream 舊介面，
      // runtime 是 stream.Readable、destroy 存在。
      (doc as unknown as { destroy: () => void }).destroy();
      throw error;
    }
    doc.end();
  }

  private renderPdf(
    doc: InstanceType<typeof PDFDocument>,
    overview: Awaited<ReturnType<typeof revenueService.getRevenueOverview>>,
    subscriptionStats: Awaited<ReturnType<typeof revenueService.getSubscriptionStats>>,
    bitsStats: Awaited<ReturnType<typeof revenueService.getBitsStats>>,
    days: number
  ): void {
    // 標題
    doc.fontSize(20).font("Helvetica-Bold").text("TWITCH REVENUE REPORT", { align: "center" });
    doc.moveDown(0.5);
    doc.fontSize(12).font("Helvetica").text(`Period: Last ${days} Days`, { align: "center" });
    doc.text(`Generated: ${new Date().toISOString().split("T")[0]}`, { align: "center" });
    doc.moveDown(1);

    // 分隔線
    doc.moveTo(50, doc.y).lineTo(562, doc.y).stroke();
    doc.moveDown(1);

    // overview.bits 只算本月至今，報表標 Last N Days 須改用 bitsStats 期間合計
    const periodBits = bitsStats.reduce(
      (acc, b) => ({
        totalBits: acc.totalBits + b.totalBits,
        eventCount: acc.eventCount + b.eventCount,
        estimatedRevenue: acc.estimatedRevenue + b.estimatedRevenue,
      }),
      { totalBits: 0, eventCount: 0, estimatedRevenue: 0 }
    );
    const periodTotalRevenue =
      overview.subscriptions.estimatedMonthlyRevenue + periodBits.estimatedRevenue;
    // 表格列：共用同一 y，避免表頭階梯錯位；列跨頁前先換頁，避免每格各自換頁
    const writeRow = (cells: string[], widths: number[]): void => {
      const rowHeight = 14;
      const pageBottom = (doc.page?.height ?? 842) - 50;
      if (doc.y + rowHeight > pageBottom) doc.addPage();
      const y = doc.y;
      let x = 50;
      cells.forEach((cell, i) => {
        doc.text(cell, x, y);
        x += widths[i];
      });
      doc.x = 50;
      doc.y = y + rowHeight;
    };

    // 總覽摘要
    doc.fontSize(14).font("Helvetica-Bold").text("REVENUE OVERVIEW");
    doc.moveDown(0.5);
    doc.fontSize(11).font("Helvetica");
    doc.text(`Total Estimated Revenue: $${periodTotalRevenue.toFixed(2)}`);
    // overview 逾時回的是標記過的舊值，報表上註明
    if (overview.stale) {
      doc.fontSize(9).font("Helvetica-Oblique");
      doc.text("(Overview data may be outdated: latest query timed out)");
      doc.fontSize(11).font("Helvetica");
    }
    doc.moveDown(0.5);

    // 訂閱統計
    doc.fontSize(12).font("Helvetica-Bold").text("Subscriptions:");
    doc.fontSize(10).font("Helvetica");
    doc.text(`  Total Subscribers: ${overview.subscriptions.current}`);
    doc.text(`  Tier 1: ${overview.subscriptions.tier1}`);
    doc.text(`  Tier 2: ${overview.subscriptions.tier2}`);
    doc.text(`  Tier 3: ${overview.subscriptions.tier3}`);
    doc.text(`  Monthly Revenue: $${overview.subscriptions.estimatedMonthlyRevenue.toFixed(2)}`);
    doc.moveDown(0.5);

    // Bits 統計
    doc.fontSize(12).font("Helvetica-Bold").text("Bits:");
    doc.fontSize(10).font("Helvetica");
    doc.text(`  Total Bits: ${periodBits.totalBits.toLocaleString()}`);
    doc.text(`  Cheer Events: ${periodBits.eventCount}`);
    doc.text(`  Estimated Revenue: $${periodBits.estimatedRevenue.toFixed(2)}`);
    doc.moveDown(1);

    // 訂閱歷史（只顯示最近 10 筆以節省記憶體）
    if (subscriptionStats.length > 0) {
      doc.moveTo(50, doc.y).lineTo(562, doc.y).stroke();
      doc.moveDown(0.5);
      doc.fontSize(14).font("Helvetica-Bold").text("SUBSCRIPTION HISTORY");
      doc
        .fontSize(9)
        .font("Helvetica-Oblique")
        .text(`(Showing last 10 records out of ${subscriptionStats.length} total)`, {
          align: "left",
        });
      doc.moveDown(0.5);

      doc.fontSize(9).font("Helvetica-Bold");
      const subWidths = [80, 40, 40, 40, 50, 70];
      writeRow(["Date", "T1", "T2", "T3", "Total", "Revenue"], subWidths);
      doc.fontSize(9).font("Helvetica");
      for (const stat of subscriptionStats.slice(-PDF_EXPORT.MAX_RECORDS_PER_TABLE)) {
        writeRow(
          [
            stat.date,
            String(stat.tier1Count),
            String(stat.tier2Count),
            String(stat.tier3Count),
            String(stat.totalSubscribers),
            `$${stat.estimatedRevenue.toFixed(2)}`,
          ],
          subWidths
        );
      }
      doc.moveDown(0.5);
    }

    // Bits 歷史（只顯示最近 10 筆以節省記憶體）
    if (bitsStats.length > 0) {
      doc.moveTo(50, doc.y).lineTo(562, doc.y).stroke();
      doc.moveDown(0.5);
      doc.fontSize(14).font("Helvetica-Bold").text("BITS HISTORY");
      doc
        .fontSize(9)
        .font("Helvetica-Oblique")
        .text(`(Showing last 10 records out of ${bitsStats.length} total)`, { align: "left" });
      doc.moveDown(0.5);

      doc.fontSize(9).font("Helvetica-Bold");
      const bitsWidths = [80, 80, 60, 70];
      writeRow(["Date", "Total Bits", "Events", "Revenue"], bitsWidths);
      doc.fontSize(9).font("Helvetica");
      for (const stat of bitsStats.slice(-PDF_EXPORT.MAX_RECORDS_PER_TABLE)) {
        writeRow(
          [
            stat.date,
            String(stat.totalBits),
            String(stat.eventCount),
            `$${stat.estimatedRevenue.toFixed(2)}`,
          ],
          bitsWidths
        );
      }
      doc.moveDown(0.5);
    }

    // 頁尾說明
    doc.moveTo(50, doc.y).lineTo(562, doc.y).stroke();
    doc.moveDown(0.5);
    doc.fontSize(9).font("Helvetica-Oblique");
    doc.text("Note: Revenue estimates are based on standard 50% revenue share.");
    doc.text("Actual earnings may vary based on your contract with Twitch.");
  }
}

export const revenueController = new RevenueController();
