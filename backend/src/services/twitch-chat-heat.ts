import { logger } from "../utils/logger";
import { prisma } from "../db/prisma";
import { webSocketGateway } from "./websocket.gateway";

// ADT（rescore-2 #1）：自 twitch-chat.service 拆出，行為與原版完全相同。
// 聊天熱度追蹤、channelId 快取與定期清理。cleanup interval callback
// 經同步 callback 回 facade 動態分派（prototype spy 行為不變）。

// ========== 熱度追蹤設定 ==========
const HEAT_WINDOW_MS = 5000; // 5秒視窗
const HEAT_THRESHOLD_MSG = 50; // 5秒內超過50則訊息視為有熱度
const HEAT_COOLDOWN_MS = 30000; // 冷卻時間 30秒
const HEAT_CLEANUP_INTERVAL_MS = 30000; // 每 30 秒清理一次過期熱度資料
const HEAT_STALE_THRESHOLD_MS = 30000; // 超過 30 秒沒活動即視為過期

// P1 Fix: channelIdCache 大小限制（避免無限增長）
const MAX_CHANNEL_ID_CACHE_SIZE = 500;

// P0 Memory Safety: 時間戳數組最大長度限制（避免高流量頻道記憶體洩漏）
const MAX_TIMESTAMPS_PER_CHANNEL = 1000;

export interface ChatHeatDeps {
  cleanupStaleHeatData: () => void;
}

export class ChatHeatTracker {
  // 熱度追蹤：channelName -> timestamps[]
  messageTimestamps: Map<string, number[]> = new Map();
  // 熱度視窗起點索引：channelName -> startIndex（避免每則訊息都 splice/findIndex）
  heatWindowStartIndex: Map<string, number> = new Map();
  // 熱度冷卻：channelName -> lastAlertTime
  lastHeatAlert: Map<string, number> = new Map();
  // P1 Memory: Cleanup interval reference
  cleanupInterval: NodeJS.Timeout | null = null;
  // P1 Optimization: channelName -> channelId cache for room-based broadcasting
  channelIdCache: Map<string, string> = new Map();
  // 查無頻道的負快取（channelName -> 到期 epoch ms）與
  // in-flight 查詢合併。bot 殘留在 DB 已無 Channel 列的聊天室時，熱度
  // 路徑每則訊息都打一次 findFirst；負快取 60 秒 + 合併同時查詢擋下。
  channelIdNegativeCache: Map<string, number> = new Map();
  channelIdInFlight: Map<string, Promise<string | null>> = new Map();

  constructor(private deps: ChatHeatDeps) {}

  // disconnect 時停掉定期清理（無 chatClient 時也停，熱度 Map 保留）。
  stopCleanupInterval(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  // disconnect 且有 chatClient 時清空熱度與 channelId 追蹤資料。
  clearHeatData(): void {
    this.messageTimestamps.clear();
    this.heatWindowStartIndex.clear();
    this.lastHeatAlert.clear();
    this.channelIdCache.clear();
    this.channelIdNegativeCache.clear();
    this.channelIdInFlight.clear();
  }

  // 背景重試後重新初始化時重開清理 interval（disconnect 已停掉時），
  // 否則熱度追蹤的 Map 會無限增長。
  ensureCleanupInterval(): void {
    if (!this.cleanupInterval) {
      this.startCleanupInterval();
    }
  }

  /**
   * P1 Memory: Periodic cleanup of stale heat tracking data
   * Prevents messageTimestamps and lastHeatAlert Maps from growing unbounded
   */
  startCleanupInterval(): void {
    this.cleanupInterval = setInterval(() => {
      this.deps.cleanupStaleHeatData();
    }, HEAT_CLEANUP_INTERVAL_MS);

    // Don't prevent Node.js from exiting
    if (this.cleanupInterval.unref) {
      this.cleanupInterval.unref();
    }
  }

  /**
   * P1 Memory: Clean up heat tracking data for inactive channels
   */
  cleanupStaleHeatData(): void {
    const now = Date.now();
    const staleThreshold = now - HEAT_STALE_THRESHOLD_MS;
    let cleanedChannels = 0;

    // Clean messageTimestamps - remove channels with no recent activity
    for (const [channelName, timestamps] of this.messageTimestamps.entries()) {
      // If no timestamps or all timestamps are old, remove the entry
      if (timestamps.length === 0 || timestamps[timestamps.length - 1] < staleThreshold) {
        this.messageTimestamps.delete(channelName);
        this.heatWindowStartIndex.delete(channelName);
        this.lastHeatAlert.delete(channelName); // Also clean alert tracking
        this.channelIdCache.delete(channelName); // Also clean channelId cache
        this.channelIdNegativeCache.delete(channelName);
        cleanedChannels++;
      }
    }

    // Clean orphaned lastHeatAlert entries (channels not in messageTimestamps)
    for (const channelName of this.lastHeatAlert.keys()) {
      if (!this.messageTimestamps.has(channelName)) {
        this.lastHeatAlert.delete(channelName);
      }
    }

    // 清掉到期的負快取，避免陌生頻道名累積
    for (const [channelName, expiresAt] of this.channelIdNegativeCache.entries()) {
      if (expiresAt <= now) {
        this.channelIdNegativeCache.delete(channelName);
      }
    }

    if (cleanedChannels > 0) {
      logger.debug(
        "Twurple Chat",
        `已清理 ${cleanedChannels} 個非活躍頻道的聊天室熱度資料，` +
          `目前仍追蹤 ${this.messageTimestamps.size} 個頻道`
      );
    }
  }

  /**
   * P1 Optimization: Get channelId from cache or database
   * P1 Fix: Implements LRU-like eviction when cache exceeds MAX_CHANNEL_ID_CACHE_SIZE
   */
  async getChannelId(channelName: string): Promise<string | null> {
    const normalizedName = channelName.toLowerCase();

    // Check cache first - if found, refresh by re-setting (LRU behavior)
    const cached = this.channelIdCache.get(normalizedName);
    if (cached) {
      // Move to end (most recently used) by deleting and re-adding
      this.channelIdCache.delete(normalizedName);
      this.channelIdCache.set(normalizedName, cached);
      return cached;
    }

    // 負快取未到期直接回 null，不打 DB
    const negativeExpiresAt = this.channelIdNegativeCache.get(normalizedName);
    if (negativeExpiresAt !== undefined && negativeExpiresAt > Date.now()) {
      return null;
    }

    // 同頻道同時查詢合併成一次
    const inFlight = this.channelIdInFlight.get(normalizedName);
    if (inFlight) {
      return inFlight;
    }

    const query = (async (): Promise<string | null> => {
      try {
        const channel = await prisma.channel.findFirst({
          where: { channelName: normalizedName },
          orderBy: [{ isMonitored: "desc" }, { updatedAt: "desc" }], // 同名舊頻道不可搶先
          select: { id: true },
        });

        if (channel) {
          this.channelIdNegativeCache.delete(normalizedName);
          // P1 Fix: Evict oldest entries if cache is full (LRU eviction)
          if (this.channelIdCache.size >= MAX_CHANNEL_ID_CACHE_SIZE) {
            const oldestKey = this.channelIdCache.keys().next().value;
            if (oldestKey) {
              this.channelIdCache.delete(oldestKey);
            }
          }
          this.channelIdCache.set(normalizedName, channel.id);
          return channel.id;
        }

        // 查無頻道：寫 60 秒負快取（DB 錯誤不寫，見 catch）
        if (this.channelIdNegativeCache.size >= MAX_CHANNEL_ID_CACHE_SIZE) {
          const oldestKey = this.channelIdNegativeCache.keys().next().value;
          if (oldestKey) {
            this.channelIdNegativeCache.delete(oldestKey);
          }
        }
        this.channelIdNegativeCache.set(normalizedName, Date.now() + 60_000);
      } catch (error) {
        logger.error("Twurple Chat", `查詢 channelId 失敗：${channelName}`, error);
      }
      return null;
    })();

    this.channelIdInFlight.set(normalizedName, query);
    try {
      return await query;
    } finally {
      // in-flight 必須清除，失敗結果不能被後來者共用
      this.channelIdInFlight.delete(normalizedName);
    }
  }

  // ... (省略 initialize 等方法，保持不變)

  // ... (保留 initialize method)

  /**
   * 檢測聊天室熱度
   * P1 Optimization: Now uses room-based broadcasting with channelId
   */
  // 訊息內容不再進入熱度推播（僅計數），保留參數以維持呼叫端簽章
  async checkChatHeat(channelName: string, _text: string): Promise<void> {
    const now = Date.now();

    // 獲取該頻道的訊息時間戳
    const timestamps = this.messageTimestamps.get(channelName) || [];
    if (!this.messageTimestamps.has(channelName)) {
      this.messageTimestamps.set(channelName, timestamps);
      this.heatWindowStartIndex.set(channelName, 0);
    }

    // 加入當前訊息時間
    timestamps.push(now);

    // P0 Memory Safety: 限制數組大小，避免高流量頻道記憶體洩漏
    if (timestamps.length > MAX_TIMESTAMPS_PER_CHANNEL) {
      const overflowCount = timestamps.length - MAX_TIMESTAMPS_PER_CHANNEL;
      if (overflowCount > 0) {
        const currentStartIndex = this.heatWindowStartIndex.get(channelName) || 0;
        const nextStartIndex = Math.max(0, currentStartIndex - overflowCount);
        timestamps.splice(0, overflowCount);
        this.heatWindowStartIndex.set(channelName, nextStartIndex);
      }
    }

    // 移動視窗起點（避免每則訊息都 findIndex + splice）
    const validStart = now - HEAT_WINDOW_MS;
    let startIndex = this.heatWindowStartIndex.get(channelName) || 0;

    while (startIndex < timestamps.length && timestamps[startIndex] < validStart) {
      startIndex += 1;
    }

    // 定期壓縮陣列，避免頭部已過期資料長期佔用記憶體
    if (startIndex > 0 && (startIndex >= 128 || startIndex > timestamps.length / 2)) {
      timestamps.splice(0, startIndex);
      startIndex = 0;
    }

    this.heatWindowStartIndex.set(channelName, startIndex);
    const windowCount = timestamps.length - startIndex;

    // 檢查是否超過閾值
    if (windowCount >= HEAT_THRESHOLD_MSG) {
      const lastAlert = this.lastHeatAlert.get(channelName) || 0;

      // 檢查是否在冷卻時間內
      if (now - lastAlert > HEAT_COOLDOWN_MS) {
        // 冷卻在 await 前先設，同波訊息不會各自查詢/
        // 重複推播；查無頻道或 DB 錯誤時冷卻仍生效，屬刻意節流。
        this.lastHeatAlert.set(channelName, now);
        // Get channelId for room-based broadcasting
        const channelId = await this.getChannelId(channelName);
        if (!channelId) {
          logger.debug("Chat Heat", `略過聊天室熱度提醒：找不到頻道 ${channelName}`);
          return;
        }

        // 觸發熱度警報！
        logger.debug(
          "Chat Heat",
          `🔥 頻道 ${channelName} 聊天熱度正在升高！（5 秒內 ${windowCount} 則訊息）`
        );

        // 不再附帶第三方聊天者訊息片段（避免繞過同意/暫停廣播給整個房間）
        webSocketGateway.broadcastChatHeat({
          channelId,
          channelName,
          heatLevel: windowCount,
        });
      }
    }
  }
}
