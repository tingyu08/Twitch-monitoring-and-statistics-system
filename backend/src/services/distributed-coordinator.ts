/**
 * Distributed Listener Coordinator
 *
 * 多實例協調器，確保同一個頻道不會被多個實例重複監聽。
 *
 * 策略：
 * - 使用資料庫作為分佈式鎖
 * - 每個實例有唯一 ID
 * - 定期心跳更新，超時自動釋放
 * - 支援 Redis (可選，效能更好)
 */

import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { API_TIMEOUT_MS, TimeoutError, withTimeout } from "../utils/timeout.utils";
import { randomUUID } from "node:crypto";
import { readEnv } from "../config/env-schema";

// ========== 配置常數 ==========

const INSTANCE_ID = readEnv("INSTANCE_ID") ?? `instance-${randomUUID().slice(0, 8)}`;
const HEARTBEAT_INTERVAL_MS = 30 * 1000; // 30 秒
const LOCK_TIMEOUT_MS = 60 * 1000; // 60 秒無心跳視為死亡
const MAX_CHANNELS_PER_INSTANCE = 80;
// ZN：心跳重搶迴圈總預算，逾時剩餘頻道留下一輪心跳，
// 避免多頻道逐台等待擋住其他鎖續約
const REACQUIRE_BUDGET_MS = 10 * 1000;

// ========== 類型定義 ==========

interface ChannelLock {
  channelId: string;
  instanceId: string;
  lastHeartbeat: Date;
  acquiredAt: Date;
}

interface InstanceInfo {
  instanceId: string;
  channelCount: number;
  lastHeartbeat: Date;
  isHealthy: boolean;
}

// ========== 分佈式協調器 ==========

export class DistributedListenerCoordinator {
  private instanceId: string;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private acquiredChannels: Set<string> = new Set();
  // 每頻道取得世代，遺失判定只處理快照後未被重新取得者
  private acquireGenerations: Map<string, number> = new Map();
  private generationCounter = 0;
  private releaseAllEpoch = 0;
  private onLockLost: ((channelId: string) => void) | null = null;
  private heartbeatInFlight = false;
  private startPromise: Promise<void> | null = null;
  private heartbeatPromise: Promise<void> | null = null;
  private stopping = false;
  private isStarted = false;
  private lastCleanupAt = 0;
  // 取鎖 DB 錯誤節流 warn 狀態
  private lastAcquireLockErrorLogAt = 0;
  private suppressedAcquireLockErrors = 0;

  constructor() {
    this.instanceId = INSTANCE_ID;
  }

  /**
   * 獲取當前實例 ID
   */
  public getInstanceId(): string {
    return this.instanceId;
  }

  // channelId 實際存頻道 login（小寫、去 #），與 CLM 正規化一致
  private normalize(channelId: string): string {
    return channelId.toLowerCase().replace(/^#/, "");
  }

  public isHeld(channelId: string): boolean {
    return this.acquiredChannels.has(this.normalize(channelId));
  }

  public setOnLockLost(handler: ((channelId: string) => void) | null): void {
    this.onLockLost = handler;
  }

  /**
   * 啟動協調器
   */
  public async start(): Promise<void> {
    if (this.isStarted) return;
    // 並發 start 共用同一 promise，避免雙心跳 interval 洩漏
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInner().catch((error) => {
      this.startPromise = null;
      throw error;
    });
    return this.startPromise;
  }

  private async startInner(): Promise<void> {
    this.stopping = false;

    logger.info("DistributedCoordinator", `Starting with instance ID: ${this.instanceId}`);

    // 確保資料表存在
    await this.ensureTablesExist();

    // 註冊實例
    await this.registerInstance();

    // 啟動心跳
    this.startHeartbeat();

    this.isStarted = true;
  }

  /**
   * 停止協調器
   */
  public async stop(): Promise<void> {
    if (!this.isStarted) return;

    logger.info("DistributedCoordinator", "Stopping...");

    // 先標停止並等進行中心跳結束，避免 upsert/重搶落在放鎖之後
    this.stopping = true;
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.heartbeatPromise) {
      await this.heartbeatPromise.catch((): void => undefined);
    }

    // 釋放所有頻道鎖
    await this.releaseAllChannels();

    // 移除實例註冊
    await this.unregisterInstance();

    this.isStarted = false;
    this.startPromise = null; // stop 後可重新 start
  }

  /**
   * 嘗試獲取頻道監聽權
   */
  public async tryAcquireChannel(rawChannelId: string): Promise<boolean> {
    const channelId = this.normalize(rawChannelId);
    try {
      // 未 start 就沒有心跳續約，取鎖也會過期被接管，直接拒絕
      if (!this.isStarted && !this.acquiredChannels.has(channelId)) {
        return false;
      }
      // 檢查是否已持有
      if (this.acquiredChannels.has(channelId)) {
        return true;
      }

      // 檢查本實例是否已達上限
      if (this.acquiredChannels.size >= MAX_CHANNELS_PER_INSTANCE) {
        logger.warn(
          "DistributedCoordinator",
          `Instance ${this.instanceId} reached max channels (${MAX_CHANNELS_PER_INSTANCE})`
        );
        return false;
      }

      // 取鎖期間 releaseAll 發生就放掉剛取得的鎖，不擋其他實例接手
      const epochAtStart = this.releaseAllEpoch;
      const acquired = (await this.acquireLock(channelId)) === "acquired";
      if (acquired && epochAtStart !== this.releaseAllEpoch) {
        await this.releaseLock(channelId).catch((): void => undefined);
        return false;
      }
      if (acquired) {
        this.acquiredChannels.add(channelId);
        this.acquireGenerations.set(channelId, ++this.generationCounter);
        logger.info(
          "DistributedCoordinator",
          `Acquired channel: ${channelId} (total: ${this.acquiredChannels.size})`
        );
      }

      return acquired;
    } catch (error) {
      logger.error("DistributedCoordinator", `Failed to acquire channel: ${channelId}`, error);
      return false;
    }
  }

  /**
   * 釋放頻道監聽權
   */
  public async releaseChannel(rawChannelId: string): Promise<void> {
    const channelId = this.normalize(rawChannelId);
    // 先同步移出集合再刪 DB，避免空窗內 tryAcquire 誤判已持有
    this.acquiredChannels.delete(channelId);
    this.acquireGenerations.delete(channelId);
    try {
      await this.releaseLock(channelId);
      logger.info(
        "DistributedCoordinator",
        `Released channel: ${channelId} (total: ${this.acquiredChannels.size})`
      );
    } catch (error) {
      logger.error("DistributedCoordinator", `Failed to release channel: ${channelId}`, error);
    }
  }

  /**
   * 獲取當前持有的頻道列表
   */
  public getAcquiredChannels(): string[] {
    return Array.from(this.acquiredChannels);
  }

  /**
   * 獲取所有實例資訊
   *
   * ZW：5 秒逾時且失敗 throw——舊版無逾時又 catch 回 []，
   * 管理頁把「查詢失敗/卡死」顯示成「沒有任何實例」。
   * 唯一呼叫端 /api/health/distributed 以 500 明確呈現失敗；
   * 本方法不 log，避免與 handler 重複記錄同一錯誤。
   * 列數有界（每實例一列、心跳清理過期列），SHORT 足夠。
   */
  public async getAllInstances(): Promise<InstanceInfo[]> {
    // P1 Fix: 只查詢需要的欄位
    const instances = await withTimeout(
      prisma.listenerInstance.findMany({
        select: {
          instanceId: true,
          channelCount: true,
          lastHeartbeat: true,
        },
      }),
      API_TIMEOUT_MS.SHORT,
      "getAllInstances timed out"
    );
    const now = new Date();

    return instances.map((inst) => ({
      instanceId: inst.instanceId,
      channelCount: inst.channelCount,
      lastHeartbeat: inst.lastHeartbeat,
      isHealthy: now.getTime() - inst.lastHeartbeat.getTime() < LOCK_TIMEOUT_MS,
    }));
  }

  /**
   * 獲取頻道鎖定資訊（ZW：逾時/失敗語意同 getAllInstances；
   * 列數上限為每實例 MAX_CHANNELS_PER_INSTANCE 把鎖）
   */
  public async getChannelLocks(): Promise<ChannelLock[]> {
    // P1 Fix: 只查詢需要的欄位
    const locks = await withTimeout(
      prisma.channelListenerLock.findMany({
        select: {
          channelId: true,
          instanceId: true,
          lastHeartbeat: true,
          acquiredAt: true,
        },
      }),
      API_TIMEOUT_MS.SHORT,
      "getChannelLocks timed out"
    );
    return locks.map((lock) => ({
      channelId: lock.channelId,
      instanceId: lock.instanceId,
      lastHeartbeat: lock.lastHeartbeat,
      acquiredAt: lock.acquiredAt,
    }));
  }

  // ========== 私有方法 ==========

  /**
   * 確保需要的資料表存在
   */
  private async ensureTablesExist(): Promise<void> {
    // Prisma 會自動創建表，這裡只是確認連接正常
    try {
      // ZE：唯讀查詢包 30 秒逾時——語句執行中卡死時 start 永不
      // 返回、CLM 退避重試永不觸發、unified initialize 全擋住；
      // 逾時 throw 走 CLM 既有重試。AEM（ADP 後）：主池
      // statement_timeout 預設 60 秒封頂，30 秒 app 逾時先釋放
      // start；env 設 0 且 role 無預設或網路停滯時無 DB 封頂。
      // 等鎖由 lock_timeout 20 秒先切，30 秒只抓執行/網路停滯。
      // 被放棄查詢占一條池連線至封頂（網路停滯不受限）。
      await withTimeout(
        prisma.$queryRaw`SELECT 1`,
        API_TIMEOUT_MS.LONG,
        "ensureTablesExist timed out"
      );
    } catch (error) {
      logger.error("DistributedCoordinator", "Database connection failed", error);
      throw error;
    }
  }

  /**
   * 註冊實例
   */
  private async registerInstance(): Promise<void> {
    try {
      // ZE：冪等 upsert 包 30 秒逾時——卡住不返回時 start 擋在
      // 心跳啟動前；逾時走既有 catch 只 log、照常 startHeartbeat，
      // 心跳 upsert 自行重新註冊。被放棄寫入晚到無害。
      await withTimeout(
        prisma.listenerInstance.upsert({
          where: { instanceId: this.instanceId },
          create: {
            instanceId: this.instanceId,
            channelCount: 0,
            lastHeartbeat: new Date(),
            startedAt: new Date(),
          },
          update: {
            lastHeartbeat: new Date(),
            channelCount: this.acquiredChannels.size,
          },
        }),
        API_TIMEOUT_MS.LONG,
        "registerInstance timed out"
      );
    } catch (error) {
      logger.error("DistributedCoordinator", "Failed to register instance", error);
    }
  }

  /**
   * 移除實例註冊
   */
  private async unregisterInstance(): Promise<void> {
    try {
      // ZN：5 秒逾時＋lastHeartbeat 條件——被放棄的刪除晚到時
      // 不可刪掉同 instanceId 重新 start 後心跳更新過的註冊列
      await withTimeout(
        prisma.listenerInstance.deleteMany({
          where: { instanceId: this.instanceId, lastHeartbeat: { lte: new Date() } },
        }),
        API_TIMEOUT_MS.SHORT,
        "unregisterInstance timed out"
      );
    } catch (error) {
      logger.warn("DistributedCoordinator", "Failed to unregister instance", error);
    }
  }

  /**
   * 獲取頻道鎖
   */
  // 單一條件式 upsert 取鎖（自己持有或過期才接管），
  // 不撞主鍵、不產生 DB ERROR 日誌；區分被持有與 DB 錯誤
  private async acquireLock(
    channelId: string,
    timeoutMs: number = API_TIMEOUT_MS.LONG
  ): Promise<"acquired" | "held" | "error" | "timeout"> {
    const now = new Date();
    const timeout = new Date(now.getTime() - LOCK_TIMEOUT_MS);
    try {
      // ZE/ZN：取鎖包逾時（tryAcquire 30 秒、心跳重搶 5 秒）——
      // 卡住擋 initializing／心跳；逾時回 "timeout" 供心跳跳過
      // 本輪其餘段，5 分鐘健康檢查補加入。被放棄 INSERT 帶舊
      // 心跳，晚到搶不走別人較新的鎖；自有分支以 GREATEST
      // 避免晚到把較新的續約心跳改舊。
      const rows = await withTimeout(
        prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO channel_listener_locks
          (id, "channelId", "instanceId", "lastHeartbeat", "acquiredAt", "createdAt", "updatedAt")
        VALUES (${randomUUID()}, ${channelId}, ${this.instanceId}, ${now}, ${now}, ${now}, ${now})
        ON CONFLICT ("channelId") DO UPDATE SET
          "instanceId" = EXCLUDED."instanceId",
          "lastHeartbeat" = GREATEST(
            channel_listener_locks."lastHeartbeat", EXCLUDED."lastHeartbeat"
          ),
          "acquiredAt" = EXCLUDED."acquiredAt",
          "updatedAt" = EXCLUDED."updatedAt"
        WHERE channel_listener_locks."instanceId" = ${this.instanceId}
           OR channel_listener_locks."lastHeartbeat" < ${timeout}
        RETURNING id
      `,
        timeoutMs,
        "acquireLock timed out"
      );
      return rows.length > 0 ? "acquired" : "held";
    } catch (error) {
      // 取鎖錯誤原本完全無 log，DB 故障時只看到頻道沒被
      // 監聽卻查不到原因；節流 warn（60 秒最多一則，附抑制筆數）
      const nowMs = Date.now();
      if (nowMs - this.lastAcquireLockErrorLogAt >= LOCK_TIMEOUT_MS) {
        logger.warn(
          "DistributedCoordinator",
          `Failed to acquire lock for channel ${channelId}` +
            (this.suppressedAcquireLockErrors > 0
              ? ` (${this.suppressedAcquireLockErrors} similar errors suppressed)`
              : ""),
          error
        );
        this.lastAcquireLockErrorLogAt = nowMs;
        this.suppressedAcquireLockErrors = 0;
      } else {
        this.suppressedAcquireLockErrors++;
      }
      return error instanceof TimeoutError ? "timeout" : "error";
    }
  }

  /**
   * 釋放頻道鎖
   */
  private async releaseLock(channelId: string): Promise<void> {
    try {
      // ZN：5 秒逾時——呼叫端（releaseChannel 序列化 op 等）
      // 不可被卡死的 DELETE 無限擋住；lastHeartbeat 條件防
      // 被放棄的 DELETE 晚到刪掉同實例重新取得的新鎖
      //（新鎖心跳通常新於釋放開始時刻）。逾時鎖 60 秒自然過期。
      await withTimeout(
        prisma.channelListenerLock.deleteMany({
          where: {
            channelId,
            instanceId: this.instanceId,
            lastHeartbeat: { lte: new Date() },
          },
        }),
        API_TIMEOUT_MS.SHORT,
        "releaseLock timed out"
      );
    } catch (error) {
      logger.warn(
        "DistributedCoordinator",
        `Failed to release lock for channel ${channelId}`,
        error
      );
    }
  }

  /**
   * 釋放所有頻道鎖
   */
  // 聊天斷線時由 CLM 健康檢查呼叫，放掉全部鎖讓其他實例接手
  public async releaseAllChannels(): Promise<void> {
    this.releaseAllEpoch++;
    // 先同步快照並清集合，再只刪快照頻道，避免刪掉放鎖期間新取得的鎖
    const snapshot = Array.from(this.acquiredChannels);
    this.acquiredChannels.clear();
    this.acquireGenerations.clear();
    try {
      // ZN：5 秒逾時＋lastHeartbeat 條件（理由同 releaseLock）——
      // stop／健康檢查放鎖不可被卡死 DELETE 擋住，晚到刪除
      // 不可刪掉放鎖後重新取得的新鎖
      await withTimeout(
        prisma.channelListenerLock.deleteMany({
          where: {
            instanceId: this.instanceId,
            channelId: { in: snapshot },
            lastHeartbeat: { lte: new Date() },
          },
        }),
        API_TIMEOUT_MS.SHORT,
        "releaseAllChannels timed out"
      );
    } catch (error) {
      logger.error("DistributedCoordinator", "Failed to release all channels", error);
    }
  }

  /**
   * 啟動心跳
   */
  private startHeartbeat(): void {
    if (this.heartbeatInterval) return;
    const tick = (): void => {
      // inFlight 時跳過且不覆蓋 heartbeatPromise，
      // 否則 stop 等到的是已完成的假 promise
      if (this.heartbeatInFlight) return;
      this.heartbeatPromise = this.performHeartbeat();
    };
    this.heartbeatInterval = setInterval(tick, HEARTBEAT_INTERVAL_MS);
    tick();
  }

  // 第 6 輪審查 WZ：鎖續約/遺失處理自 performHeartbeat 抽出。
  // ZN：回 "stopping" 表示遺失判定時已 stopping，呼叫端提前
  // return 跳過其餘段（不可事後改判 this.stopping，重搶期間才變
  // stopping 的最後一個頻道原行為是放鎖後其餘段照跑）；
  // 回 "timeout" 表示重搶逾時，呼叫端跳過本輪其餘段，避免
  // 被放棄的查詢逐段累積占連線池（池上限 10）。
  // 例外往外拋回 performHeartbeat 處理（逾時重試一次、其餘記 log）。
  private async renewChannelLocks(now: Date): Promise<"ok" | "stopping" | "timeout"> {
    const snapshot = new Map(
      Array.from(this.acquiredChannels).map((ch) => [ch, this.acquireGenerations.get(ch) ?? 0])
    );
    if (snapshot.size > 0) {
      // ZN：5 秒逾時＋lastHeartbeat lte now——被放棄的續約晚到
      // 不可把較新的心跳（重搶／重新取鎖寫入）改舊；未被計入
      // count 的較新列由下方 findMany 確認仍持有。
      const renewed = await withTimeout(
        prisma.channelListenerLock.updateMany({
          where: {
            instanceId: this.instanceId,
            channelId: { in: Array.from(snapshot.keys()) },
            lastHeartbeat: { lte: now },
          },
          data: { lastHeartbeat: now },
        }),
        API_TIMEOUT_MS.SHORT,
        "renewChannelLocks timed out"
      );
      if (renewed.count < snapshot.size) {
        const owned = await withTimeout(
          prisma.channelListenerLock.findMany({
            where: { instanceId: this.instanceId },
            select: { channelId: true },
          }),
          API_TIMEOUT_MS.SHORT,
          "renewChannelLocks owned lookup timed out"
        );
        const ownedSet = new Set(owned.map((r) => r.channelId));
        const reacquireStartedAt = Date.now();
        for (const [ch, gen] of snapshot) {
          if (ownedSet.has(ch)) continue;
          if ((this.acquireGenerations.get(ch) ?? 0) !== gen) continue;
          if (this.stopping) return "stopping";
          // ZN：重搶總預算，剩餘頻道留下一輪心跳再判
          if (Date.now() - reacquireStartedAt > REACQUIRE_BUDGET_MS) break;
          // 先重搶一次（鎖被清掉但沒人接手時可搶回）
          const reacquired = await this.acquireLock(ch, API_TIMEOUT_MS.SHORT);
          if (reacquired === "timeout") return "timeout";
          // DB 錯誤多半是整體故障，逐台重試只會逐台等逾時；保留全部，下一輪再判
          if (reacquired === "error") break;
          if (reacquired === "acquired") {
            // 重搶期間被 release/stop 就放掉剛建的鎖，不留孤兒；
            // 世代不同表示已被重新取得，刪鎖會誤刪新持有依賴的那列，不刪
            if (this.stopping || !this.acquiredChannels.has(ch)) {
              await this.releaseLock(ch);
              continue;
            }
            if ((this.acquireGenerations.get(ch) ?? 0) !== gen) continue;
            this.acquireGenerations.set(ch, ++this.generationCounter);
            continue;
          }
          if ((this.acquireGenerations.get(ch) ?? 0) !== gen) continue;
          this.acquiredChannels.delete(ch);
          this.acquireGenerations.delete(ch);
          logger.warn("DistributedCoordinator", `Channel lock lost: ${ch}`);
          // fire-and-forget，不 await，避免與序列化 op 互等
          try {
            this.onLockLost?.(ch);
          } catch {
            /* ignore */
          }
        }
      }
    }
    return "ok";
  }

  /**
   * 執行心跳
   */
  // ZN：每段 DB 操作 5 秒逾時，DB 卡死時心跳不再永久卡住
  // heartbeatInFlight（原 tick 全跳過、stop 等不到、鎖過期被
  // 接管後本實例仍在 IRC 雙監聽且永遠走不到遺失判定）。
  // 不做時間式 fencing（與 Claude 辯論否決）：全域 DB 中斷時
  // 接管也需要 DB，fence 只會讓所有實例退出頻道漏訊息；
  // 逾時修好後 DB 恢復 30 秒內心跳即走 held→onLockLost 自癒。
  // 殘餘：單邊連不到 DB 時雙監聽持續到恢復後約 30 秒，訊息
  // 靠 messageDedupKey 去重不重複計數，但 heat/raid 推播與
  // msg 為 null 的訂閱類事件不保證去重。
  private async performHeartbeat(): Promise<void> {
    if (this.heartbeatInFlight) return;
    this.heartbeatInFlight = true;
    const now = new Date();
    try {
      // 鎖續約優先於實例紀錄：鎖 60 秒過期會被接管，實例列只是管理資訊
      try {
        const renewResult = await this.renewChannelLocks(now);
        if (renewResult !== "ok") return;
      } catch (error) {
        if (!(error instanceof TimeoutError)) {
          logger.error("DistributedCoordinator", "Lock heartbeat failed", error);
        } else {
          // 漏一次續約就到 60 秒過期邊界，逾時立即以新 now 重試
          // 一次（也避開壞掉的池連線）；再逾時跳過本輪其餘段，
          // 避免被放棄查詢逐段累積占池
          try {
            const retryResult = await this.renewChannelLocks(new Date());
            if (retryResult !== "ok") return;
          } catch (retryError) {
            logger.error("DistributedCoordinator", "Lock heartbeat failed", retryError);
            if (retryError instanceof TimeoutError) return;
          }
        }
      }
      // 實例紀錄可能被別的實例清理掉，用 upsert 自行重新註冊；
      // 與鎖心跳拆獨立 try，任一段失敗不擋其他段（原 P2025 永久失效）
      try {
        await withTimeout(
          prisma.listenerInstance.upsert({
            where: { instanceId: this.instanceId },
            create: {
              instanceId: this.instanceId,
              channelCount: this.acquiredChannels.size,
              lastHeartbeat: now,
              startedAt: now,
            },
            update: { lastHeartbeat: now, channelCount: this.acquiredChannels.size },
          }),
          API_TIMEOUT_MS.SHORT,
          "instance heartbeat timed out"
        );
      } catch (error) {
        logger.error("DistributedCoordinator", "Instance heartbeat failed", error);
        // 逾時代表 DB 卡死，cleanup 只會再放棄一條池連線，本輪跳過
        if (error instanceof TimeoutError) return;
      }
      try {
        const nowMs = now.getTime();
        if (nowMs - this.lastCleanupAt >= LOCK_TIMEOUT_MS) {
          await this.cleanupExpiredLocks();
          this.lastCleanupAt = nowMs;
        }
      } catch (error) {
        logger.error("DistributedCoordinator", "Cleanup failed", error);
      }
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  /**
   * 清理過期的鎖
   */
  private async cleanupExpiredLocks(): Promise<void> {
    const timeout = new Date(Date.now() - LOCK_TIMEOUT_MS);

    try {
      // ZN：5 秒逾時，被放棄的刪除晚到只刪更舊者，無害
      const expired = await withTimeout(
        prisma.channelListenerLock.deleteMany({
          where: { lastHeartbeat: { lt: timeout } },
        }),
        API_TIMEOUT_MS.SHORT,
        "cleanupExpiredLocks timed out"
      );

      if (expired.count > 0) {
        logger.info("DistributedCoordinator", `Cleaned up ${expired.count} expired channel locks`);
      }

      // 刪除過期的實例
      await withTimeout(
        prisma.listenerInstance.deleteMany({
          where: { lastHeartbeat: { lt: timeout } },
        }),
        API_TIMEOUT_MS.SHORT,
        "cleanupExpiredInstances timed out"
      );
    } catch (error) {
      logger.warn("DistributedCoordinator", "Cleanup of expired locks failed", error);
    }
  }
}

// 單例模式
export const distributedCoordinator = new DistributedListenerCoordinator();
