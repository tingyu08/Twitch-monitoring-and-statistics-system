/**
 * Data Export 任務生命週期（自 data-export.service 拆出）：
 * 建立、處理、入列失敗/檔案遺失標記、狀態查詢。
 */
import { prisma } from "../db/prisma";
import type { ExportJob } from "@prisma/client";
import { hashLogId } from "../utils/log-hash";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import type { Prisma } from "@prisma/client";
import { ExportJobStatus, PrivacyAuditAction } from "../types/db-values";
import {
  EXPORT_ENQUEUE_FAILED_MESSAGES,
  EXPORT_EXPIRY_HOURS,
  EXPORT_FAILED_USER_MESSAGE,
  EXPORT_RETRYING_USER_MESSAGE,
  STALE_PROCESSING_JOB_TTL_MS,
  isRecordNotFoundError,
  pathExists,
  unlinkBestEffort,
  type ExportEnqueueFailureReason,
  type ExportJobResult,
} from "./data-export.shared";

/**
 * 建立並執行匯出任務
 * 只建立任務，實際處理交給 queue worker
 */
export async function createExportJob(viewerId: string): Promise<ExportJobResult> {
  // export 目錄由 facade 的 ensureExportDir 先建（initialized 為實例狀態）
  // 檢查觀眾是否存在
  const viewer = await prisma.viewer.findUnique({
    where: { id: viewerId },
    select: { id: true },
  });

  if (!viewer) {
    return {
      success: false,
      message: "找不到觀眾記錄",
    };
  }

  // 重啟後卡住的匯出。memory-adapter 模式下沒有
  // BullMQ，processExportJob 在記憶體 queue 裡跑；重啟後舊 job 列還留在
  // processing、沒有任何 worker 會再碰它，既有任務檢查會讓使用者 24 小時
  // 內都建不出新匯出。建立前先把建立超過 2 小時的 processing job 標成
  // failed，讓出位置；舊 job 就算之後被 worker 撿到，processExportJob
  // 對 failed 早退，不會再寫回 completed。不用排程回收，
  // 建立時回收就夠了。
  const staleThreshold = new Date(Date.now() - STALE_PROCESSING_JOB_TTL_MS);
  const reclaimed = await prisma.exportJob.updateMany({
    where: {
      viewerId,
      status: ExportJobStatus.PROCESSING,
      createdAt: { lt: staleThreshold },
    },
    data: {
      status: ExportJobStatus.FAILED,
      errorMessage: "匯出任務逾時（超過 2 小時未完成），已自動釋放",
    },
  });
  if (reclaimed.count > 0) {
    // 關聯改用 hashLogId 短 hash，不記 viewerId 明文
    logger.warn(
      "DataExport",
      `已回收 ${reclaimed.count} 個逾時的匯出任務 (viewer=${hashLogId(viewerId)})`
    );
  }

  // 同時送出兩次匯出請求會建兩個 job。用 advisory
  // lock 把「檢查既有 job + 建立」串行化（同一 viewer）。
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`export:${viewerId}`}))`;
    const existingJob = await tx.exportJob.findFirst({
      where: {
        viewerId,
        status: { in: [ExportJobStatus.PROCESSING, ExportJobStatus.COMPLETED] },
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: "desc" },
    });

    if (existingJob) {
      const completedFileMissing =
        existingJob.status === ExportJobStatus.COMPLETED &&
        (!existingJob.downloadPath || !(await pathExists(existingJob.downloadPath)));
      if (!completedFileMissing) {
        return {
          success: true,
          message: "已有可用的匯出任務",
          job: existingJob,
          queued: false,
        };
      }
      // 部署重建容器後 DB 仍是 completed、檔案卻消失，
      // 不能再把使用者擋在「已有可用任務」；標 expired 後建立新任務。
      // 刻意維持 update（與 Claude 辯論）：並行刪帳刪列時 P2025
      // 中止交易，避免替已刪除的 viewer 再建新匯出；勿改 updateMany。
      await tx.exportJob.update({
        where: { id: existingJob.id },
        data: {
          status: ExportJobStatus.EXPIRED,
          downloadPath: null,
          errorMessage: "匯出檔案已遺失，請重新匯出",
        },
      });
    }

    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + EXPORT_EXPIRY_HOURS);

    const job = await tx.exportJob.create({
      data: {
        viewerId,
        status: ExportJobStatus.PROCESSING,
        expiresAt,
      },
    });

    return {
      success: true,
      message: "資料匯出任務已建立",
      job,
      queued: true,
    };
  });
}

/**
 * @param options.isFinalAttempt 佇列會自動重試；只有最後一次
 *   嘗試失敗才標 failed，中間失敗維持 processing（避免使用者看到 failed 後
 *   又被重試改回 completed，或 failed 讓出位置後重複建立匯出）。直接呼叫
 *   （無佇列重試）時預設為 true。
 */
export async function processExportJob(
  jobId: string,
  generateExport: (viewerId: string, jobId: string) => Promise<string>,
  options: { isFinalAttempt?: boolean } = {}
): Promise<void> {
  const isFinalAttempt = options.isFinalAttempt ?? true;
  const job = await prisma.exportJob.findUnique({ where: { id: jobId } });

  if (!job) {
    logger.warn("DataExport", `Job not found: ${jobId}`);
    return;
  }

  // failed 也是終態：入列失敗標 failed 後佇列其實已收下、
  // 或排隊逾 2 小時被回收後才輪到時，不再產生含個資的 ZIP——完成
  // 更新帶 processing 條件本來就寫不回去，只剩白工與刪檔。非最後
  // 一次嘗試失敗維持 processing，不影響佇列重試。
  if (
    job.status === ExportJobStatus.COMPLETED ||
    job.status === ExportJobStatus.EXPIRED ||
    job.status === ExportJobStatus.FAILED
  ) {
    return;
  }

  // 若 job 列在產生匯出期間被刪掉（例如帳號刪除），
  // 完成更新會丟 P2025，剛產生的 ZIP 會變成孤兒檔案（cleanup 只靠 rows
  // 找檔案，永遠清不掉，裡面還有個人資料）。記錄 downloadPath，
  // P2025 時把檔案清掉，不再嘗試標示 failed（列已不存在）。
  // 完成更新與 audit log 改用同一個 batch transaction——
  // audit 是隱私合規紀錄，「每個 completed 的匯出都有一筆 audit」值得保留；
  // audit 失敗時整筆 rollback，catch 刪檔、標 failed，佇列重試會重新產生。
  let downloadPath: string | undefined;
  try {
    downloadPath = await generateExport(job.viewerId, job.id);

    // 完成更新帶 status='processing' 條件，清除訊息已失效的
    // job 不被標回 completed（舊檔含已刪資料）
    const completed = await prisma.$transaction(async (tx) => {
      const updated = await tx.exportJob.updateMany({
        where: { id: job.id, status: ExportJobStatus.PROCESSING },
        data: omitUndefined<Prisma.ExportJobUpdateManyMutationInput>({
          status: ExportJobStatus.COMPLETED,
          downloadPath,
          errorMessage: null,
        }),
      });
      if (updated.count === 0) return false;
      // expiresAt 建立 job 時必設定；null 代表資料異常，
      // 明確 throw 讓交易回滾走既有 failed 路徑，不可默默變成永不過期
      if (!job.expiresAt) throw new Error("ExportJob.expiresAt 不可為 null");
      await tx.privacyAuditLog.create({
        data: {
          viewerId: job.viewerId,
          action: PrivacyAuditAction.DATA_EXPORTED,
          details: JSON.stringify({
            jobId: job.id,
            expiresAt: job.expiresAt.toISOString(),
          }),
        },
      });
      return true;
    });
    if (!completed) {
      await unlinkBestEffort(downloadPath);
      return;
    }
  } catch (error) {
    if (isRecordNotFoundError(error)) {
      // 依刪檔結果記錄，不無條件宣稱已清除。
      const removed = downloadPath ? await unlinkBestEffort(downloadPath) : false;
      logger.warn(
        "DataExport",
        `匯出工作 ${job.id} 在產生期間被刪除，剛產生的檔案${removed ? "已清除" : "清除失敗或不存在（見上方 error log，sweep 後備）"}`
      );
      return;
    }

    // 不論哪一步失敗，只要 ZIP 已產生就先清掉——
    // 否則完成更新失敗（downloadPath 沒寫進 row）或 audit 失敗（row 已是
    // completed 但檔案還在）都會留下孤兒檔；佇列有 attempts: 3，缺口
    // 發生一次會重試再產生一個，孤兒檔會乘以 3。downloadPath 只在
    // generateExport 成功回傳後才賦值，失敗時是 undefined，不會誤刪。
    // 注意「不確定是否已 commit」的邊界：連線在 COMMIT 後才斷時 DB 其實
    // 已是 completed，但檔案被刪了——下載端有 existsSync 防護，cleanup
    // 之後也會把它標成 expired，可以接受。
    if (downloadPath) {
      await unlinkBestEffort(downloadPath);
    }

    // 原始錯誤只進 logger（可能含檔案路徑、DB 主機等內部
    // 細節），DB 的 errorMessage 會回給使用者，只存固定訊息。
    logger.error(
      "DataExport",
      `匯出工作 ${job.id} 失敗（${isFinalAttempt ? "最後一次嘗試" : "將由佇列重試"}）`,
      error
    );

    // 標 failed 時同時把 downloadPath 寫回 null，避免 row 指向已刪除的檔案。
    // 標 failed 本身也可能失敗（例如 DB 斷線），那時不要蓋掉原始錯誤。
    // 非最後一次嘗試只更新 errorMessage、維持 processing。
    try {
      await prisma.exportJob.updateMany({
        where: { id: job.id, status: ExportJobStatus.PROCESSING },
        data: isFinalAttempt
          ? {
              status: ExportJobStatus.FAILED,
              downloadPath: null,
              errorMessage: EXPORT_FAILED_USER_MESSAGE,
            }
          : {
              downloadPath: null,
              errorMessage: EXPORT_RETRYING_USER_MESSAGE,
            },
      });
    } catch (markFailedError) {
      logger.error("DataExport", `匯出工作 ${job.id} 標示失敗時又失敗`, markFailedError);
    }

    throw error;
  }
}

/**
 * 入列失敗（佇列滿或連線錯誤）時把匯出標 failed，不能留 processing
 * 讓使用者一直等（自 viewer-privacy.controller 移入；補狀態
 * 條件與原因文案）。updateMany 只認 processing（queued=true 只來自
 * 新建的 processing，pending 無寫入處不納入）：並行寫入的
 * completed（入列其實成功且已完成）/expired（清除訊息）/failed
 * （worker 最後嘗試失敗）與刪帳刪列都不覆寫，count=0 記 warn 後
 * resolve、呼叫端照回 503。DB 錯誤仍 throw 由呼叫端回 500——回
 * 503 的「稍後再試」會誤導（下次 POST 拿到同一筆 processing，
 * 最久卡到 2 小時回收），也不加重試（剛建 job 成功、立刻標記
 * 失敗的機率低，回收可兜底）。
 */
export async function markExportJobEnqueueFailed(input: {
  jobId: string;
  reason: ExportEnqueueFailureReason;
}): Promise<void> {
  const updated = await prisma.exportJob.updateMany({
    where: { id: input.jobId, status: ExportJobStatus.PROCESSING },
    data: {
      status: ExportJobStatus.FAILED,
      errorMessage: EXPORT_ENQUEUE_FAILED_MESSAGES[input.reason],
    },
  });
  if (updated.count === 0) {
    logger.warn(
      "DataExport",
      `匯出工作 ${input.jobId} 入列失敗標記未更新任何列（狀態已非 processing 或列已刪除）`
    );
  }
}

/**
 * 匯出檔遺失時把 completed 標為 expired，供重新匯出（自
 * viewer-privacy.controller 移入）。updateMany 帶
 * 擁有者與 completed 條件（呼叫端已驗 completed+downloadPath，
 * 不需再加 downloadPath 條件）：並行清除訊息/清理已標 expired 時
 * 不覆寫其 errorMessage，刪帳 tx 並行刪列時 count=0 不丟 P2025、
 * 安靜 resolve；物件參數防 jobId/viewerId 兩個 string 傳反
 * （傳反也只會 count=0 靜默）。
 */
export async function markExportJobFileMissing(input: {
  jobId: string;
  viewerId: string;
}): Promise<void> {
  await prisma.exportJob.updateMany({
    where: { id: input.jobId, viewerId: input.viewerId, status: ExportJobStatus.COMPLETED },
    data: {
      status: ExportJobStatus.EXPIRED,
      downloadPath: null,
      errorMessage: "匯出檔案已遺失，請重新匯出",
    },
  });
}

export async function getExportJob(jobId: string): Promise<ExportJob | null> {
  return prisma.exportJob.findUnique({
    where: { id: jobId },
  });
}

/**
 * 獲取觀眾最近的匯出任務
 */
export async function getRecentExportJobs(viewerId: string): Promise<ExportJob[]> {
  return prisma.exportJob.findMany({
    where: { viewerId },
    orderBy: { createdAt: "desc" },
    take: 5,
  });
}
