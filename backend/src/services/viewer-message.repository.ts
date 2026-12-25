import { Prisma } from "@prisma/client";
import crypto from "crypto";
import { prisma } from "../db/prisma";
import { ParsedMessage, RawChatMessage, MessageParser } from "../utils/message-parser";
import { logger } from "../utils/logger";
import { webSocketGateway } from "./websocket.gateway";
import { updateViewerWatchTime } from "./watch-time.service";
import { cacheManager, CacheTTL } from "../utils/cache-manager";
import { errorCodeOf, isTransientDbError } from "../utils/db-errors";
import { lockViewerWrites } from "../utils/viewer-write-lock";
import { retryDatabaseOperation } from "../utils/db-retry";
import { withTimeout } from "../utils/timeout.utils";
import { createThrottledWarn } from "../utils/throttled-warn";
import { CacheKeys } from "../constants";
import { MessageType, type MessageTypeValue } from "../types/db-values";

// 可以接受 ParsedMessage 或 RawChatMessage
type MessageInput = ParsedMessage | RawChatMessage;

// 批次寫入配置
const MESSAGE_BATCH_SIZE = 50;
const MESSAGE_BATCH_FLUSH_MS = 5000;
const DEFAULT_MESSAGE_BUFFER_MAX_SIZE = 3000;
const MESSAGE_BATCH_MAX_SIZE = (() => {
  const parsed = Number.parseInt(
    process.env.VIEWER_MESSAGE_BUFFER_MAX || String(DEFAULT_MESSAGE_BUFFER_MAX_SIZE),
    10
  );

  if (!Number.isFinite(parsed) || parsed < MESSAGE_BATCH_SIZE) {
    return DEFAULT_MESSAGE_BUFFER_MAX_SIZE;
  }

  return parsed;
})();
const MESSAGE_BATCH_SOFT_THRESHOLD = Math.max(
  MESSAGE_BATCH_SIZE,
  Math.floor(MESSAGE_BATCH_MAX_SIZE * 0.8)
);
const MESSAGE_BATCH_MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 250;
const RETRY_MAX_DELAY_MS = 5000;
const RETRY_JITTER_MS = 300;
const RETRY_BUFFER_MAX_SIZE = MESSAGE_BATCH_MAX_SIZE;
const BUFFER_OVERFLOW_WARN_INTERVAL_MS = 30 * 1000;
const CACHE_NULL_SENTINEL = "__NULL__";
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
// 每次重算都重讀該觀眾當天在該頻道的全部訊息，5 秒一次等於
// 活躍聊天者一天內重讀 O(n^2) 筆。拉長到 60 秒（timer 不因新 target 重設，
// 所以這就是同一 target 的最小重算間隔），讀取量約降為 1/12；代價是觀看時數
// 最多晚約 1 分鐘更新，而這個值本身就以分鐘為粒度、儀表板也不是秒級刷新。
// 關機 drainForShutdown 會直接 flush pending targets、不等
// timer，但仍受關機期限限制。WN（ARC-11，方案 C-3）：target 同時落 DB
// 待辦表 watch_time_recalc_queue（flush 交易內 INSERT、重算交易內
// DELETE），期限內沒算完的不再丟棄、重啟後補撈續跑，也不計入 dropped。
// 60 秒內累積的 target 變多，所以 flush 改為限並行
//（WATCH_TIME_RECALC_CONCURRENCY）。
const WATCH_TIME_RECALC_DEBOUNCE_MS = 60_000;
// 每個 target 是 2 次讀 + 1 個小 transaction；4 條並行在預設連線池內，
// 不會把聊天批次寫入的連線吃光，又能讓關機排水快約 4 倍。
const WATCH_TIME_RECALC_CONCURRENCY = 4;
// 同一配對的最短重算間隔已由上面 60 秒 debounce 保證（timer 不重設、
// flush 結束才排下一輪），但 pending 佇列本身（不同 viewer×channel×日）沒有上限；
// 聊天暴增或重算變慢時會無限累積，每筆又要重掃整天留言。滿了把最舊的
// target 移出記憶體——WN 起待辦在 DB 表裡，移出只是延後，之後補撈
// 回來重算，不再遺失（最需要持久化的暴增時刻不能反而刪 DB 列）。
const DEFAULT_WATCH_TIME_PENDING_MAX = 5000;
export const WATCH_TIME_PENDING_MAX = (() => {
  const parsed = Number.parseInt(
    process.env.WATCH_TIME_PENDING_MAX || String(DEFAULT_WATCH_TIME_PENDING_MAX),
    10
  );
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_WATCH_TIME_PENDING_MAX;
})();
// WN（ARC-11，方案 C-3）：補撈只取建立已超過 debounce 窗口的待辦——
// 新待辦已由 post-commit enqueue 進記憶體，撈回來只是重複；超過窗口
// 還在表裡的才是崩潰遺留、overflow 延後或 commit 成功但連線斷掉、
// 重排批次被去重擋下而沒進記憶體的待辦。
const WATCH_TIME_QUEUE_REFILL_MIN_AGE_MS = WATCH_TIME_RECALC_DEBOUNCE_MS;
// 待辦只載入 7 天內（date >= 今天 UTC - 6 天）：清除標記 7 天後被
// data-retention 清掉，更舊的待辦重算時沒有 GREATEST 保護，會把
// 保留的時數往下覆寫。過期列由 data-retention 一併清理。
const WATCH_TIME_QUEUE_MAX_AGE_DAYS = 6;
const MESSAGE_DEDUP_TTL_MS = Number.parseInt(
  process.env.VIEWER_MESSAGE_DEDUP_TTL_MS || String(15 * 60 * 1000),
  10
);
const MESSAGE_FINGERPRINT_MAX_SIZE = 50_000;

interface BufferedMessage {
  viewerId: string | null;
  twitchUserId?: string;
  displayName?: string | null;
  channelId: string | null;
  channelName?: string;
  messageText: string;
  messageType: MessageTypeValue;
  timestamp: Date;
  badges: string | null;
  emotesUsed: string | null;
  bitsAmount: number | null;
  emoteCount: number;
  retryCount: number;
  // 暫時性錯誤專用退避計數（不消耗丟棄上限，但拉長重試間隔）
  transientAttempts?: number;
  fingerprint?: string;
}

type ViewerLookupResult =
  | { kind: "found"; viewerId: string }
  | { kind: "skip" }
  | { kind: "unknown" };

// WH（PERF-3）：微批次 lookup 的單一 id 條目。epoch 在派送（呼叫 findMany）
// 當下同步記錄、不可由各 waiter 進佇列時各自記：查詢進行中同意/失效後才
// 併入的 waiter 若記新 epoch，會把舊快照結果當新鮮、寫入 10 分鐘 sentinel
// 靜默丟棄剛同意者的訊息（GP/GS 舊 bug 的微批次版）。進行中條目只有
// epoch 與目前相同才可合併，否則另排新條目。
interface ViewerLookupEntry {
  twitchUserId: string;
  epoch: number | null; // null = 還在佇列、未派送
  promise: Promise<ViewerLookupResult>;
  resolve: (result: ViewerLookupResult) => void;
}

interface WatchTimeRecalculationTarget {
  viewerId: string;
  channelId: string;
  date: Date;
  attempts?: number;
  // 暫時性 DB 錯誤專用計數，不消耗 attempts 上限，另設較高上限防誤判毒丸無限重試
  transientAttempts?: number;
}

// flushBatch 拆分後的階段型別。resolveChannelIds /
// resolveViewerIds 已保證 viewerId / channelId 非空，dedupeBatch 補上
// fingerprint，三者齊備的訊息才進 tx。
type FlushMessage = BufferedMessage & {
  viewerId: string;
  channelId: string;
  fingerprint: string;
};

interface MessageAggIncrement {
  viewerId: string;
  channelId: string;
  date: Date;
  totalMessages: number;
  chatMessages: number;
  subscriptions: number;
  cheers: number;
  giftSubs: number;
  raids: number;
  totalBits: number;
}

interface DailyStatIncrement {
  viewerId: string;
  channelId: string;
  date: Date;
  messageCount: number;
  emoteCount: number;
}

interface LifetimeIncrement {
  viewerId: string;
  channelId: string;
  totalMessages: number;
  totalChatMessages: number;
  totalSubscriptions: number;
  totalCheers: number;
  totalBits: number;
}

interface BatchIncrements {
  watchTimeTargets: Map<string, WatchTimeRecalculationTarget>;
  messageAggIncrements: Map<string, MessageAggIncrement>;
  dailyStatIncrements: Map<string, DailyStatIncrement>;
  lifetimeIncrements: Map<string, LifetimeIncrement>;
}

interface FlushBatchResult {
  persistedBatch: FlushMessage[];
  dailyStatIncrements: Map<string, DailyStatIncrement>;
  watchTimeTargets: Map<string, WatchTimeRecalculationTarget>;
}

// INSERT 後的記憶體累計抽為模組層純函式，只累計 persistedBatch。
function buildIncrements(persistedBatch: FlushMessage[]): BatchIncrements {
  // INSERT 與聚合之間的增量建立是純記憶體運算，原樣搬進 tx 內。
  const watchTimeTargets = new Map<string, WatchTimeRecalculationTarget>();
  const messageAggIncrements = new Map<
    string,
    {
      viewerId: string;
      channelId: string;
      date: Date;
      totalMessages: number;
      chatMessages: number;
      subscriptions: number;
      cheers: number;
      giftSubs: number;
      raids: number;
      totalBits: number;
    }
  >();
  const dailyStatIncrements = new Map<
    string,
    {
      viewerId: string;
      channelId: string;
      date: Date;
      messageCount: number;
      emoteCount: number;
    }
  >();
  const lifetimeIncrements = new Map<
    string,
    {
      viewerId: string;
      channelId: string;
      totalMessages: number;
      totalChatMessages: number;
      totalSubscriptions: number;
      totalCheers: number;
      totalBits: number;
    }
  >();

  for (const msg of persistedBatch) {
    const date = new Date(msg.timestamp);
    date.setUTCHours(0, 0, 0, 0);
    const key = `${msg.viewerId}:${msg.channelId}:${date.getTime()}`;

    watchTimeTargets.set(key, {
      viewerId: msg.viewerId,
      channelId: msg.channelId,
      date,
    });

    const agg = messageAggIncrements.get(key) || {
      viewerId: msg.viewerId,
      channelId: msg.channelId,
      date,
      totalMessages: 0,
      chatMessages: 0,
      subscriptions: 0,
      cheers: 0,
      giftSubs: 0,
      raids: 0,
      totalBits: 0,
    };

    agg.totalMessages += 1;
    if (msg.messageType === MessageType.CHAT) agg.chatMessages += 1;
    if (msg.messageType === MessageType.SUBSCRIPTION) agg.subscriptions += 1;
    if (msg.messageType === MessageType.CHEER) agg.cheers += 1;
    if (msg.messageType === MessageType.GIFT_SUBSCRIPTION) agg.giftSubs += 1;
    if (msg.messageType === MessageType.RAID) agg.raids += 1;
    if (msg.bitsAmount) agg.totalBits += msg.bitsAmount;

    messageAggIncrements.set(key, agg);

    const daily = dailyStatIncrements.get(key) || {
      viewerId: msg.viewerId,
      channelId: msg.channelId,
      date,
      messageCount: 0,
      emoteCount: 0,
    };

    daily.messageCount += 1;
    daily.emoteCount += msg.emoteCount;
    dailyStatIncrements.set(key, daily);

    const lifetimeKey = `${msg.viewerId}:${msg.channelId}`;
    const lifetime = lifetimeIncrements.get(lifetimeKey) || {
      viewerId: msg.viewerId,
      channelId: msg.channelId,
      totalMessages: 0,
      totalChatMessages: 0,
      totalSubscriptions: 0,
      totalCheers: 0,
      totalBits: 0,
    };

    lifetime.totalMessages += 1;
    if (msg.messageType === MessageType.CHAT) lifetime.totalChatMessages += 1;
    if (msg.messageType === MessageType.SUBSCRIPTION) lifetime.totalSubscriptions += 1;
    if (msg.messageType === MessageType.CHEER) lifetime.totalCheers += 1;
    if (msg.bitsAmount) lifetime.totalBits += msg.bitsAmount;
    lifetimeIncrements.set(lifetimeKey, lifetime);
  }

  return {
    watchTimeTargets,
    messageAggIncrements,
    dailyStatIncrements,
    lifetimeIncrements,
  };
}

// 類型守衛：檢查是否為 RawChatMessage
/* istanbul ignore next - tiny type guard with low testing value */
function isRawChatMessage(msg: MessageInput): msg is RawChatMessage {
  return "viewerId" in msg && "bitsAmount" in msg;
}

// 暫時性 DB 錯誤以 error.code 分類（isTransientDbError），不比對訊息子字串。
const warnViewerLookupFailure = createThrottledWarn(
  "ViewerMessage",
  "getCachedViewerId 查詢失敗（DB 暫時不可用？），訊息將於 flush 時重新解析"
);

// bot 殘留在 DB 無 Channel 列的熱門聊天室時，sentinel
// 路徑每則訊息一行 WARN 會洗版。改節流（每分鐘一筆、附抑制數）；
// channelName 透過 error 參數帶出。一個實例一類，吵的頻道會壓掉其他
// 頻道的同類警告，屬可接受取捨。
const warnUnknownChannelSave = createThrottledWarn(
  "ViewerMessage",
  "略過訊息：找不到對應的頻道（saveMessage sentinel）"
);
const warnUnknownChannelFlush = createThrottledWarn(
  "ViewerMessage",
  "略過訊息：找不到對應的頻道（flush 解析）"
);

// lookup 快取 key 格式集中在 constants.CacheKeys，失效端共用同一份。

let cachedDedupKey: { secret: string; key: Buffer } | null = null;
function getMessageDedupKey(): Buffer {
  const secret = process.env.APP_JWT_SECRET || "dev-only-dedup-key";
  if (!cachedDedupKey || cachedDedupKey.secret !== secret) {
    cachedDedupKey = {
      secret,
      key: crypto.createHmac("sha256", secret).update("message-dedup-v1").digest(),
    };
  }
  return cachedDedupKey.key;
}

export class ViewerMessageRepository {
  private messageBuffer: BufferedMessage[] = [];
  private retryBuffer: Array<{ message: BufferedMessage; readyAt: number }> = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private flushInProgress = false;
  private flushRequested = false;
  /**
   * 飛行中的 flush（4）：關機排水要等它跑完，而不是睡 100ms
   * 猜它跑完了。
   */
  private flushPromise: Promise<void> | null = null;
  /**
   * 關機排水進行中（4）：為 true 時 scheduleFlush 不再重排
   * timer（行程都要退出了，排了也不會跑）。
   */
  private shuttingDown = false;
  /**
   * saveMessage 從 viewer lookup 開始到 enqueue 結束的進行中
   * 筆數。關機 drain 要等它歸零（受期限約束）才算排乾，否則 lookup 還在等
   * DB 的訊息會在 buffer 剛清空、drain 回傳後才 enqueue 而靜默遺失。
   */
  private saveInFlightCount = 0;
  /**
   * 訊息 drain 迴圈已結束。之後才到的 enqueue 不會再被
   * flush——直接丟棄並記錄；這些訊息在 drain 結束時已以 saveInFlightCount
   * 計入 dropped，這裡不再重複累計回傳值，只累計 lateDropAfterDrainCount 供 log。
   */
  private messageDrainClosed = false;
  private lateDropAfterDrainCount = 0;
  private watchTimeFlushPromise: Promise<number> | null = null;
  private watchTimeInFlightCount = 0;
  private fingerprintEvictionCount = 0;
  private overflowDropCount = 0;
  private lastOverflowWarnAt = 0;
  private skippedUnauthorizedViewerCount = 0;
  private lastUnauthorizedViewerLogAt = 0;
  private watchTimeFlushTimer: NodeJS.Timeout | null = null;
  private pendingWatchTimeTargets = new Map<string, WatchTimeRecalculationTarget>();
  // WN：DB 待辦表可能還有沒撈進記憶體的列（補撈撈滿一頁或補撈失敗），
  // 本輪 flush 結束後要再排下一輪補撈，不能只看 pending 是否為空。
  private watchTimeRefillNeeded = false;
  // pending 佇列滿時延後最舊的節流 WARN 計數。
  private watchTimePendingDropCount = 0;
  private lastWatchTimePendingWarnAt = 0;
  private recentMessageFingerprints = new Map<string, number>();
  // WH（PERF-3）：微批次 lookup 狀態。pendingViewerLookups 以 twitchUserId
  // 索引最新條目（佇列中或進行中）供合併；viewerLookupQueue 是待派送條目
  //（含 epoch 不符另排、map 已被新條目取代的舊條目——完成時以 identity
  // 比對才刪 map，不可刪掉新條目）。
  private pendingViewerLookups = new Map<string, ViewerLookupEntry>();
  private viewerLookupQueue: ViewerLookupEntry[] = [];
  private viewerLookupQueueSince: number | null = null;
  private viewerLookupTimer: NodeJS.Timeout | null = null;
  private viewerLookupInFlightBatches = 0;

  private buildMessageFingerprint(
    message: Pick<
      BufferedMessage,
      | "viewerId"
      | "twitchUserId"
      | "channelId"
      | "channelName"
      | "messageType"
      | "messageText"
      | "timestamp"
      | "bitsAmount"
    > & { twitchMessageId?: string }
  ): string {
    const timestamp =
      message.timestamp instanceof Date
        ? message.timestamp.toISOString()
        : new Date(message.timestamp || 0).toISOString();

    // 有 Twitch 訊息 id 時只用 id+類型，不依本機快取狀態
    const material = message.twitchMessageId
      ? [message.twitchMessageId, message.messageType].join("|")
      : [
          message.viewerId || `twitch:${message.twitchUserId || "unknown"}`,
          message.channelId || `channel:${message.channelName || "unknown"}`,
          message.messageType,
          message.messageText,
          timestamp,
          message.bitsAmount ?? 0,
        ].join("|");

    // HMAC 而非裸 sha256。material 含聊天原文，裸雜湊
    // 可用字典還原短訊息（FM 原文不落地的殘留路徑）。key 由
    // APP_JWT_SECRET 衍生（不存 DB、跨重啟穩定、免新增 VPS 設定）
    // 衍生 key 模組層級快取，熱路徑不每則重算 HMAC
    const key = getMessageDedupKey();
    // h1: 版本前綴，讓 HD 改寫 migration 能區分
    // 新 HMAC key 與舊裸 sha256，部署與 migration 先後順序都不出錯
    return `h1:${crypto.createHmac("sha256", key).update(material).digest("hex")}`;
  }

  private cleanupRecentFingerprints(now: number): void {
    // TTL 固定且 mark 時 delete+set，Map 順序即到期順序；掃到第一個未過期就停。
    for (const [fingerprint, expireAt] of this.recentMessageFingerprints.entries()) {
      if (expireAt > now) break;
      this.recentMessageFingerprints.delete(fingerprint);
    }
  }

  private isRecentDuplicate(fingerprint: string, now: number): boolean {
    this.cleanupRecentFingerprints(now);
    const expireAt = this.recentMessageFingerprints.get(fingerprint);
    return typeof expireAt === "number" && expireAt > now;
  }

  private markFingerprintPersisted(fingerprint: string, now: number): void {
    this.cleanupRecentFingerprints(now);
    this.recentMessageFingerprints.delete(fingerprint);
    this.recentMessageFingerprints.set(fingerprint, now + Math.max(60_000, MESSAGE_DEDUP_TTL_MS));
    while (this.recentMessageFingerprints.size > MESSAGE_FINGERPRINT_MAX_SIZE) {
      const oldest = this.recentMessageFingerprints.keys().next().value;
      if (!oldest) break;
      this.recentMessageFingerprints.delete(oldest);
      this.fingerprintEvictionCount += 1;
      if (this.fingerprintEvictionCount === 1 || this.fingerprintEvictionCount % 1000 === 0) {
        logger.warn(
          "ViewerMessage",
          `訊息 fingerprint 去重表已達上限 ${MESSAGE_FINGERPRINT_MAX_SIZE}，累計淘汰 ${this.fingerprintEvictionCount} 筆最舊項目`
        );
      }
    }
  }

  private enqueueWatchTimeTargets(targets: Iterable<WatchTimeRecalculationTarget>): void {
    for (const target of targets) {
      const key = `${target.viewerId}:${target.channelId}:${target.date.getTime()}`;
      // 已在佇列的配對只覆寫不增量；新配對滿了就丟最舊（Map 插入序）。
      if (
        !this.pendingWatchTimeTargets.has(key) &&
        this.pendingWatchTimeTargets.size >= WATCH_TIME_PENDING_MAX
      ) {
        const oldest = this.pendingWatchTimeTargets.keys().next().value;
        if (oldest !== undefined) {
          this.pendingWatchTimeTargets.delete(oldest);
          this.logWatchTimePendingOverflow();
        }
      }
      this.pendingWatchTimeTargets.set(key, target);
    }

    this.scheduleWatchTimeFlush();
  }

  private scheduleWatchTimeFlush(): void {
    if (this.shuttingDown || this.watchTimeFlushTimer) {
      return;
    }

    this.watchTimeFlushTimer = setTimeout(() => {
      this.watchTimeFlushTimer = null;
      void this.flushPendingWatchTimeTargets();
    }, WATCH_TIME_RECALC_DEBOUNCE_MS);

    this.watchTimeFlushTimer.unref?.();
  }

  /**
   * WN（ARC-11，方案 C-3）：啟動時呼叫，只排 timer 不碰 DB——timer
   * 到期的 flush 會先補撈 DB 待辦表裡崩潰/部署遺留的 target 再重算。
   * 由 server.ts 啟動流程呼叫，避免 constructor 副作用影響測試。
   */
  resumePersistedWatchTimeTargets(): void {
    this.watchTimeRefillNeeded = true;
    this.scheduleWatchTimeFlush();
  }

  // WN：從 DB 待辦表補撈不在記憶體的舊 target（崩潰遺留、overflow
  // 延後、commit 成功但連線斷掉沒進記憶體者）。補撈不能只在啟動做，
  // 每輪 flush 前都撈。撈滿一頁或撈失敗時標記 watchTimeRefillNeeded，
  // 本輪結束再排下一輪。待辦表穩態只有最近一輪的 target，全表掃描
  // 成本低，不另建索引。
  private async refillWatchTimeTargetsFromDb(): Promise<void> {
    const room = WATCH_TIME_PENDING_MAX - this.pendingWatchTimeTargets.size;
    if (room <= 0) {
      this.watchTimeRefillNeeded = true;
      return;
    }
    const now = new Date();
    const createdBefore = new Date(now.getTime() - WATCH_TIME_QUEUE_REFILL_MIN_AGE_MS);
    const minDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    minDate.setUTCDate(minDate.getUTCDate() - WATCH_TIME_QUEUE_MAX_AGE_DAYS);
    try {
      const rows = await prisma.$queryRaw<
        Array<{ viewerId: string; channelId: string; date: string }>
      >(Prisma.sql`
        SELECT "viewerId", "channelId", date::text AS date
        FROM watch_time_recalc_queue
        WHERE "createdAt" < ${createdBefore}::timestamptz
          AND date >= ${minDate.toISOString().slice(0, 10)}::date
        ORDER BY "createdAt" ASC
        LIMIT ${room}::integer
      `);
      let added = 0;
      for (const row of rows) {
        const date = new Date(`${row.date}T00:00:00.000Z`);
        const key = `${row.viewerId}:${row.channelId}:${date.getTime()}`;
        if (!this.pendingWatchTimeTargets.has(key)) {
          this.pendingWatchTimeTargets.set(key, {
            viewerId: row.viewerId,
            channelId: row.channelId,
            date,
          });
          added += 1;
        }
      }
      this.watchTimeRefillNeeded = rows.length >= room;
      if (added > 0) {
        logger.info("ViewerMessage", `Watch-time 待辦補撈 ${added} 筆（DB 持久化佇列）`);
      }
    } catch (error) {
      this.watchTimeRefillNeeded = true;
      logger.warn("ViewerMessage", "Watch-time 待辦補撈失敗，下一輪再試", error);
    }
  }

  // WN：重算次數超限放棄時盡力刪 DB 待辦，否則補撈會無限重排毒性
  // target。刪除失敗（DB 斷線）就留著重啟續跑；刪完再查一次 pending，
  // 期間有新訊息 enqueue 的話把待辦補回去（殘餘競態窗口極小：新訊息
  // 的 flush INSERT 在 delete 之後時本來就會留下新列）。
  private async deletePersistedWatchTimeTarget(
    target: WatchTimeRecalculationTarget
  ): Promise<void> {
    const key = `${target.viewerId}:${target.channelId}:${target.date.getTime()}`;
    try {
      await prisma.$executeRaw(Prisma.sql`
        DELETE FROM watch_time_recalc_queue
        WHERE "viewerId" = ${target.viewerId}::text
          AND "channelId" = ${target.channelId}::text
          AND date = ${target.date.toISOString().slice(0, 10)}::date
      `);
      if (this.pendingWatchTimeTargets.has(key)) {
        await prisma.$executeRaw(Prisma.sql`
          INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date)
          VALUES (${target.viewerId}::text, ${target.channelId}::text, ${target.date
            .toISOString()
            .slice(0, 10)}::date)
          ON CONFLICT DO NOTHING
        `);
      }
    } catch (error) {
      logger.warn("ViewerMessage", "Watch-time 待辦刪除失敗，留待重啟續跑", error);
    }
  }

  private flushPendingWatchTimeTargets(): Promise<number> {
    if (this.watchTimeFlushPromise) {
      return this.watchTimeFlushPromise;
    }

    let promise!: Promise<number>;
    promise = (async (): Promise<number> => {
      let failed = 0;
      let nextIndex = 0;
      const thrownErrorCodes: string[] = [];
      let targets: WatchTimeRecalculationTarget[] = [];
      // - updateViewerWatchTime 會吞錯，改看回傳值才是真實的 failed 計數。
      // - 限並行排水（WATCH_TIME_RECALC_CONCURRENCY）；
      //   watchTimeInFlightCount 逐筆遞減，關機逾時時算延後筆數。
      // - 訊息批次 commit 時就失效過 viewer tag，但觀看時數最多 60 秒後才重算，
      //   中間被重新填入的快取會帶舊時數；重算成功後再失效一次。
      const worker = async (): Promise<void> => {
        while (nextIndex < targets.length) {
          const target = targets[nextIndex++];
          let ok = false;
          let transientFailure = false;
          try {
            ok = await updateViewerWatchTime(target.viewerId, target.channelId, target.date, {
              allowOverwrite: true,
            });
          } catch (error) {
            // G1：不再逐筆寫 viewer/channel（個人觀看明細）與錯誤原文，
            // 只收集 errorCode，整輪結束後記一筆筆數 + errorCode 分佈。
            transientFailure = isTransientDbError(error);
            thrownErrorCodes.push(errorCodeOf(error) ?? "unknown");
          }
          if (ok) {
            try {
              await cacheManager.invalidateTag(`viewer:${target.viewerId}`);
            } catch (error) {
              logger.warn("ViewerMessage", "Watch-time 重算後失效 viewer 快取失敗", error);
            }
          } else {
            failed += 1;
            // 失敗有限次放回 pending（最多 3 次），不永久少算
            // 暫時性 DB 錯誤不消耗 attempts（DB 中斷久一點就永久少算），
            // 改用 transientAttempts 上限 30（每輪約 60 秒，約撐 30 分鐘）。
            const attempts = transientFailure ? (target.attempts ?? 0) : (target.attempts ?? 0) + 1;
            const transientAttempts = transientFailure
              ? (target.transientAttempts ?? 0) + 1
              : target.transientAttempts;
            const withinLimit = transientFailure ? (transientAttempts ?? 0) <= 30 : attempts <= 3;
            const key = `${target.viewerId}:${target.channelId}:${target.date.getTime()}`;
            if (withinLimit && !this.shuttingDown) {
              if (!this.pendingWatchTimeTargets.has(key)) {
                this.pendingWatchTimeTargets.set(key, { ...target, attempts, transientAttempts });
              }
            } else if (!withinLimit && !this.pendingWatchTimeTargets.has(key)) {
              // WN：attempts 只留記憶體（暫時性失敗通常是 DB 不可用，
              // 持久化計數的 UPDATE 也會失敗；超限刪列後下一則訊息重建
              // 計數照樣歸零）。超限放棄且沒有更新的 pending 時盡力刪
              // DB 待辦；關機中 withinLimit 的失敗不刪，留待重啟續跑。
              void this.deletePersistedWatchTimeTarget(target);
            }
          }
          this.watchTimeInFlightCount = Math.max(0, this.watchTimeInFlightCount - 1);
        }
      };
      try {
        // WN：每輪先補撈 DB 待辦再 claim 記憶體佇列。關機中不補撈
        //（drain 只排記憶體，沒排完的待辦留在 DB 重啟續跑）；補撈
        // await 期間開始關機時，撈進來的 target 由本輪或 drain 處理。
        if (!this.shuttingDown) {
          await this.refillWatchTimeTargetsFromDb();
        }
        targets = Array.from(this.pendingWatchTimeTargets.values());
        this.pendingWatchTimeTargets.clear();
        this.watchTimeInFlightCount = targets.length;
        const workerCount = Math.min(WATCH_TIME_RECALC_CONCURRENCY, targets.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
        if (thrownErrorCodes.length > 0) {
          const codeCounts = new Map<string, number>();
          for (const code of thrownErrorCodes) {
            codeCounts.set(code, (codeCounts.get(code) ?? 0) + 1);
          }
          logger.error(
            "ViewerMessage",
            `Watch-time 重算失敗 ${thrownErrorCodes.length}/${targets.length} 筆（errorCode：${Array.from(
              codeCounts,
              ([code, count]) => `${code}×${count}`
            ).join(", ")}）`
          );
        }
        return failed;
      } finally {
        this.watchTimeInFlightCount = 0;
        if (this.watchTimeFlushPromise === promise) {
          this.watchTimeFlushPromise = null;
        }
        if (
          !this.shuttingDown &&
          (this.pendingWatchTimeTargets.size > 0 || this.watchTimeRefillNeeded)
        ) {
          this.scheduleWatchTimeFlush();
        }
      }
    })();
    this.watchTimeFlushPromise = promise;
    return promise;
  }

  private logOverflowDrop(): void {
    this.overflowDropCount += 1;
    const now = Date.now();

    if (now - this.lastOverflowWarnAt >= BUFFER_OVERFLOW_WARN_INTERVAL_MS) {
      logger.warn(
        "ViewerMessage",
        `訊息緩衝區壓力過高：最近 ${BUFFER_OVERFLOW_WARN_INTERVAL_MS / 1000} 秒內丟棄了 ${this.overflowDropCount} 筆訊息（buffer ${this.messageBuffer.length}/${MESSAGE_BATCH_MAX_SIZE}）`
      );
      this.lastOverflowWarnAt = now;
      this.overflowDropCount = 0;
    }
  }

  // 與訊息緩衝區溢出同樣節流（BUFFER_OVERFLOW_WARN_INTERVAL_MS）。
  private logWatchTimePendingOverflow(): void {
    this.watchTimePendingDropCount += 1;
    const now = Date.now();

    if (now - this.lastWatchTimePendingWarnAt >= BUFFER_OVERFLOW_WARN_INTERVAL_MS) {
      logger.warn(
        "ViewerMessage",
        `Watch-time 重算佇列已達上限 ${WATCH_TIME_PENDING_MAX}：最近 ${BUFFER_OVERFLOW_WARN_INTERVAL_MS / 1000} 秒內延後了 ${this.watchTimePendingDropCount} 筆最舊 target（待辦在 DB，之後補撈）`
      );
      this.lastWatchTimePendingWarnAt = now;
      this.watchTimePendingDropCount = 0;
    }
  }

  private logSkippedUnauthorizedViewer(): void {
    this.skippedUnauthorizedViewerCount += 1;
    const now = Date.now();

    if (now - this.lastUnauthorizedViewerLogAt >= BUFFER_OVERFLOW_WARN_INTERVAL_MS) {
      logger.debug(
        "ViewerMessage",
        `最近 ${BUFFER_OVERFLOW_WARN_INTERVAL_MS / 1000} 秒內略過了 ${this.skippedUnauthorizedViewerCount} 筆未授權或陌生 Viewer 的訊息`
      );
      this.lastUnauthorizedViewerLogAt = now;
      this.skippedUnauthorizedViewerCount = 0;
    }
  }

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
  private async getCachedViewerId(twitchUserId: string): Promise<ViewerLookupResult> {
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
      this.shuttingDown ||
      this.viewerLookupQueue.length >= VIEWER_LOOKUP_BATCH_IMMEDIATE_SIZE
    ) {
      this.dispatchViewerLookupBatches();
    } else {
      this.scheduleViewerLookupDispatch();
    }
    return entry.promise;
  }

  private scheduleViewerLookupDispatch(): void {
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
  private dispatchViewerLookupBatches(): void {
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
  private async runViewerLookupBatch(batch: ViewerLookupEntry[]): Promise<void> {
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
        (this.shuttingDown ||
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

  private async resolveViewerIds(batch: BufferedMessage[]): Promise<BufferedMessage[]> {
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
        this.logSkippedUnauthorizedViewer();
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

  private async resolveChannelIds(batch: BufferedMessage[]): Promise<BufferedMessage[]> {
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

  /**
   * 保存訊息至資料庫（帶快取優化）
   * @param channelName Twitch 頻道名稱 (小寫)
   * @param message 解析後的訊息（可以是 ParsedMessage 或 RawChatMessage）
   */
  async saveMessage(channelName: string, messageInput: MessageInput): Promise<void> {
    // 統一轉換為 ParsedMessage
    /* istanbul ignore next - normalization branch is low-value and exercised indirectly */
    const message: ParsedMessage = isRawChatMessage(messageInput)
      ? MessageParser.fromRawMessage(messageInput)
      : messageInput;

    // 進行中計數涵蓋 lookup 到 enqueue，finally 遞減。
    this.saveInFlightCount += 1;
    try {
      // channel sentinel 檢查提前到 viewer lookup 之前，
      // 一定會被丟掉的訊息不先打 viewer 查詢。只提前 sentinel 判斷；
      // 正向 channelId 仍在 lookup 之後才讀，避免 await 期間頻道被刪
      // 改寫 sentinel 後訊息帶舊 id 進 buffer 撞 FK。
      if (cacheManager.get<string>(CacheKeys.channelLookup(channelName)) === CACHE_NULL_SENTINEL) {
        warnUnknownChannelSave(`channelName=${channelName}`);
        return;
      }

      // 1. 使用快取查找 Viewer（避免重複 DB 查詢）
      const lookup = await this.getCachedViewerId(message.twitchUserId);
      if (lookup.kind === "skip") {
        this.logSkippedUnauthorizedViewer();
        return;
      }
      const viewerId = lookup.kind === "found" ? lookup.viewerId : null;

      // 2. 優先只讀取 channel 快取，cache miss 留給 flush 時批次解析
      const cachedChannel = cacheManager.get<string>(CacheKeys.channelLookup(channelName));
      const channelId =
        cachedChannel === null
          ? null
          : cachedChannel === CACHE_NULL_SENTINEL
            ? CACHE_NULL_SENTINEL
            : cachedChannel;

      if (channelId === CACHE_NULL_SENTINEL) {
        warnUnknownChannelSave(`channelName=${channelName}`);
        return;
      }

      // 3. 批次寫入：將訊息加入緩衝，定期批次寫入 DB
      this.enqueueMessage({
        viewerId,
        twitchUserId: message.twitchUserId,
        displayName: message.displayName,
        channelId,
        channelName,
        // 不落地聊天原文/徽章/表情（無任何功能讀取，
        // 隱私政策只揭露訊息數量，PRD 設計為僅存彙總）。fingerprint
        // 仍用原文在記憶體計算去重，不受影響。
        messageText: "",
        messageType: message.messageType,
        timestamp: message.timestamp,
        badges: null,
        emotesUsed: null,
        bitsAmount: message.bits > 0 ? message.bits : null,
        emoteCount: message.emotes ? message.emotes.length : 0,
        retryCount: 0,
        fingerprint: this.buildMessageFingerprint({
          viewerId,
          channelId,
          channelName,
          messageType: message.messageType,
          messageText: message.messageText,
          timestamp: message.timestamp,
          bitsAmount: message.bits > 0 ? message.bits : null,
          twitchMessageId: message.twitchMessageId,
        }),
      });

      // P1 Optimization: Removed real-time WebSocket stats-update broadcast
      // Message counts are now fetched via React Query refetchInterval instead
    } catch (error) {
      logger.error("ViewerMessage", "儲存訊息失敗", error);
    } finally {
      this.saveInFlightCount -= 1;
    }
  }

  async flushPendingMessages(): Promise<void> {
    // messageBuffer 空了不代表沒事——retryBuffer 也可能有貨。
    if (this.messageBuffer.length === 0 && this.retryBuffer.length === 0) {
      return;
    }
    await this.flushBuffers();
  }

  /**
   * 關機排水（4）：由 shutdown.ts 呼叫。先擋掉之後的排程 flush，
   * 等飛行中的 flush 跑完，把 retry buffer 一次性搬進來，再循環 flush 直到
   * 兩個 buffer 都空或超過期限；剩下的記數回傳給呼叫端寫 log 後丟棄。
   */
  async drainForShutdown(deadlineMs: number): Promise<{ dropped: number }> {
    this.shuttingDown = true;
    // WH（PERF-3）：佇列中的 lookup 立即派送，不等 100ms 微批次窗口；
    // 之後進來的 saveMessage 也因 shuttingDown 直接派送。saveInFlightCount
    // 涵蓋 lookup 等待，drain 迴圈會等它們 enqueue（受期限約束）。
    this.dispatchViewerLookupBatches();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.watchTimeFlushTimer) {
      clearTimeout(this.watchTimeFlushTimer);
      this.watchTimeFlushTimer = null;
    }

    const deadline = Date.now() + Math.max(0, deadlineMs);
    this.forcePromoteRetryMessages();

    while (Date.now() < deadline) {
      if (this.flushPromise) {
        await this.flushPromise;
      }
      await this.flushBuffers();
      // buffer 空還不夠，saveMessage 進行中的訊息稍後才會
      // enqueue；兩者都歸零才結束（仍受 deadline 約束）。
      if (
        this.messageBuffer.length === 0 &&
        this.retryBuffer.length === 0 &&
        this.saveInFlightCount === 0
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // 關閉訊息入口後，期限內沒完成的 saveMessage 一律視為遺失
    // 計入 dropped（上界：其中可能有本來就會被 skip 的訊息）；之後真的到達
    // enqueueMessage 時只丟棄並記錄，不重複計數。
    this.messageDrainClosed = true;
    let dropped = this.messageBuffer.length + this.retryBuffer.length + this.saveInFlightCount;
    this.messageBuffer = [];
    this.retryBuffer = [];

    // 訊息 flush 會產生 watch-time targets，訊息 drain 後在期限內
    // 盡量排乾。WN：target 已落 DB 待辦表，沒排完/失敗的留在表裡
    // 重啟補撈續跑，不再計入 dropped（正常部署不該因此 exit 1），
    // 只記延後筆數。
    while (
      Date.now() < deadline &&
      (this.pendingWatchTimeTargets.size > 0 || this.watchTimeFlushPromise)
    ) {
      const remainingMs = deadline - Date.now();
      const flushPromise = this.flushPendingWatchTimeTargets();
      const result = await Promise.race([
        flushPromise.then((failed) => ({ timedOut: false as const, failed })),
        new Promise<{ timedOut: true }>((resolve) =>
          setTimeout(() => resolve({ timedOut: true }), remainingMs)
        ),
      ]);
      if (!("failed" in result)) {
        break;
      }
    }
    const deferredWatchTimeTargets =
      this.pendingWatchTimeTargets.size + this.watchTimeInFlightCount;
    if (deferredWatchTimeTargets > 0) {
      logger.info(
        "ViewerMessage",
        `關機排水：${deferredWatchTimeTargets} 筆 watch-time 重算待辦延後至重啟後補撈`
      );
      this.pendingWatchTimeTargets.clear();
    }

    return { dropped };
  }

  /**
   * 關機時把 retry buffer 的項目一次性搬進 messageBuffer（4）：
   * 不等 readyAt——關機後沒有「稍後」。只搬到 MESSAGE_BATCH_MAX_SIZE 為止；
   * 失敗的批次會經正常路徑重排（retryCount +1、新的 readyAt），
   * MESSAGE_BATCH_MAX_RETRIES 封頂，不會無限轉圈。
   */
  private forcePromoteRetryMessages(): void {
    if (this.retryBuffer.length === 0) {
      return;
    }
    const room = MESSAGE_BATCH_MAX_SIZE - this.messageBuffer.length;
    if (room <= 0) {
      return;
    }
    const promoted = this.retryBuffer.splice(0, room);
    for (const entry of promoted) {
      this.messageBuffer.push(entry.message);
    }
  }

  private enqueueMessage(message: BufferedMessage): void {
    // drain 已結束，buffer 不會再被 flush；明確丟棄並記錄，
    // 而不是放進 buffer 靜默遺失。已在 drainForShutdown 以進行中筆數計入 dropped。
    if (this.messageDrainClosed) {
      this.lateDropAfterDrainCount += 1;
      logger.warn(
        "ViewerMessage",
        `關機排水結束後才到達的訊息已丟棄（累計 ${this.lateDropAfterDrainCount} 筆，` +
          `channel=${message.channelName}）`
      );
      return;
    }

    if (this.messageBuffer.length >= MESSAGE_BATCH_SOFT_THRESHOLD && !this.flushInProgress) {
      this.flushBuffers().catch((err) =>
        logger.error("ViewerMessage", "高壓狀態下刷新訊息緩衝區失敗", err)
      );
    }

    if (this.messageBuffer.length >= MESSAGE_BATCH_MAX_SIZE) {
      if (!this.flushInProgress) {
        this.flushBuffers().catch((err) =>
          logger.error("ViewerMessage", "訊息緩衝區滿載時刷新失敗", err)
        );
      }

      /* istanbul ignore next - second capacity check depends on concurrent flush timing */
      if (this.messageBuffer.length >= MESSAGE_BATCH_MAX_SIZE) {
        this.messageBuffer.shift();
        this.logOverflowDrop();
      }
    }

    this.messageBuffer.push(message);

    if (this.messageBuffer.length >= MESSAGE_BATCH_SIZE) {
      this.flushBuffers().catch((err) => logger.error("ViewerMessage", "刷新訊息緩衝區失敗", err));
      return;
    }

    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    // 關機排水進行中不再重排 timer，行程都要退出了。
    if (this.shuttingDown || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      // 先清 handle，否則 flush 進行中觸發後 scheduleFlush 永遠 return
      this.flushTimer = null;
      this.flushBuffers().catch((err) => logger.error("ViewerMessage", "刷新訊息緩衝區失敗", err));
    }, MESSAGE_BATCH_FLUSH_MS);
    this.flushTimer.unref?.();
  }

  private getRetryDelayMs(retryCount: number, maxDelayMs = RETRY_MAX_DELAY_MS): number {
    const expDelay = Math.min(RETRY_BASE_DELAY_MS * 2 ** Math.max(0, retryCount - 1), maxDelayMs);
    const jitter = Math.floor(Math.random() * RETRY_JITTER_MS);
    return expDelay + jitter;
  }

  private enqueueRetryMessages(messages: BufferedMessage[]): void {
    const now = Date.now();
    for (const message of messages) {
      if (this.retryBuffer.length >= RETRY_BUFFER_MAX_SIZE) {
        this.retryBuffer.shift();
        this.logOverflowDrop();
      }
      this.retryBuffer.push({
        message,
        // 暫時性錯誤退避上限 60 秒，DB 長期故障不每 5 秒重打
        readyAt:
          now +
          this.getRetryDelayMs(
            message.retryCount + (message.transientAttempts ?? 0),
            (message.transientAttempts ?? 0) > 0 ? 60_000 : RETRY_MAX_DELAY_MS
          ),
      });
    }
  }

  private promoteReadyRetryMessages(): void {
    if (this.retryBuffer.length === 0 || this.messageBuffer.length >= MESSAGE_BATCH_MAX_SIZE) {
      return;
    }

    const now = Date.now();
    const pending: Array<{ message: BufferedMessage; readyAt: number }> = [];

    for (const entry of this.retryBuffer) {
      if (entry.readyAt <= now && this.messageBuffer.length < MESSAGE_BATCH_MAX_SIZE) {
        this.messageBuffer.push(entry.message);
      } else {
        pending.push(entry);
      }
    }

    this.retryBuffer = pending;
  }

  /**
   * flush 進行中時回傳飛行中的 promise（而不是直接 return），
   * 關機排水才能等它跑完；新的一輪開始時才換 promise。
   */
  private flushBuffers(): Promise<void> {
    if (this.flushInProgress) {
      this.flushRequested = true;
      return this.flushPromise ?? Promise.resolve();
    }

    this.flushInProgress = true;
    this.flushPromise = this.runFlushBuffers();
    return this.flushPromise;
  }

  private async runFlushBuffers(): Promise<void> {
    this.flushRequested = false;

    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    try {
      while (true) {
        this.promoteReadyRetryMessages();
        if (this.messageBuffer.length === 0) {
          break;
        }

        const batch = this.messageBuffer.splice(0, MESSAGE_BATCH_SIZE);
        const success = await this.flushBatch(batch);
        if (!success) {
          break;
        }
      }
    } finally {
      this.flushInProgress = false;
      if (this.messageBuffer.length > 0 || this.retryBuffer.length > 0 || this.flushRequested) {
        this.flushRequested = false;
        this.scheduleFlush();
      }
    }
  }

  private async flushBatch(batch: BufferedMessage[]): Promise<boolean> {
    if (batch.length === 0) return true;

    // 6 + L2：整個 flushBatch 一個 try + 一條重排路徑。
    // 寫入前的 resolve 失敗（:633 之前 batch 已從 buffer 移除）以前會直接丟失，
    // 現在 catch 一律重排原始 batch（過濾掉的訊息下一輪再被過濾一次、重複的被
    // isRecentDuplicate 擋掉，結果無害）。
    try {
      const channelsResolvedBatch = await this.resolveChannelIds(batch);
      if (channelsResolvedBatch.length === 0) {
        return true;
      }

      const resolvedBatch = await this.resolveViewerIds(channelsResolvedBatch);
      if (resolvedBatch.length === 0) {
        return true;
      }

      const now = Date.now();
      const dedupedBatch = this.dedupeBatch(resolvedBatch, now);

      if (dedupedBatch.length === 0) {
        return true;
      }

      // INSERT + 三個聚合 upsert 在同一個 tx 裡，all-or-nothing。
      // tx 內的資格檢查用 FOR SHARE 鎖 viewer 列，與刪除 tx 第一條
      // UPDATE viewers 互斥：刪除先走，flush 等它提交後讀到 isAnonymized=true
      // 而跳過；flush 先走，刪除等到 flush 提交、再刪掉新列。ORDER BY id 只是
      // 保險（shared lock 彼此不互斥，真正互斥的只有刪除那一列的 UPDATE）。
      // timeout 取捨：FOR SHARE 可能要等一個正在跑的刪除 tx（刪重度使用者的
      // 全部訊息可能要好幾秒），給 15 秒；逾時整批重排、最多 3 次後丟棄。
      const result = await prisma.$transaction((tx) => this.persistBatch(tx, dedupedBatch), {
        maxWait: 6000,
        timeout: 15000,
      });

      // commit 之後才 mark fingerprint：維持舊行為，對 dedupedBatch 的全部訊息
      // mark（包含 ON CONFLICT 撞到的那些）；tx 失敗時不 mark，下一輪重排後
      // DB dedup 會再擋一次。
      for (const msg of dedupedBatch) {
        /* istanbul ignore next - fingerprint persistence is an internal dedup optimization */
        if (msg.fingerprint) {
          this.markFingerprintPersisted(msg.fingerprint, now);
        }
      }

      if (result === null) {
        return true;
      }

      await this.runPostCommitEffects(result);
      return true;
    } catch (error) {
      return this.requeueFailedBatch(batch, error);
    }
  }

  // 記憶體去重（AM 同批 / FM 已持久化 fingerprint）。
  // 已有 fingerprint 不重算；now 由 flushBatch 在 tx 前產生並傳入。
  private dedupeBatch(resolvedBatch: BufferedMessage[], now: number): FlushMessage[] {
    const dedupedBatch: FlushMessage[] = [];
    // 同批內 fingerprint 相同也要擋（多條 IRC 連線
    // 同時收同一則訊息時，isRecentDuplicate 只擋已寫入過的）。
    const batchFingerprints = new Set<string>();
    for (const msg of resolvedBatch) {
      const fingerprint = msg.fingerprint || this.buildMessageFingerprint(msg);
      if (batchFingerprints.has(fingerprint) || this.isRecentDuplicate(fingerprint, now)) {
        continue;
      }
      batchFingerprints.add(fingerprint);

      dedupedBatch.push({
        ...msg,
        fingerprint,
      } as FlushMessage);
    }

    return dedupedBatch;
  }

  // tx 內編排。子方法一律 await、不可吞錯，任一失敗
  // 往上拋給 flushBatch 的單一 catch 重排原始 batch（M6/L2）。
  private async persistBatch(
    tx: Prisma.TransactionClient,
    dedupedBatch: FlushMessage[]
  ): Promise<FlushBatchResult | null> {
    const eligibleBatch = await this.filterEligible(tx, dedupedBatch);
    if (eligibleBatch === null) {
      return null;
    }

    const persistedBatch = await this.insertMessages(tx, eligibleBatch);
    if (persistedBatch === null) {
      return null;
    }

    const { watchTimeTargets, messageAggIncrements, dailyStatIncrements, lifetimeIncrements } =
      buildIncrements(persistedBatch);

    // 三組 upsert 的列按 (viewerId, channelId, date) 排序：heartbeat tx
    // 也會 upsert 同樣的 daily/lifetime 列，順序不一致可能死鎖。
    const byViewerChannelDate = <T extends { viewerId: string; channelId: string; date?: Date }>(
      a: T,
      b: T
    ) =>
      a.viewerId.localeCompare(b.viewerId) ||
      a.channelId.localeCompare(b.channelId) ||
      (a.date?.getTime() ?? 0) - (b.date?.getTime() ?? 0);

    const messageAggRows = Array.from(messageAggIncrements.values()).sort(byViewerChannelDate);
    await this.upsertMessageAggs(tx, messageAggRows);

    const dailyRows = Array.from(dailyStatIncrements.values()).sort(byViewerChannelDate);
    await this.upsertDailyStats(tx, dailyRows);

    const lifetimeRows = Array.from(lifetimeIncrements.values()).sort(
      (a, b) => a.viewerId.localeCompare(b.viewerId) || a.channelId.localeCompare(b.channelId)
    );
    await this.upsertLifetimeStats(tx, lifetimeRows);

    // WN（ARC-11，方案 C-3）：重算待辦與訊息同 tx 落 DB，崩潰/部署
    // 不遺失。ON CONFLICT DO NOTHING：已有待辦時不更新 createdAt，
    // 補撈的年齡判斷才成立；重算 tx 刪除待辦與本 INSERT 同持
    // per-viewer advisory lock 序列化，不需 generation guard。
    // 排序與其他 upsert 一致，避免鎖序死結。date 以 UTC 字串 ::date
    // 傳入，不依賴 session TimeZone。持久化失敗不降級：tx 內一條
    // 語句失敗整個交易作廢，整批依既有路徑重排（缺表時靠 deploy
    // 入口的 migration 檢查擋下，見 migration 檔頭）。
    const queueRows = Array.from(watchTimeTargets.values()).sort(byViewerChannelDate);
    if (queueRows.length > 0) {
      const queueValues = queueRows.map(
        (target) =>
          Prisma.sql`(${target.viewerId}::text, ${target.channelId}::text, ${target.date
            .toISOString()
            .slice(0, 10)}::date)`
      );
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO watch_time_recalc_queue ("viewerId", "channelId", date)
        VALUES ${Prisma.join(queueValues)}
        ON CONFLICT DO NOTHING
      `);
    }

    return {
      persistedBatch,
      dailyStatIncrements,
      watchTimeTargets,
    };
  }

  // advisory lock → 資格 FOR SHARE → 清除標記過濾。
  // 鎖序與 OA/QY 獨立語句不可再細拆或重排；無合格訊息回 null。
  private async filterEligible(
    tx: Prisma.TransactionClient,
    dedupedBatch: FlushMessage[]
  ): Promise<FlushMessage[] | null> {
    const batchViewerIds = Array.from(new Set(dedupedBatch.map((msg) => msg.viewerId)));
    // 與心跳 flush、lifetime 完整重算共用 per-viewer
    // advisory lock（函式內去重排序），完整重算的無條件覆寫不會吃掉
    // 本批的 lifetime delta。鎖序 advisory → FOR SHARE 與心跳一致。
    await lockViewerWrites(tx, batchViewerIds);
    // collectChatMessages = false 的 viewer 不寫入。
    // 沒有同意記錄 = 全部同意（opt-out），所以用 NOT EXISTS；子查詢不
    // 影響 FOR SHARE 與刪除 tx 的互斥（FOR SHARE 只鎖 FROM 的 viewers）。
    const eligibleRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM viewers
      WHERE id IN (${Prisma.join(batchViewerIds.map((id) => Prisma.sql`${id}::text`))})
        AND "collectionPaused" = false
        AND "isAnonymized" = false
        AND "consentedAt" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM viewer_privacy_consents c
          WHERE c."viewerId" = viewers.id AND c."collectChatMessages" = false
        )
      ORDER BY id
      FOR SHARE
    `);
    const eligibleViewerIds = new Set(eligibleRows.map((row) => row.id));
    // 清除標記過濾。必須是 FOR SHARE 之後的獨立
    // statement——READ COMMITTED 每條 statement 新 snapshot，等鎖後
    // 才看得到清除 tx 已 commit 的 marker；併進資格查詢的 CTE 會用
    // 等鎖前的 snapshot 而漏掉。timestamp <= clearedAt 且頻道相符
    // 訊息 timestamp 來自 Twitch tmi-sent-ts、clearedAt 為 DB
    // clock_timestamp，時鐘來源不同，比對加 10 秒容差
    // （marker.channelId null = 全部）者丟棄，不進 INSERT/聚合。
    // fingerprint 仍會標 persisted（dedupedBatch 全標），重複副本
    // 反正也會被 marker 擋，無害。
    const MARKER_CLOCK_TOLERANCE_MS = 10_000;
    const minTimestamp = new Date(
      Math.min(...dedupedBatch.map((msg) => new Date(msg.timestamp).getTime())) -
        MARKER_CLOCK_TOLERANCE_MS
    );
    const clearMarkers = await tx.$queryRaw<
      Array<{ viewerId: string; channelId: string | null; clearedAt: Date }>
    >(Prisma.sql`
      SELECT "viewerId", "channelId", "clearedAt"
      FROM viewer_message_clear_markers
      WHERE "viewerId" IN (${Prisma.join(batchViewerIds.map((id) => Prisma.sql`${id}::text`))})
        AND "clearedAt" >= ${minTimestamp}::timestamptz
    `);
    const eligibleBatch = dedupedBatch.filter(
      (msg) =>
        eligibleViewerIds.has(msg.viewerId) &&
        !clearMarkers.some(
          (marker) =>
            marker.viewerId === msg.viewerId &&
            (marker.channelId === null || marker.channelId === msg.channelId) &&
            new Date(msg.timestamp).getTime() <=
              new Date(marker.clearedAt).getTime() + MARKER_CLOCK_TOLERANCE_MS
        )
    );
    if (eligibleBatch.length === 0) {
      return null;
    }

    return eligibleBatch;
  }

  // INSERT 原始訊息（DB dedup），回實際落地的
  // persistedBatch；全被 ON CONFLICT 擋下時回 null。
  private async insertMessages(
    tx: Prisma.TransactionClient,
    eligibleBatch: FlushMessage[]
  ): Promise<FlushMessage[] | null> {
    const messageValues = eligibleBatch.map(
      (msg) =>
        Prisma.sql`(${msg.fingerprint}::text, ${msg.viewerId}::text, ${msg.channelId}::text, ${msg.messageText}::text, ${msg.messageType}::text, ${msg.timestamp}::timestamptz, ${msg.badges}::text, ${msg.emotesUsed}::text, ${msg.bitsAmount}::integer, CURRENT_TIMESTAMP)`
    );

    // 先落地原始訊息（DB dedup），與後續聚合在同一個 tx 內
    const insertedRows = await tx.$queryRaw<Array<{ messageDedupKey: string }>>(Prisma.sql`
      WITH src (
        "messageDedupKey",
        "viewerId",
        "channelId",
        "messageText",
        "messageType",
        timestamp,
        badges,
        "emotesUsed",
        "bitsAmount",
        "createdAt"
      ) AS (
        VALUES ${Prisma.join(messageValues)}
      )
      INSERT INTO viewer_channel_messages (
        id,
        "messageDedupKey",
        "viewerId",
        "channelId",
        "messageText",
        "messageType",
        timestamp,
        badges,
        "emotesUsed",
        "bitsAmount",
        "createdAt"
      )
      SELECT
        gen_random_uuid()::text AS id,
        src."messageDedupKey",
        src."viewerId",
        src."channelId",
        src."messageText",
        src."messageType",
        src.timestamp,
        src.badges,
        src."emotesUsed",
        src."bitsAmount",
        src."createdAt"
      FROM src
      WHERE 1 = 1
      ON CONFLICT("messageDedupKey") DO NOTHING
      RETURNING "messageDedupKey"
    `);

    const insertedDedupKeys = new Set(insertedRows.map((row) => row.messageDedupKey));
    const persistedBatch =
      insertedRows.length >= eligibleBatch.length
        ? eligibleBatch
        : eligibleBatch.filter(
            (msg) => !!msg.fingerprint && insertedDedupKeys.has(msg.fingerprint)
          );

    if (persistedBatch.length === 0) {
      return null;
    }

    return persistedBatch;
  }

  private async upsertMessageAggs(
    tx: Prisma.TransactionClient,
    messageAggRows: MessageAggIncrement[]
  ): Promise<void> {
    /* istanbul ignore next - large SQL upsert block is validated via higher-level flush tests */
    if (messageAggRows.length > 0) {
      const aggValues = messageAggRows.map(
        (agg) =>
          Prisma.sql`(${agg.viewerId}::text, ${agg.channelId}::text, ${agg.date}::timestamptz, ${agg.totalMessages}::integer, ${
            agg.chatMessages
          }::integer, ${agg.subscriptions}::integer, ${agg.cheers}::integer, ${agg.giftSubs}::integer, ${agg.raids}::integer, ${agg.totalBits}::integer)`
      );

      await tx.$executeRaw(Prisma.sql`
        WITH src (
          "viewerId",
          "channelId",
          date,
          "totalMessages",
          "chatMessages",
          subscriptions,
          cheers,
          "giftSubs",
          raids,
          "totalBits"
        ) AS (
          VALUES ${Prisma.join(aggValues)}
        )
        INSERT INTO viewer_channel_message_daily_aggs (
          id,
          "viewerId",
          "channelId",
          date,
          "totalMessages",
          "chatMessages",
          subscriptions,
          cheers,
          "giftSubs",
          raids,
          "totalBits",
          "updatedAt"
        )
        SELECT
          gen_random_uuid()::text AS id,
          src."viewerId",
          src."channelId",
          src.date,
          src."totalMessages",
          src."chatMessages",
          src.subscriptions,
          src.cheers,
          src."giftSubs",
          src.raids,
          src."totalBits",
          CURRENT_TIMESTAMP
        FROM src
        WHERE 1 = 1
        ON CONFLICT("viewerId", "channelId", date) DO UPDATE SET
          "totalMessages" = viewer_channel_message_daily_aggs."totalMessages" + excluded."totalMessages",
          "chatMessages" = viewer_channel_message_daily_aggs."chatMessages" + excluded."chatMessages",
          subscriptions = viewer_channel_message_daily_aggs.subscriptions + excluded.subscriptions,
          cheers = viewer_channel_message_daily_aggs.cheers + excluded.cheers,
          "giftSubs" = viewer_channel_message_daily_aggs."giftSubs" + excluded."giftSubs",
          raids = viewer_channel_message_daily_aggs.raids + excluded."raids",
          "totalBits" = COALESCE(viewer_channel_message_daily_aggs."totalBits", 0) + COALESCE(excluded."totalBits", 0),
          "updatedAt" = CURRENT_TIMESTAMP
      `);
    }
  }

  private async upsertDailyStats(
    tx: Prisma.TransactionClient,
    dailyRows: DailyStatIncrement[]
  ): Promise<void> {
    /* istanbul ignore next - large SQL upsert block is validated via higher-level flush tests */
    if (dailyRows.length > 0) {
      const dailyValues = dailyRows.map(
        (daily) =>
          Prisma.sql`(${daily.viewerId}::text, ${daily.channelId}::text, ${daily.date}::timestamptz, ${daily.messageCount}::integer, ${daily.emoteCount}::integer)`
      );

      await tx.$executeRaw(Prisma.sql`
        WITH src (
          "viewerId",
          "channelId",
          date,
          "messageCount",
          "emoteCount"
        ) AS (
          VALUES ${Prisma.join(dailyValues)}
        )
        INSERT INTO viewer_channel_daily_stats (
          id,
          "viewerId",
          "channelId",
          date,
          "watchSeconds",
          "messageCount",
          "emoteCount",
          source,
          "createdAt",
          "updatedAt"
        )
        SELECT
          gen_random_uuid()::text AS id,
          src."viewerId",
          src."channelId",
          src.date,
          0,
          src."messageCount",
          src."emoteCount",
          'chat',
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        FROM src
        WHERE 1 = 1
        ON CONFLICT("viewerId", "channelId", date) DO UPDATE SET
          "messageCount" = viewer_channel_daily_stats."messageCount" + excluded."messageCount",
          "emoteCount" = viewer_channel_daily_stats."emoteCount" + excluded."emoteCount",
          "updatedAt" = CURRENT_TIMESTAMP
      `);
    }
  }

  private async upsertLifetimeStats(
    tx: Prisma.TransactionClient,
    lifetimeRows: LifetimeIncrement[]
  ): Promise<void> {
    // lifetime 的 first/lastWatchedAt 依 CJ 定義只計 watchSeconds > 0
    // 的觀看日，由 aggregator 寫入。以前這裡用聊天時間寫這兩欄（insert 兩欄都填、
    // conflict 時推進 lastWatchedAt），純聊天的配對會有聊天時間的值，與完整重算結果
    // 不一致。現在 insert 寫 NULL、conflict 不更新這兩欄。既有被聊天時間污染的值
    // 不會自己修正，部署後需跑一次 runLifetimeStatsUpdate(true)（見 README）。
    /* istanbul ignore next - large SQL upsert block is validated via higher-level flush tests */
    if (lifetimeRows.length > 0) {
      const lifetimeValues = lifetimeRows.map(
        (lifetime) =>
          Prisma.sql`(${lifetime.viewerId}::text, ${lifetime.channelId}::text, ${lifetime.totalMessages}::integer, ${
            lifetime.totalChatMessages
          }::integer, ${lifetime.totalSubscriptions}::integer, ${lifetime.totalCheers}::integer, ${lifetime.totalBits}::integer)`
      );

      await tx.$executeRaw(Prisma.sql`
        WITH src (
          "viewerId",
          "channelId",
          "totalMessages",
          "totalChatMessages",
          "totalSubscriptions",
          "totalCheers",
          "totalBits"
        ) AS (
          VALUES ${Prisma.join(lifetimeValues)}
        )
        INSERT INTO viewer_channel_lifetime_stats (
          id,
          "viewerId",
          "channelId",
          "totalWatchTimeMinutes",
          "totalSessions",
          "avgSessionMinutes",
          "firstWatchedAt",
          "lastWatchedAt",
          "totalMessages",
          "totalChatMessages",
          "totalSubscriptions",
          "totalCheers",
          "totalBits",
          "trackingStartedAt",
          "trackingDays",
          "longestStreakDays",
          "currentStreakDays",
          "activeDaysLast30",
          "activeDaysLast90",
          "mostActiveMonthCount",
          "createdAt",
          "updatedAt"
        )
        SELECT
          gen_random_uuid()::text AS id,
          src."viewerId",
          src."channelId",
          0,
          0,
          0,
          NULL,
          NULL,
          src."totalMessages",
          src."totalChatMessages",
          src."totalSubscriptions",
          src."totalCheers",
          src."totalBits",
          CURRENT_TIMESTAMP,
          0,
          0,
          0,
          0,
          0,
          0,
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        FROM src
        WHERE 1 = 1
        ON CONFLICT("viewerId", "channelId") DO UPDATE SET
          "totalMessages" = viewer_channel_lifetime_stats."totalMessages" + excluded."totalMessages",
          "totalChatMessages" = viewer_channel_lifetime_stats."totalChatMessages" + excluded."totalChatMessages",
          "totalSubscriptions" = viewer_channel_lifetime_stats."totalSubscriptions" + excluded."totalSubscriptions",
          "totalCheers" = viewer_channel_lifetime_stats."totalCheers" + excluded."totalCheers",
          "totalBits" = viewer_channel_lifetime_stats."totalBits" + excluded."totalBits",
          "updatedAt" = CURRENT_TIMESTAMP
      `);
    }
  }

  // commit 後副作用自帶 try/catch，失敗仍回 true 不重排。
  private async runPostCommitEffects(result: FlushBatchResult): Promise<void> {
    // commit 之後的副作用另外包 try/catch：資料已落地，這些失敗不該觸發整批
    // 重排（否則 flushBuffers 會 break、整個 flush 迴圈停下來）。
    try {
      this.enqueueWatchTimeTargets(result.watchTimeTargets.values());

      const viewerDeltaMap = new Map<string, Map<string, number>>();
      const affectedViewerIds = new Set<string>();

      for (const daily of result.dailyStatIncrements.values()) {
        if (daily.messageCount <= 0) {
          continue;
        }

        affectedViewerIds.add(daily.viewerId);
        const perViewer = viewerDeltaMap.get(daily.viewerId) || new Map<string, number>();
        perViewer.set(daily.channelId, (perViewer.get(daily.channelId) || 0) + daily.messageCount);
        viewerDeltaMap.set(daily.viewerId, perViewer);
      }

      for (const [viewerId, perChannel] of viewerDeltaMap.entries()) {
        const updates = Array.from(perChannel.entries()).map(([channelId, messageCountDelta]) => ({
          channelId,
          messageCountDelta,
        }));

        if (updates.length === 1) {
          webSocketGateway.emitViewerStats(viewerId, updates[0]);
        } else {
          webSocketGateway.emitViewerStatsBatch(viewerId, updates);
        }
      }

      for (const viewerId of affectedViewerIds) {
        await cacheManager.invalidateTag(`viewer:${viewerId}`);
      }
    } catch (sideEffectError) {
      logger.error(
        "ViewerMessage",
        "批次寫入 commit 後副作用失敗（資料已落地，不重排）",
        sideEffectError
      );
    }
  }

  // 唯一重排路徑，重排原始 batch（QP/QR 暫時性錯誤
  // 只增 transientAttempts、不消耗丟棄上限）。
  private requeueFailedBatch(batch: BufferedMessage[], error: unknown): boolean {
    logger.error("ViewerMessage", "批次寫入訊息失敗", error);

    // all-or-nothing，失敗時什麼都沒落地，整批重排。
    // 重排原始 batch（不是 dedupedBatch）：resolve 階段就拋錯時 dedupedBatch
    // 還沒產生；被過濾掉的訊息下一輪再被過濾一次。
    // 死鎖等暫時性錯誤不消耗丟棄上限（retryCount 不遞增），
    // 但 transientAttempts 遞增拉長退避，避免 DB 長期故障時每 5 秒重打
    const transient = isTransientDbError(error);
    const retryableMessages = batch
      .map((message) => ({
        ...message,
        retryCount: transient ? message.retryCount : message.retryCount + 1,
        transientAttempts: transient
          ? (message.transientAttempts ?? 0) + 1
          : message.transientAttempts,
      }))
      .filter((message) => message.retryCount <= MESSAGE_BATCH_MAX_RETRIES);

    const droppedMessages = batch.length - retryableMessages.length;

    if (retryableMessages.length > 0) {
      this.enqueueRetryMessages(retryableMessages);
    }

    if (droppedMessages > 0) {
      logger.error(
        "ViewerMessage",
        `${droppedMessages} 筆訊息在重試 ${MESSAGE_BATCH_MAX_RETRIES} 次後仍失敗，已放棄寫入`
      );
    }

    this.scheduleFlush();
    return false;
  }
}

export const viewerMessageRepository = new ViewerMessageRepository();
