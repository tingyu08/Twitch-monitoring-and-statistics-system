import { prisma } from "../db/prisma";
import { cacheManager, CacheTTL } from "../utils/cache-manager";
import { retryDatabaseOperation } from "../utils/db-retry";
import { withTimeout } from "../utils/timeout.utils";
import { createThrottledWarn } from "../utils/throttled-warn";
import { CacheKeys } from "../constants";
import {
  BufferedMessage,
  CACHE_NULL_SENTINEL,
  ViewerLookupEntry,
  ViewerLookupResult,
} from "./viewer-message.types";

// ADM（rescore-2 #1）：自 viewer-message.repository 拆出，行為與原版完全相同。
// viewer lookup 微批次與 flush 時 viewer/channel 解析。
// shuttingDown 留在 facade 經 callback 即時讀取；resolve 兩函式無狀態。

const NULL_LOOKUP_TTL_SECONDS = CacheTTL.SHORT;
// 非註冊/未同意聊天者的 sentinel 是最大宗的 lookup（每個陌生
// 聊天者一筆），30 秒就過期等於每 30 秒對同一批人重查 DB。拉長到 10 分鐘並
// localOnly（getCachedViewerId 只讀本機快取，寫 Redis 純屬浪費）。登入、同意、
// 暫停/恢復、collectChatMessages 變更、刪除帳號都會主動失效 lookup。
export const VIEWER_NULL_LOOKUP_TTL_SECONDS = CacheTTL.LONG;
// WH（PERF-3）：viewer lookup cache miss 微批次。以前每位陌生聊天者各打一次
// findUnique，raid/開台湧入時瞬間打滿預設 10 條的連線池。改為 100ms 窗口
// 累積 distinct twitchUserId、用單一 findMany IN 查（訊息本來就等 5 秒或滿
// 50 則才寫入，多 100ms 無感）；累積 100 個立即派送，單批上限 500、在途
// 最多 2 批（DB 故障時不讓近百個查詢搶連線池，超額留在佇列累積成大批）。
// 整批 10 秒逾時回 unknown：正常最壞約 8.15 秒（取連線逾時 4 秒 ×2 次嘗試
// 加退避），卡死的查詢不能讓同一人的後續留言全黏在同一個 promise 上、
// saveInFlightCount 永遠不歸零。
const VIEWER_LOOKUP_BATCH_WINDOW_MS = 100;
const VIEWER_LOOKUP_BATCH_IMMEDIATE_SIZE = 100;
const VIEWER_LOOKUP_BATCH_MAX_SIZE = 500;
const VIEWER_LOOKUP_MAX_IN_FLIGHT_BATCHES = 2;
const VIEWER_LOOKUP_BATCH_TIMEOUT_MS = 10_000;

// 暫時性 DB 錯誤以 error.code 分類（isTransientDbError），不比對訊息子字串。
const warnViewerLookupFailure = createThrottledWarn(
  "ViewerMessage",
  "getCachedViewerId 查詢失敗（DB 暫時不可用？），訊息將於 flush 時重新解析"
);
const warnUnknownChannelFlush = createThrottledWarn(
  "ViewerMessage",
  "略過訊息：找不到對應的頻道（flush 解析）"
);

// lookup 快取 key 格式集中在 constants.CacheKeys，失效端共用同一份。

export interface ViewerLookupDeps {
  isShuttingDown: () => boolean;
}

export class ViewerLookupBatcher {
  private pendingViewerLookups = new Map<string, ViewerLookupEntry>();
  private viewerLookupQueue: ViewerLookupEntry[] = [];
  private viewerLookupQueueSince: number | null = null;
  private viewerLookupTimer: NodeJS.Timeout | null = null;
  private viewerLookupInFlightBatches = 0;

  constructor(private deps: ViewerLookupDeps) {}

  /**
   * P1 Memory: Use cacheManager instead of raw Map (with LRU eviction)
   * 使用快取獲取 Viewer ID（減少 DB 查詢）
   */
  /**
   * 三態 lookup。
   * - found：已註冊且同意收集，帶 viewerId 進 buffer。
   * - skip：確定不收（未註冊 / 未同意 / 暫停收集 / collectChatMessages=false，
   *   含快取的 null sentinel）。saveMessage 直接丟棄，不佔 buffer——
   *   以前所有陌生聊天者的訊息都進 buffer，滿了會 shift 掉真正 viewer 的訊息，
   *   每批 flush 還要多一次 findMany。
   * - unknown：查詢失敗（retry helper 回 null）。enqueue 等 flush 時重新解析，
   *   且不寫 sentinel（以前失敗也寫 30 秒 sentinel，等於把訊息丟掉）。
   * 新註冊 viewer 的 sentinel 窗口（起為 10 分鐘）由登入時刪
   * lookup 快取消除（auth.service 登入 upsert 後 cacheManager.delete），
   * 同意（recordConsent / acceptAllConsent）也會失效。
   */
  async getCachedViewerId(twitchUserId: string): Promise<ViewerLookupResult> {
    // WH（PERF-3）：非字串/空 id 直接 unknown，不進 IN 讓整批驗證失敗
    //（handleMessage 直接用 msg.userInfo.userId、無備援值；以前一個
    // undefined 只壞一則訊息）。
    if (typeof twitchUserId !== "string" || twitchUserId.length === 0) {
      return { kind: "unknown" };
    }
    const cacheKey = CacheKeys.viewerLookup(twitchUserId);

    const cached = cacheManager.get<string>(cacheKey);
    if (cached !== null) {
      if (cached === CACHE_NULL_SENTINEL) {
        return { kind: "skip" };
      }
      return { kind: "found", viewerId: cached };
    }

    // 合併進行中/佇列中的同 id 查詢。佇列中條目 epoch 尚未記錄（派送時才
    // 記），無條件合併；進行中條目只有 epoch 與目前相同才合併，失效後
    // 進來的 waiter 另排新條目，不可共用失效前的查詢快照。
    const existing = this.pendingViewerLookups.get(twitchUserId);
    if (
      existing &&
      (existing.epoch === null || existing.epoch === cacheManager.getKeyEpoch(cacheKey))
    ) {
      return existing.promise;
    }

    let resolveEntry!: (result: ViewerLookupResult) => void;
    const promise = new Promise<ViewerLookupResult>((resolve) => {
      resolveEntry = resolve;
    });
    const entry: ViewerLookupEntry = {
      twitchUserId,
      epoch: null,
      promise,
      resolve: resolveEntry,
    };
    this.pendingViewerLookups.set(twitchUserId, entry);
    if (this.viewerLookupQueue.length === 0) {
      this.viewerLookupQueueSince = Date.now();
    }
    this.viewerLookupQueue.push(entry);

    if (
      this.deps.isShuttingDown() ||
      this.viewerLookupQueue.length >= VIEWER_LOOKUP_BATCH_IMMEDIATE_SIZE
    ) {
      this.dispatchViewerLookupBatches();
    } else {
      this.scheduleViewerLookupDispatch();
    }
    return entry.promise;
  }

  scheduleViewerLookupDispatch(): void {
    if (this.viewerLookupTimer) return;
    // unref：關機 drain 迴圈的 100ms timer（未 unref）會保住事件迴圈，
    // 且 drain 開始會立即派送佇列，不靠這個 timer 遺失查詢。
    this.viewerLookupTimer = setTimeout(() => {
      this.viewerLookupTimer = null;
      this.dispatchViewerLookupBatches();
    }, VIEWER_LOOKUP_BATCH_WINDOW_MS);
    this.viewerLookupTimer.unref?.();
  }

  /**
   * WH（PERF-3）：派送佇列中的 lookup 條目（在途上限內、每批至多 500 個
   * distinct id）。epoch 在呼叫 findMany 前同步記錄，中間不 await——同意/
   * 恢復收集的失效若在查詢期間發生，完成時 epoch 比對會擋下舊結果寫
   * sentinel，否則訊息被靜默丟棄最多 10 分鐘。
   */
  dispatchViewerLookupBatches(): void {
    while (
      this.viewerLookupInFlightBatches < VIEWER_LOOKUP_MAX_IN_FLIGHT_BATCHES &&
      this.viewerLookupQueue.length > 0
    ) {
      const batch = this.viewerLookupQueue.splice(0, VIEWER_LOOKUP_BATCH_MAX_SIZE);
      if (this.viewerLookupQueue.length === 0) {
        this.viewerLookupQueueSince = null;
        if (this.viewerLookupTimer) {
          clearTimeout(this.viewerLookupTimer);
          this.viewerLookupTimer = null;
        }
      }
      for (const entry of batch) {
        entry.epoch = cacheManager.getKeyEpoch(CacheKeys.viewerLookup(entry.twitchUserId));
      }
      this.viewerLookupInFlightBatches += 1;
      void this.runViewerLookupBatch(batch);
    }
  }

  /**
   * WH（PERF-3）：執行一批 lookup。永不 reject、每個條目必 settle——漏掉
   * 一筆會讓關機排水耗到期限。逾時（10 秒）整批回 unknown 並釋放批次槽，
   * 底層查詢之後完成也不寫快取（settled 旗標擋），下一則留言重新查詢。
   * 不過濾 isAnonymized（與原 findUnique 一致）：刪帳會換掉 twitchUserId
   * 並清空 consentedAt，原 id 本來就查不到，flush 資格過濾是第二層。
   */
  async runViewerLookupBatch(batch: ViewerLookupEntry[]): Promise<void> {
    let settled = false;
    const settleAll = (resultFor: (entry: ViewerLookupEntry) => ViewerLookupResult): void => {
      if (settled) return;
      settled = true;
      this.viewerLookupInFlightBatches -= 1;
      for (const entry of batch) {
        try {
          entry.resolve(resultFor(entry));
        } catch {
          // 逐筆保護：單筆寫快取丟錯也必須 settle（回 unknown 等 flush
          // 重新解析），其餘條目照樣結算
          entry.resolve({ kind: "unknown" });
        } finally {
          if (this.pendingViewerLookups.get(entry.twitchUserId) === entry) {
            this.pendingViewerLookups.delete(entry.twitchUserId);
          }
        }
      }
      // 佇列中條目若已等滿窗口（在途上限擋下時累積）或關機中，立即派送
      // 下一批；未滿窗口的等 timer，避免退化成逐批小查詢。
      if (
        this.viewerLookupQueue.length > 0 &&
        (this.deps.isShuttingDown() ||
          (this.viewerLookupQueueSince !== null &&
            Date.now() - this.viewerLookupQueueSince >= VIEWER_LOOKUP_BATCH_WINDOW_MS))
      ) {
        this.dispatchViewerLookupBatches();
      } else if (this.viewerLookupQueue.length > 0) {
        this.scheduleViewerLookupDispatch();
      }
    };

    try {
      const rows = await withTimeout(
        // 熱路徑只重試 1 次短退避，flush 時會再解析；log 由節流 warn 負責
        retryDatabaseOperation(
          () =>
            prisma.viewer.findMany({
              where: {
                twitchUserId: { in: batch.map((entry) => entry.twitchUserId) },
                collectionPaused: false,
              },
              select: {
                id: true,
                twitchUserId: true,
                consentedAt: true,
                // collectChatMessages = false 的 viewer 視為不收；
                // 沒有同意記錄 = 全部同意。
                privacyConsent: { select: { collectChatMessages: true } },
              },
            }),
          { maxRetries: 1, initialDelayMs: 100, maxDelayMs: 200, jitterMs: 50, silent: true }
        ),
        VIEWER_LOOKUP_BATCH_TIMEOUT_MS,
        "viewer lookup batch timed out"
      );
      const rowByTwitchUserId = new Map(rows.map((row) => [row.twitchUserId, row]));
      settleAll((entry) => {
        const cacheKey = CacheKeys.viewerLookup(entry.twitchUserId);
        const epochChanged = cacheManager.getKeyEpoch(cacheKey) !== entry.epoch;
        const row = rowByTwitchUserId.get(entry.twitchUserId);
        if (!row || !row.consentedAt || row.privacyConsent?.collectChatMessages === false) {
          if (epochChanged) return { kind: "unknown" };
          cacheManager.set(cacheKey, CACHE_NULL_SENTINEL, VIEWER_NULL_LOOKUP_TTL_SECONDS, {
            localOnly: true,
          });
          return { kind: "skip" };
        }
        // lookup 只讀 L1，寫 Redis 無用
        if (!epochChanged) cacheManager.set(cacheKey, row.id, CacheTTL.LONG, { localOnly: true });
        return { kind: "found", viewerId: row.id };
      });
    } catch (error) {
      // 節流 warn，不逐訊息打 error log；不記 twitchUserId 明文。
      // 查詢失敗/逾時整批 unknown 且不寫 sentinel，訊息於 flush 時重新解析。
      warnViewerLookupFailure(error);
      settleAll(() => ({ kind: "unknown" }));
    }
  }

  /**
   * 暫停/恢復收集、刪除帳號後，讓 viewer lookup 快取立即失效。
   * 只是「讓效果更快出現」的優化，正確性由 flush 時的資格過濾保證
   * （快取只清得到本 instance，跨 instance 仍以 flush 過濾為準）。
   */
  invalidateViewerLookupCache(twitchUserId: string): void {
    cacheManager.delete(CacheKeys.viewerLookup(twitchUserId));
  }
}

export async function resolveViewerIds(
  batch: BufferedMessage[],
  onSkippedUnauthorizedViewer: () => void
): Promise<BufferedMessage[]> {
  const unresolved = batch.filter((message) => !message.viewerId && message.twitchUserId);
  if (unresolved.length === 0) {
    return batch.filter((message): message is BufferedMessage & { viewerId: string } =>
      Boolean(message.viewerId)
    );
  }

  const twitchUserIds = Array.from(
    new Set(unresolved.map((message) => message.twitchUserId as string))
  );
  // 查詢前記下 epoch，寫入快取前比對；查詢期間暫停/刪帳失效
  // 不得被舊結果蓋掉（flush SQL 仍會過濾，此為避免 LONG TTL 殘留）
  const epochs = new Map(
    twitchUserIds.map((id) => [id, cacheManager.getKeyEpoch(CacheKeys.viewerLookup(id))])
  );

  const existingViewers = await prisma.viewer.findMany({
    where: {
      twitchUserId: { in: twitchUserIds },
      consentedAt: { not: null },
      // 暫停收集 / 已匿名化的 viewer 不再收訊息
      collectionPaused: false,
      isAnonymized: false,
      // collectChatMessages=false 的人不能在這裡被解析出來，
      // 否則下方會把 viewerId 以 LONG TTL 寫進快取、覆蓋掉 sentinel，
      // 之後他的訊息全進 buffer（寫入 SQL 雖有過濾，純屬浪費）。
      NOT: { privacyConsent: { is: { collectChatMessages: false } } },
    },
    select: { id: true, twitchUserId: true },
  });

  const viewerIdByTwitchUserId = new Map(
    existingViewers.map((viewer) => [viewer.twitchUserId, viewer.id])
  );

  const cachedViewerIds = new Set<string>(); // 同批每 key 只寫一次
  const resolvedBatch = batch.flatMap((message) => {
    const viewerId =
      message.viewerId ||
      (message.twitchUserId ? viewerIdByTwitchUserId.get(message.twitchUserId) : null);

    if (!viewerId) {
      onSkippedUnauthorizedViewer();
      return [];
    }

    if (message.twitchUserId && !message.viewerId && !cachedViewerIds.has(message.twitchUserId)) {
      cachedViewerIds.add(message.twitchUserId);
      if (
        cacheManager.getKeyEpoch(CacheKeys.viewerLookup(message.twitchUserId)) ===
        epochs.get(message.twitchUserId)
      ) {
        cacheManager.set(CacheKeys.viewerLookup(message.twitchUserId), viewerId, CacheTTL.LONG, {
          localOnly: true,
        });
      }
    }

    return [{ ...message, viewerId }];
  });

  return resolvedBatch;
}

export async function resolveChannelIds(batch: BufferedMessage[]): Promise<BufferedMessage[]> {
  const unresolved = batch.filter((message) => !message.channelId && message.channelName);
  if (unresolved.length === 0) {
    return batch.filter((message): message is BufferedMessage & { channelId: string } =>
      Boolean(message.channelId)
    );
  }

  const channelNames = Array.from(
    new Set(unresolved.map((message) => (message.channelName as string).toLowerCase()))
  );

  const existingChannels = await prisma.channel.findMany({
    where: { channelName: { in: channelNames } },
    orderBy: [{ isMonitored: "desc" }, { updatedAt: "desc" }], // 同名舊頻道不可搶先
    select: { id: true, channelName: true },
  });

  // 已依監控中/最近更新排序，同名只保留第一筆，不可被舊頻道覆蓋
  const channelIdByName = new Map<string, string>();
  for (const channel of existingChannels) {
    const key = channel.channelName.toLowerCase();
    if (!channelIdByName.has(key)) {
      channelIdByName.set(key, channel.id);
    }
  }

  // 同批同頻道名只寫一次 sentinel、只 log 一次
  const unknownNamesLogged = new Set<string>();
  const cachedChannelNames = new Set<string>(); // MI
  return batch.flatMap((message) => {
    const normalizedChannelName = message.channelName?.toLowerCase();
    const channelId =
      message.channelId ||
      (normalizedChannelName ? channelIdByName.get(normalizedChannelName) : null);

    if (!channelId) {
      const logKey = normalizedChannelName || "unknown";
      if (!unknownNamesLogged.has(logKey)) {
        unknownNamesLogged.add(logKey);
        if (normalizedChannelName) {
          cacheManager.set(
            CacheKeys.channelLookup(normalizedChannelName),
            CACHE_NULL_SENTINEL,
            NULL_LOOKUP_TTL_SECONDS,
            { localOnly: true }
          );
        }
        warnUnknownChannelFlush(`channelName=${message.channelName || "unknown"}`);
      }
      return [];
    }

    if (
      normalizedChannelName &&
      !message.channelId &&
      !cachedChannelNames.has(normalizedChannelName)
    ) {
      cachedChannelNames.add(normalizedChannelName);
      cacheManager.set(CacheKeys.channelLookup(normalizedChannelName), channelId, CacheTTL.LONG, {
        localOnly: true,
      });
    }

    return [{ ...message, channelId }];
  });
}
