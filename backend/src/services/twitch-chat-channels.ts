import { logger } from "../utils/logger";
import { readEnv } from "../config/env-schema";
import { withTimeout } from "../utils/timeout.utils";
import { distributedCoordinator } from "./distributed-coordinator";
import type { ChatServiceState } from "./twitch-chat-state";

// 自 twitch-chat.service 拆出，行為與原版完全相同。
// 頻道加入/離開、重連 rejoin 與分散式取鎖複查。

/**
 * 判斷 join 失敗是不是 IRC 回覆逾時（可重試），以型別/錯誤碼判，
 * 不比對文案。@twurple/chat 的 join rejection 形狀：
 * - 逾時：plain Error（name 恰為 "Error"），或同頻道另一個等待者
 *   收到廣播的字串碼 "twurple_timeout"。
 * - 頻道被封/停用：字串碼 "msg_banned" / "msg_channel_suspended"。
 * - 排隊中 quit：RateLimiterDestroyedError；quit 後 join：TypeError。
 * - 自家 joinWithTimeout 的 TimeoutError（排隊等太久）：不重試，
 *   重試只會重用同一個 pending promise 等更久、不送新 JOIN。
 * 套件升版若改 rejection 形狀，由 twitch-chat 測試守衛原始碼結構
 * 紅燈提醒更新此相容層。
 */
export function isIrcReplyTimeoutError(error: unknown): boolean {
  if (error === "twurple_timeout") return true;
  return error instanceof Error && error.name === "Error";
}

export class ChatChannelManager {
  constructor(private state: ChatServiceState) {}

  // 協調器啟動重試成功後由 CLM 呼叫補做自動加入（啟動時 DB 故障
  // 會讓取鎖被拒、自己頻道被略過，之後無路徑補回）
  async ensureOwnChannelJoined(): Promise<void> {
    const channelName = this.state.ownChannelName;
    if (!channelName || !this.state.isConnected) return;
    if (this.state.channels.has(channelName.toLowerCase().replace(/^#/, ""))) return;
    const distributed = readEnv("ENABLE_DISTRIBUTED_MODE");
    const wasHeld = distributed && distributedCoordinator.isHeld(channelName);
    if (distributed && !(await distributedCoordinator.tryAcquireChannel(channelName))) {
      logger.info("Twurple Chat", "自己頻道取鎖失敗（其他實例持有或協調器未就緒），略過自動加入");
      return;
    }
    if (!(await this.joinChannel(channelName))) {
      if (distributed && !wasHeld) {
        await distributedCoordinator.releaseChannel(channelName);
      }
      return;
    }
    // join 期間健康檢查可能 releaseAllChannels（未連線判定），
    // join 成功後複查鎖，重新取不到就離開，避免無鎖監聽且被
    // channels.has 守衛擋住永不自癒；leave 前再確認 isHeld，
    // 防誤踢期間已重新取鎖的頻道
    if (
      distributed &&
      !distributedCoordinator.isHeld(channelName) &&
      !(await distributedCoordinator.tryAcquireChannel(channelName)) &&
      !distributedCoordinator.isHeld(channelName)
    ) {
      await this.leaveChannel(channelName);
    }
  }

  // ... (保留 setupEventHandlers, joinChannel, leaveChannel methods)

  async rejoinTrackedChannels(): Promise<void> {
    if (!this.state.chatClient || this.state.reconnectInFlight || this.state.channels.size === 0) {
      return;
    }

    this.state.reconnectInFlight = true;
    const generation = this.state.connectionGeneration;

    try {
      const trackedChannels = Array.from(this.state.channels);

      for (const channelName of trackedChannels) {
        // 單頻道流程抽至 rejoinChannel；回傳 false 對應原 return
        // （世代已變、中止迴圈），true 對應原 continue/正常結束。
        if (!(await this.rejoinChannel(channelName, generation))) {
          return;
        }
      }
    } finally {
      if (generation === this.state.connectionGeneration) {
        this.state.reconnectInFlight = false;
      }
    }
  }

  // rejoinTrackedChannels 抽出（join 前階段：世代/追蹤檢查與取鎖）。
  async rejoinChannel(channelName: string, generation: number): Promise<boolean> {
    // 斷線後世代改變，舊迴圈中止（排隊 JOIN 已被 Twurple 清掉）
    if (generation !== this.state.connectionGeneration) return false;
    // 迴圈進行中被 leave 的頻道不可加回去
    if (!this.state.channels.has(channelName)) return true;
    // 斷線期間健康檢查可能已放鎖，重連 rejoin 前須重新取鎖，
    // 取不到（其他實例接手）就移除不 join，避免無鎖重複監聽
    const distributed = readEnv("ENABLE_DISTRIBUTED_MODE");
    const wasHeld = distributed && distributedCoordinator.isHeld(channelName);
    if (distributed && !(await distributedCoordinator.tryAcquireChannel(channelName))) {
      if (generation !== this.state.connectionGeneration) return false; // MQ
      this.state.channels.delete(channelName);
      return true;
    }
    // 取鎖期間被 stopListening 移除，本次新取得的鎖要放掉
    if (distributed && !wasHeld && !this.state.channels.has(channelName)) {
      await distributedCoordinator.releaseChannel(channelName);
      return true;
    }
    // 取鎖 await 期間世代已變就中止，不可在新連線上送 JOIN
    // （join 後才檢查的話，頻道若已被 stop 就沒人送 PART）。
    // 不放鎖：新世代 rejoin 會沿用，disconnect 本來就不放鎖。
    if (generation !== this.state.connectionGeneration) return false;
    return this.joinTrackedChannel(channelName, generation, distributed && !wasHeld);
  }

  // rejoinTrackedChannels 抽出（join 與 join 後複查/失敗清理，
  // 整個 try/catch 不拆開）。newlyLocked = 本次新取得鎖（原 distributed && !wasHeld）。
  async joinTrackedChannel(
    channelName: string,
    generation: number,
    newlyLocked: boolean
  ): Promise<boolean> {
    try {
      await this.joinWithTimeout(channelName);
      if (generation !== this.state.connectionGeneration) return false; // 新世代接手
      // join 期間健康檢查放鎖可能清掉集合，事後再確認持有，
      // 重新取不到就離開，避免無鎖監聽
      const needsReacquire =
        readEnv("ENABLE_DISTRIBUTED_MODE") &&
        this.state.channels.has(channelName) &&
        !distributedCoordinator.isHeld(channelName);
      const reacquired =
        needsReacquire && (await distributedCoordinator.tryAcquireChannel(channelName));
      // 重新取鎖的 await 之後無條件複查世代。取鎖期間
      // disconnect/重連（新世代已重新追蹤）時，舊流程不可刪新追蹤、
      // 不可對新 client 送 PART、也不放鎖（新世代沿用）。
      if (generation !== this.state.connectionGeneration) return false;
      // part 前再確認 isHeld，防誤踢期間已重新取鎖的頻道
      if (needsReacquire && !reacquired && !distributedCoordinator.isHeld(channelName)) {
        this.state.channels.delete(channelName);
        try {
          this.state.chatClient?.part(channelName);
        } catch {
          /* ignore */
        }
        return true;
      }
      if (!this.state.channels.has(channelName)) {
        // Twurple part 回傳 void，不可 .catch
        try {
          this.state.chatClient?.part(channelName);
        } catch {
          // PART 已同步送出，忽略
        }
        // join 期間被 stop，本次新取得的鎖一併放掉；重新取鎖期間被
        // stop 時 stop 看到未持有不會放鎖，reacquired 的鎖也要放
        if (newlyLocked || reacquired) {
          await distributedCoordinator.releaseChannel(channelName);
        }
      }
    } catch (error) {
      // 舊世代逾時不可刪新連線已加入的頻道/放鎖
      if (generation !== this.state.connectionGeneration) return false;
      logger.warn("Twurple Chat", `重連後重新加入頻道失敗：${channelName}`, error);
      // 加入失敗要移除追蹤並放鎖，否則幽靈頻道續約擋其他實例，
      // CLM 也因 getStatus 看得到而不重加；下輪 requestListen 會補
      this.state.channels.delete(channelName);
      if (readEnv("ENABLE_DISTRIBUTED_MODE")) {
        await distributedCoordinator.releaseChannel(channelName);
      }
    }
    return true;
  }

  /** join 包 15 秒逾時，排隊請求被清掉時不永久卡死 */
  async joinWithTimeout(channelName: string): Promise<void> {
    if (!this.state.chatClient) throw new Error("chat client not initialized");
    // entry 帶連線世代。斷線時 Twurple 清掉排隊 JOIN
    // 且 promise 永不結束，舊世代 entry 不可重用，否則該頻道永遠
    // 加入不了（只能重啟）。
    let entry = this.state.pendingJoins.get(channelName);
    if (!entry || entry.generation !== this.state.connectionGeneration) {
      const promise = this.state.chatClient.join(channelName);
      entry = { promise, generation: this.state.connectionGeneration, waiters: 0, claimed: false };
      this.state.pendingJoins.set(channelName, entry);
      const clear = (): void => {
        if (this.state.pendingJoins.get(channelName) === entry) {
          this.state.pendingJoins.delete(channelName);
        }
      };
      void promise.then(clear, clear);
    }
    const joinPromise = entry.promise;
    // 共用 entry 的呼叫者計數，PART 只在無人等待時送
    entry.waiters += 1;
    try {
      await withTimeout(joinPromise, 15_000, `join ${channelName} timed out`);
      entry.claimed = true;
      entry.waiters -= 1;
    } catch (error) {
      entry.waiters -= 1;
      // 逾時後排隊中的 JOIN 重連後仍會送出成功；晚到成功
      // 且頻道未被追蹤、也沒有更新的 join entry 時才 PART（clear 先
      // 執行刪 entry，所以 entry 不存在也算沒有更新的 join）
      void joinPromise.then(
        () => {
          // 延到下一個 macrotask 再判斷，讓共用 entry 的成功呼叫者
          // 先完成 channels.add / claimed，避免 PART 誤踢
          setImmediate(() => {
            const current = this.state.pendingJoins.get(channelName);
            if (
              !this.state.channels.has(channelName) &&
              !entry.claimed &&
              entry.waiters === 0 &&
              (!current || current === entry)
            ) {
              try {
                this.state.chatClient?.part(channelName);
              } catch {
                // PART 已同步送出，忽略
              }
            }
          });
        },
        (): void => undefined
      );
      throw error;
    }
  }

  /**
   * 加入頻道
   */
  async joinChannel(channel: string, retryCount = 0): Promise<boolean> {
    if (!this.state.chatClient) {
      if (!this.state.notInitializedWarned) {
        logger.warn("Twurple Chat", "聊天客戶端尚未初始化，請先登入 Twitch。");
        this.state.notInitializedWarned = true;
      }
      return false;
    }

    const channelName = channel.toLowerCase().replace(/^#/, "");
    const MAX_RETRIES = 2; // 最多重試 2 次
    const RETRY_DELAY = 2000; // 重試延遲 2 秒

    try {
      if (!this.state.channels.has(channelName)) {
        await this.joinWithTimeout(channelName);
        this.state.channels.add(channelName);
        if (retryCount > 0) {
          logger.info("Twurple Chat", `重試 ${retryCount} 次後成功加入頻道：${channelName}`);
        }
        return true;
      }
      return true;
    } catch (error) {
      // IRC 連線超時：嘗試重試
      if (isIrcReplyTimeoutError(error)) {
        if (retryCount < MAX_RETRIES) {
          logger.debug(
            "Twurple Chat",
            `加入頻道逾時：${channelName}，將於 ${RETRY_DELAY}ms 後重試（第 ${retryCount + 1}/${MAX_RETRIES} 次）`
          );
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY));
          return this.joinChannel(channel, retryCount + 1);
        } else {
          logger.warn(
            "Twurple Chat",
            `加入頻道失敗：${channelName}，重試 ${MAX_RETRIES} 次後仍發生 IRC 逾時`,
            error
          );
        }
      } else {
        logger.error("Twurple Chat", `加入頻道失敗：${channelName}`, error);
      }

      return false;
    }
  }

  /**
   * 離開頻道
   */
  async leaveChannel(channel: string): Promise<void> {
    if (!this.state.chatClient) return;

    const channelName = channel.toLowerCase().replace(/^#/, "");

    try {
      if (this.state.channels.has(channelName)) {
        // 先刪再 part，part 失敗也不放回，
        // 避免重連迴圈把已離開的頻道 join 回來
        this.state.channels.delete(channelName);
        this.state.chatClient.part(channelName);
      }
    } catch (error) {
      logger.error("Twurple Chat", `離開頻道失敗：${channelName}`, error);
    }
  }
}
