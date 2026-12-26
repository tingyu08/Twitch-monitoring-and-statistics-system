import cron from "node-cron";
import { readEnv } from "../config/env-schema";
import type { ScheduledTask } from "node-cron";
import { prisma } from "../db/prisma";
import { chatListenerManager } from "../services/chat-listener-manager";
import { twurpleChatService } from "../services/twitch-chat.service";
import { logger } from "../utils/logger";
import { stopCronTask } from "../utils/cron-task";
import { armJobStuckWatchdog, recordJobRun } from "../utils/job-status";
import { TimeoutError, withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";

const JOB_STATUS_NAME = "auto-join-live-channels";

// YY：卡住看門狗。5 分鐘 cron 的 2.5 個週期（比照 YR 比例）；
// 合法慢輪主因是 IRC 不回應時逐台串行等 join 逾時 15 秒，
// 約 50 台才到 12.5 分。CHECK_LIVE_CRON 調慢時須一併放大。
const JOB_STUCK_MS = 12.5 * 60 * 1000;

// 每 5 分鐘執行，在第 2 分鐘觸發（錯開 Stream Status Job）
const CHECK_LIVE_CRON = readEnv("CHECK_LIVE_CRON") ?? "0 2-59/5 * * * *";

export class AutoJoinLiveChannelsJob {
  private isRunning = false;

  private scheduledTask: ScheduledTask | null = null;

  /** 第 4 輪審查 AB：停止排程（優雅關機用）；不等待執行中的那一輪。 */
  stop(): void {
    stopCronTask(this.scheduledTask);
    this.scheduledTask = null;
  }

  start(): ScheduledTask {
    if (this.scheduledTask) {
      return this.scheduledTask;
    }
    logger.info("Jobs", `📋 Auto Join Live Channels Job 已排程: ${CHECK_LIVE_CRON}`);

    // 啟動時立即執行一次
    this.execute().catch((err) => {
      logger.error("Jobs", "初始 Auto Join 執行失敗", err);
    });

    this.scheduledTask = cron.schedule(CHECK_LIVE_CRON, async () => {
      await this.execute();
    });
    return this.scheduledTask;
  }

  async execute(): Promise<void> {
    if (this.isRunning) {
      logger.debug("Jobs", "Auto Join Job 正在執行中，跳過...");
      return;
    }

    this.isRunning = true;
    logger.debug("Jobs", "開始同步聊天室監聽狀態...");

    // WV（ERR-2）：無需動作的離線頻道也算成功，否則單一重查失敗
    // 就整輪 failure；requestListen 回 false（名額滿/JOIN 失敗）算 skipped。
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;
    let lastError: unknown;
    let stage = "讀取受監控頻道";
    const disarmWatchdog = armJobStuckWatchdog(JOB_STATUS_NAME, JOB_STUCK_MS, () => stage);
    try {
      // 直接從 DB 讀取已知的直播狀態（reconciliation 用途）
      // update-live-status.job 每分鐘已維護此狀態，無需重複呼叫 Twitch API
      // YY：唯讀查詢加逾時讓該輪自己結束（寫入/IRC 操作不可 race 不包，
      // 卡住交看門狗）。被放棄的查詢仍占連線池至主池
      // statement_timeout 預設 60 秒封頂（AEM/ADP；逾時未生效或
      // 網路停滯時不受限，見 pool-config）。
      const monitoredChannels = await withTimeout(
        prisma.channel.findMany({
          where: { isMonitored: true },
          select: {
            channelName: true,
            isLive: true,
          },
        }),
        API_TIMEOUT_MS.LONG,
        "auto-join monitored channels query timed out"
      );

      // 第 6 輪審查 EC：停止監控（cleanupUnfollowedChannels）後頻道不會再出現在
      // 上面的查詢，listener 內 isLive 又停在 true，健康檢查與驅逐都不會釋放，
      // 名額會慢慢被佔滿。對帳：已在監聽但不屬於受監控頻道者一律停止。
      // viewer 手動 listen 只允許「有追蹤且 DB isLive=true」的頻道，而停用監控時
      // 會一併把 isLive 重設為 false，因此不會誤停合法的手動監聽。
      // 放在空清單提早 return 之前，最後一個頻道被停用時也能釋放。
      stage = "停止未受監控頻道的監聽";
      const monitoredNames = new Set(
        monitoredChannels.map((channel) => channel.channelName.toLowerCase())
      );
      for (const info of chatListenerManager.getChannels()) {
        if (!monitoredNames.has(info.channelName.toLowerCase())) {
          try {
            await chatListenerManager.stopListening(info.channelName);
            succeeded++;
          } catch (error) {
            failed++;
            lastError = error;
            logger.warn("Jobs", `停止未受監控頻道的監聽失敗：${info.channelName}`, error);
          }
        }
      }

      if (monitoredChannels.length === 0) {
        logger.debug("Jobs", "沒有受監控的頻道");
        // WV（ERR-2）：空清單也要記累計值，不可 0/0 蓋掉孤兒停止失敗。
        recordJobRun(JOB_STATUS_NAME, { succeeded, failed, skipped, error: lastError });
        return;
      }

      stage = "同步直播頻道監聽";
      const joinedChannels = new Set(
        twurpleChatService.getStatus().channels.map((name) => name.toLowerCase())
      );
      for (const channel of monitoredChannels) {
        if (channel.isLive) {
          // 第 5 輪審查 AQ：照樣呼叫 requestListen（保留狀態不一致時
          // 重新 join 的自我修復），但只有真的要送 JOIN 時才等 600ms；
          // 已加入的頻道每輪都等，500 個直播頻道一輪就超過排程間隔。
          const alreadyJoined = joinedChannels.has(channel.channelName.toLowerCase());
          const ok = await chatListenerManager.requestListen(channel.channelName, {
            isLive: true,
            priority: 10,
          });
          if (ok) {
            succeeded++;
          } else {
            skipped++;
          }
          // 第 6 輪審查 EG：requestListen 回 false（例如名額已滿沒送 JOIN）時不等待，
          // 否則超額頻道多時每個都空等 600ms，整輪會超過排程間隔。
          if (ok && !alreadyJoined) {
            // 避免觸發 Twitch IRC 速率限制
            // Twurple _joinRateLimiter: bucketSize=20, timeFrame=11000ms
            await new Promise((resolve) => setTimeout(resolve, 600));
          }
        } else if (joinedChannels.has(channel.channelName.toLowerCase())) {
          // TS/TU：只對正在監聽者重查（快照可能過期），逐台 try/catch 不中止整輪
          try {
            // YY：唯讀重查加逾時；逾時代表 DB 卡住，往外拋中止該輪——
            // 逐台 catch 繼續查會讓每台被放棄的查詢各占一條連線吃光池子。
            const current = await withTimeout(
              prisma.channel.findFirst({
                where: { channelName: channel.channelName },
                orderBy: [{ isMonitored: "desc" }, { updatedAt: "desc" }], // UY：同名舊頻道不可搶先
                select: { isLive: true, isMonitored: true },
              }),
              API_TIMEOUT_MS.MEDIUM,
              "auto-join channel recheck timed out"
            );
            if (!current?.isLive || !current.isMonitored) {
              await chatListenerManager.stopListening(channel.channelName);
            }
            succeeded++;
          } catch (error) {
            if (error instanceof TimeoutError) {
              throw error;
            }
            failed++;
            lastError = error;
            logger.warn("Jobs", `重查頻道狀態失敗：${channel.channelName}`, error);
          }
        } else {
          succeeded++;
        }
      }
      recordJobRun(JOB_STATUS_NAME, { succeeded, failed, skipped, error: lastError });
    } catch (error) {
      logger.error("Jobs", "❌ Auto Join Job 執行失敗", error);
      recordJobRun(JOB_STATUS_NAME, { succeeded, failed: failed + 1, skipped, error });
    } finally {
      disarmWatchdog();
      this.isRunning = false;
    }
  }
}

export const autoJoinLiveChannelsJob = new AutoJoinLiveChannelsJob();
