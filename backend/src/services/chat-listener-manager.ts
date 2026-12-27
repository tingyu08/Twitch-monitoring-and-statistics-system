/**
 * Chat Listener Manager
 *
 * 管理 Twurple Chat 監聽器的資源控制：
 * - 自動停止離線頻道的監聯
 * - 限制單實例最大監聽數量
 * - 按活躍度優先級監聽
 * - 健康檢查與監控
 * - 多實例分佈式協調
 */

import { twurpleChatService } from "./twitch-chat.service";
import { distributedCoordinator } from "./distributed-coordinator";
import { logger } from "../utils/logger";
import { readEnv } from "../config/env-schema";

// ========== 類型定義 ==========

interface ChannelInfo {
  channelName: string;
  isLive: boolean;
  lastActivity: Date;
  priority: number; // 優先級：越高越重要
  viewerCount: number;
}

interface ListenerStats {
  totalChannels: number;
  activeChannels: number;
  pausedChannels: number;
  lastHealthCheck: Date | null;
  isHealthy: boolean;
  instanceId: string;
}

// ========== 配置常數 ==========

const MAX_CHANNELS_PER_INSTANCE = 80; // 提高上限（配合快取優化）
const HEALTH_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 分鐘 (減少系統開銷)
const INACTIVE_TIMEOUT_MS = 30 * 60 * 1000; // 30 分鐘無活動自動停止
const ENABLE_DISTRIBUTED_MODE = readEnv("ENABLE_DISTRIBUTED_MODE");

// ========== Listener Manager ==========

export class ChatListenerManager {
  private channels: Map<string, ChannelInfo> = new Map();
  // 同一頻道的 requestListen/stopListening 序列化，
  // 避免 rejoin 飛行中被 stop 刪 map、join 完成後 bot 永久留在頻道
  private channelOps: Map<string, Promise<unknown>> = new Map();
  // join 前同步預留名額，不同頻道並行 requestListen
  // 不可越過每實例上限
  private reservedSlots = 0;

  private serializeChannelOp<T>(channelName: string, op: () => Promise<T>): Promise<T> {
    const key = channelName.toLowerCase().replace(/^#/, "");
    const prev = this.channelOps.get(key) ?? Promise.resolve();
    const run = prev.then(op, op);
    const tracked: Promise<void> = run.then(
      (): void => undefined,
      (): void => undefined
    );
    this.channelOps.set(key, tracked);
    void tracked.finally(() => {
      if (this.channelOps.get(key) === tracked) this.channelOps.delete(key);
    });
    return run;
  }
  private healthCheckInterval: NodeJS.Timeout | null = null;
  // 協調器啟動重試 timer 與生命週期 epoch（stop 後重試不得復活）
  private coordinatorRetryTimer: NodeJS.Timeout | null = null;
  private lifecycleEpoch = 0;
  private lastHealthCheck: Date | null = null;
  private isHealthy = true;

  /**
   * 啟動管理器
   */
  public async start(): Promise<void> {
    logger.info("ListenerManager", "正在啟動聊天室監聽管理器");

    // 如果啟用分佈式模式，啟動協調器
    if (ENABLE_DISTRIBUTED_MODE) {
      logger.info("ListenerManager", "分佈式模式已啟用");
      // start 會立刻心跳，callback 須先註冊；單一 setter 防重複
      distributedCoordinator.setOnLockLost((ch) => {
        void this.stopIfLockLost(ch);
      });
      // 協調器啟動失敗（DB 短暫故障）不擋聊天初始化，退避重試；
      // 重試期間 tryAcquire 回 false，不會重複監聽
      await this.startCoordinatorWithRetry(this.lifecycleEpoch, 30_000);
    }

    // 啟動健康檢查
    this.startHealthCheck();
  }

  /**
   * 啟動分佈式協調器，失敗退避重試（重試間隔上限 5 分鐘、次數不限）；
   * epoch 已變（stop/shutdown 後）就停掉協調器、不再重試。
   */
  private async startCoordinatorWithRetry(epoch: number, delayMs: number): Promise<void> {
    try {
      await distributedCoordinator.start();
      if (epoch !== this.lifecycleEpoch) {
        await distributedCoordinator.stop();
        return;
      }
      // 補做啟動時因協調器未就緒被略過的自己頻道自動加入
      await twurpleChatService.ensureOwnChannelJoined();
    } catch (error) {
      logger.error("ListenerManager", "分散式協調器啟動失敗，將重試", error);
      if (epoch !== this.lifecycleEpoch) return;
      this.coordinatorRetryTimer = setTimeout(() => {
        this.coordinatorRetryTimer = null;
        void this.startCoordinatorWithRetry(epoch, Math.min(delayMs * 2, 300_000));
      }, delayMs);
      this.coordinatorRetryTimer.unref?.();
    }
  }

  /** 停止管理器：清重試與健康檢查 timer（不斷線、不放鎖，見 shutdown）。 */
  public stop(): void {
    logger.info("ListenerManager", "正在停止聊天室監聽管理器");
    this.lifecycleEpoch += 1;
    if (this.coordinatorRetryTimer) {
      clearTimeout(this.coordinatorRetryTimer);
      this.coordinatorRetryTimer = null;
    }

    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  /**
   * 優雅關閉：先停健康檢查，再斷開 Twurple 聊天連線，最後停
   * 分佈式協調器放鎖（分散式模式才有這步）。quit 會一次離開所有頻道，不用逐一 leaveChannel；
   * disconnect 也會清掉重試 timer，onDisconnect 不會再連回來。
   * 注意：disconnect 後仍可能有飛行中的訊息在幾百毫秒後寫進 buffer
   *（saveMessage 會先等 getCachedViewerId 的 DB 查詢），關機的 drain
   * loop 要用 polling 吸收它們，不能只 flush 一次。
   */
  public async shutdown(): Promise<void> {
    this.stop();

    // 先斷線再放鎖，避免放鎖後、斷線前被別的實例接手重複監聽
    await twurpleChatService.disconnect();

    if (ENABLE_DISTRIBUTED_MODE) {
      await distributedCoordinator.stop();
    }
  }

  /**
   * 請求監聽頻道
   */
  public async requestListen(
    channelName: string,
    options?: {
      priority?: number;
      isLive?: boolean;
    }
  ): Promise<boolean> {
    return this.serializeChannelOp(channelName, () =>
      this.requestListenInner(channelName, options)
    );
  }

  private async requestListenInner(
    channelName: string,
    options?: {
      priority?: number;
      isLive?: boolean;
    }
  ): Promise<boolean> {
    const normalizedName = channelName.toLowerCase().replace(/^#/, "");

    // 檢查是否已在監聽
    if (this.channels.has(normalizedName)) {
      return this.refreshExistingChannel(normalizedName, options);
    }

    // 檢查是否超過最大限制（含預留名額）
    // 分散式模式協調器計數含自己頻道鎖（不在 channels 內），
    // 上限判斷取兩者較大，否則 CLM 79 時協調器已滿、拒絕又不淘汰
    const effectiveCount = ENABLE_DISTRIBUTED_MODE
      ? Math.max(this.channels.size, distributedCoordinator.getAcquiredChannels().length)
      : this.channels.size;
    if (effectiveCount + this.reservedSlots >= MAX_CHANNELS_PER_INSTANCE) {
      // 嘗試移除優先級最低的離線頻道
      const removed = await this.evictLowestPriorityChannel();
      if (!removed) {
        logger.warn(
          "ListenerManager",
          `無法加入頻道 ${normalizedName}: 達到上限 (${MAX_CHANNELS_PER_INSTANCE})`
        );
        return false;
      }
    }

    // 加入頻道（await 前同步預留，finally 釋放）
    this.reservedSlots += 1;
    let lockAcquired = false;
    try {
      // 分散式模式先取鎖再 join，取不到代表別的實例在監聽
      if (ENABLE_DISTRIBUTED_MODE) {
        lockAcquired = await distributedCoordinator.tryAcquireChannel(normalizedName);
        if (!lockAcquired) {
          logger.debug("ListenerManager", `頻道 ${normalizedName} 由其他實例監聽`);
          return false;
        }
      }
      const joined = await twurpleChatService.joinChannel(normalizedName);
      if (!joined) {
        logger.warn("ListenerManager", `加入頻道未成功：${normalizedName}`);
        if (lockAcquired) await distributedCoordinator.releaseChannel(normalizedName);
        return false;
      }
      // join 期間健康檢查可能 releaseAllChannels（未連線
      // 判定，首次驗證中或斷線重連時），join 成功後複查鎖，
      // 重新取不到就離開，避免無鎖監聽且 refreshExistingChannel
      // 看到已加入永不補取；leave 前再確認 isHeld 防誤踢
      if (
        ENABLE_DISTRIBUTED_MODE &&
        !distributedCoordinator.isHeld(normalizedName) &&
        !(await distributedCoordinator.tryAcquireChannel(normalizedName)) &&
        !distributedCoordinator.isHeld(normalizedName)
      ) {
        await twurpleChatService.leaveChannel(normalizedName);
        return false;
      }

      this.channels.set(normalizedName, {
        channelName: normalizedName,
        isLive: options?.isLive ?? false,
        lastActivity: new Date(),
        priority: options?.priority ?? 1,
        viewerCount: 0,
      });

      // logger.info(
      //   "ListenerManager",
      //   `Added channel: ${normalizedName} (total: ${this.channels.size})`
      // );
      return true;
    } catch (error) {
      logger.error("ListenerManager", `加入頻道失敗：${normalizedName}`, error);
      if (lockAcquired) await distributedCoordinator.releaseChannel(normalizedName);
      return false;
    } finally {
      this.reservedSlots -= 1;
    }
  }

  // 已在監聽頻道的 rejoin 與資訊更新（原 requestListenInner 分支原樣抽出，
  // 呼叫仍在後段 try 之外，rejoin 拋錯照舊往外傳）
  private async refreshExistingChannel(
    normalizedName: string,
    options?: {
      priority?: number;
      isLive?: boolean;
    }
  ): Promise<boolean> {
    // 更新資訊
    const info = this.channels.get(normalizedName);
    if (info) {
      const joinedChannels = new Set(twurpleChatService.getStatus().channels);
      if (!joinedChannels.has(normalizedName)) {
        // rejoin 前確認仍持有分散式鎖，遺失就刪 map 不 join
        const wasHeld = ENABLE_DISTRIBUTED_MODE && distributedCoordinator.isHeld(normalizedName);
        if (
          ENABLE_DISTRIBUTED_MODE &&
          !(await distributedCoordinator.tryAcquireChannel(normalizedName))
        ) {
          this.channels.delete(normalizedName);
          return false;
        }
        const rejoined = await twurpleChatService.joinChannel(normalizedName);
        // join 後複查鎖（同 requestListenInner），重新取
        // 不到就離開並刪 map，避免無鎖監聽
        if (
          rejoined &&
          ENABLE_DISTRIBUTED_MODE &&
          !distributedCoordinator.isHeld(normalizedName) &&
          !(await distributedCoordinator.tryAcquireChannel(normalizedName)) &&
          !distributedCoordinator.isHeld(normalizedName)
        ) {
          await twurpleChatService.leaveChannel(normalizedName);
          this.channels.delete(normalizedName);
          return false;
        }
        if (!rejoined) {
          logger.warn("ListenerManager", `頻道 ${normalizedName} 狀態不一致且重新加入失敗`);
          // 剛取得的鎖要放掉並刪 map，避免幽靈鎖續約擋接手
          if (ENABLE_DISTRIBUTED_MODE && !wasHeld) {
            await distributedCoordinator.releaseChannel(normalizedName);
            this.channels.delete(normalizedName);
          }
          return false;
        }
      }

      info.lastActivity = new Date();
      if (options?.isLive !== undefined) {
        info.isLive = options.isLive;
      }
      if (options?.priority !== undefined) {
        info.priority = options.priority;
      }
    }
    return true;
  }

  /**
   * 停止監聽頻道
   */
  public async stopListening(channelName: string): Promise<void> {
    return this.serializeChannelOp(channelName, () => this.stopListeningInner(channelName));
  }

  /**
   * 健康檢查/淘汰的條件式停止。在序列化序列內重新
   * 確認仍離線且長時間無活動才停，避免排隊期間頻道已開台仍被移除。
   */
  private async stopIfStillInactive(channelName: string): Promise<boolean> {
    return this.serializeChannelOp(channelName, async () => {
      const normalizedName = channelName.toLowerCase().replace(/^#/, "");
      const info = this.channels.get(normalizedName);
      if (!info) return false;
      const inactiveTime = Date.now() - info.lastActivity.getTime();
      if (info.isLive || inactiveTime <= INACTIVE_TIMEOUT_MS) return false;
      await this.stopListeningInner(normalizedName);
      return true;
    });
  }

  // 鎖遺失時在序列化序列內重新確認仍未持有才停
  private async stopIfLockLost(channelName: string): Promise<void> {
    return this.serializeChannelOp(channelName, async () => {
      const normalizedName = channelName.toLowerCase().replace(/^#/, "");
      if (distributedCoordinator.isHeld(normalizedName)) return;
      await twurpleChatService.leaveChannel(normalizedName);
      this.channels.delete(normalizedName);
    });
  }

  private async stopListeningInner(channelName: string): Promise<void> {
    const normalizedName = channelName.toLowerCase().replace(/^#/, "");

    if (this.channels.has(normalizedName)) {
      await twurpleChatService.leaveChannel(normalizedName);
      this.channels.delete(normalizedName);
      // 先 leave 再 release；isHeld 擋掉未持有的白打 DB
      if (ENABLE_DISTRIBUTED_MODE && distributedCoordinator.isHeld(normalizedName)) {
        await distributedCoordinator.releaseChannel(normalizedName);
      }
      // logger.info(
      //   "ListenerManager",
      //   `Removed channel: ${normalizedName} (total: ${this.channels.size})`
      // );
    }
  }

  /**
   * 更新頻道狀態（直播中/離線）
   */
  public updateChannelStatus(channelName: string, isLive: boolean, viewerCount?: number): void {
    const normalizedName = channelName.toLowerCase().replace(/^#/, "");
    const info = this.channels.get(normalizedName);

    if (info) {
      info.isLive = isLive;
      info.lastActivity = new Date();
      if (viewerCount !== undefined) {
        info.viewerCount = viewerCount;
      }

      // 如果頻道離線，降低優先級
      if (!isLive && info.priority > 0) {
        info.priority = Math.max(0, info.priority - 1);
      }
    }
  }

  /**
   * 移除優先級最低的離線頻道
   */
  private async evictLowestPriorityChannel(): Promise<boolean> {
    let lowestPriority = Infinity;
    let candidateChannel: string | null = null;

    this.channels.forEach((info, name) => {
      // 只考慮離線頻道
      if (!info.isLive && info.priority < lowestPriority) {
        lowestPriority = info.priority;
        candidateChannel = name;
      }
    });

    if (candidateChannel) {
      // 序列內重新確認仍離線才淘汰（可能剛開台）
      const stopped = await this.serializeChannelOp(candidateChannel, async () => {
        const info = this.channels.get(candidateChannel as string);
        if (!info || info.isLive) return false;
        await this.stopListeningInner(candidateChannel as string);
        return true;
      });
      return stopped;
    }

    return false;
  }

  /**
   * 啟動健康檢查
   */
  private startHealthCheck(): void {
    if (this.healthCheckInterval) {
      return;
    }

    this.healthCheckInterval = setInterval(() => {
      this.performHealthCheck();
    }, HEALTH_CHECK_INTERVAL_MS);

    // 立即執行一次
    this.performHealthCheck();
  }

  /**
   * 執行健康檢查
   */
  private performHealthCheck(): void {
    const now = new Date();
    this.lastHealthCheck = now;

    try {
      const chatStatus = twurpleChatService.getStatus();
      this.isHealthy = chatStatus.connected;
      // 自己頻道補加入兩種模式都做（非分散式關台 leave 後也要回來）
      if (!ENABLE_DISTRIBUTED_MODE && chatStatus.connected) {
        void twurpleChatService.ensureOwnChannelJoined().catch((): void => undefined);
      }
      if (ENABLE_DISTRIBUTED_MODE) {
        if (!chatStatus.connected && distributedCoordinator.getAcquiredChannels().length > 0) {
          // token 失效等斷線時心跳仍續約會擋其他實例接手，健康檢查放鎖；
          // channels map 保留，重連後 rejoin 重新取鎖（取不到就刪 map）
          logger.warn("ListenerManager", "聊天未連線，釋放分散式頻道鎖供其他實例接手");
          void distributedCoordinator.releaseAllChannels().catch((): void => undefined);
        } else {
          void twurpleChatService.ensureOwnChannelJoined().catch((): void => undefined);
        }
      }

      // 檢查並移除長時間無活動的離線頻道
      const channelsToRemove: string[] = [];

      this.channels.forEach((info, name) => {
        const inactiveTime = now.getTime() - info.lastActivity.getTime();

        // 離線且超過無活動時間
        if (!info.isLive && inactiveTime > INACTIVE_TIMEOUT_MS) {
          channelsToRemove.push(name);
        }
      });

      // 移除無活動頻道
      for (const name of channelsToRemove) {
        void this.stopIfStillInactive(name)
          .then((stopped) => {
            if (stopped) {
              logger.info("ListenerManager", `已自動停止非活躍頻道：${name}`);
            }
          })
          .catch((error) => logger.error("ListenerManager", `停止頻道失敗：${name}`, error));
      }

      if (channelsToRemove.length > 0) {
        logger.info("ListenerManager", `健康檢查：已移除 ${channelsToRemove.length} 個非活躍頻道`);
      }
    } catch (error) {
      this.isHealthy = false;
      logger.error("ListenerManager", "健康檢查失敗", error);
    }
  }

  /**
   * 獲取統計資訊
   */
  public getStats(): ListenerStats {
    let activeCount = 0;
    let pausedCount = 0;

    this.channels.forEach((info) => {
      if (info.isLive) {
        activeCount++;
      } else {
        pausedCount++;
      }
    });

    return {
      totalChannels: this.channels.size,
      activeChannels: activeCount,
      pausedChannels: pausedCount,
      lastHealthCheck: this.lastHealthCheck,
      isHealthy: this.isHealthy,
      instanceId: ENABLE_DISTRIBUTED_MODE ? distributedCoordinator.getInstanceId() : "standalone",
    };
  }

  /**
   * 獲取所有頻道資訊
   */
  public getChannels(): ChannelInfo[] {
    return Array.from(this.channels.values());
  }

  /**
   * 獲取健康狀態（用於 /health 端點）
   */
  public getHealthStatus(): {
    status: "healthy" | "degraded" | "unhealthy";
    details: {
      connected: boolean;
      channelCount: number;
      maxChannels: number;
      lastHealthCheck: string | null;
    };
  } {
    const chatStatus = twurpleChatService.getStatus();

    let status: "healthy" | "degraded" | "unhealthy" = "healthy";
    if (!chatStatus.connected) {
      status = "unhealthy";
    } else if (this.channels.size > MAX_CHANNELS_PER_INSTANCE * 0.9) {
      status = "degraded";
    }

    return {
      status,
      details: {
        connected: chatStatus.connected,
        channelCount: this.channels.size,
        maxChannels: MAX_CHANNELS_PER_INSTANCE,
        lastHealthCheck: this.lastHealthCheck?.toISOString() || null,
      },
    };
  }
}

// 單例模式
export const chatListenerManager = new ChatListenerManager();
