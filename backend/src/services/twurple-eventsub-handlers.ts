/**
 * Twurple EventSub 事件處理（自 twurple-eventsub.service 拆出）：
 * stream.online/offline、channel.update、channel.cheer 的 DB 寫入與推播。
 * 不持有共享狀態（cheerRetryInFlight 為本元件專屬欄位）。
 */
import { isPoolAcquireTimeout, isTransientDbError } from "../utils/db-errors";
import { webSocketGateway } from "./websocket.gateway";
import { endStreamSession } from "./stream-session.service";
import { wakePersistedWatchTimeTargets } from "./watch-time-recalc-wakeup";
import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { omitUndefined } from "../utils/omit-undefined";
import type { Prisma, Viewer } from "@prisma/client";
import { hashLogId } from "../utils/log-hash";
import {
  markEventSubStreamOffline,
  markStreamOnlineTransition,
  shouldEmitStreamOffline,
  shouldEmitStreamOnline,
} from "../utils/stream-transition-tracker";
import { retryDatabaseOperation } from "../utils/db-retry";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { WriteGuardKeys } from "../constants";
import { invalidateLiveChannelsSnapshot } from "./viewer-live-snapshot.service";
import { cacheManager } from "../utils/cache-manager";
import { lockFollowOwnerEligible } from "../utils/viewer-eligibility";
import { hasValidConsent } from "./privacy-consent.service";
import { EVENTSUB_WRITES_SESSION, withDbRetry } from "./twurple-eventsub-context";

// Types for database query results
export interface ChannelResult {
  id: string;
  streamerId: string | null;
  channelName: string;
  twitchChannelId: string;
  isLive: boolean;
  isMonitored: boolean;
  currentViewerCount: number | null;
  currentStreamStartedAt: Date | null;
  currentGameName: string | null;
}

export interface StreamSessionResult {
  id: string;
  channelId: string;
  startedAt: Date;
  endedAt: Date | null;
  durationSeconds: number | null;
  title: string | null;
  category: string | null;
}

/**
 * EventSub 先寫入開台/下播時，Helix job 之後看到 DB 已
 * 一致、不會補清直播快照，前端輪詢拿到舊快照會讓狀態來回跳。
 * 真的改變 DB 狀態後、推播前清快照 tag（不再清所有觀眾
 * 清單）；失敗只 warn 不擋推播。
 */
export async function invalidateViewerChannelsCache(
  channelId?: string,
  streamerId?: string | null
): Promise<void> {
  try {
    await invalidateLiveChannelsSnapshot();
    // 頻道詳細頁 BFF 快取帶 channel: tag，開台/下播
    // 也要清，否則 LIVE 徽章最長 stale 約 3.5 分鐘
    if (channelId) {
      await cacheManager.invalidateTag(`channel:${channelId}`);
    }
    // EventSub 寫 session 模式下 streamer: tag 也要清
    if (streamerId) {
      await cacheManager.invalidateTag(`streamer:${streamerId}`);
    }
  } catch (error) {
    logger.warn("TwurpleEventSub", "Failed to invalidate viewer channels cache", error);
  }
}

export interface ChannelCheerEventInput {
  broadcasterId: string;
  broadcasterDisplayName: string;
  userId?: string;
  userDisplayName?: string;
  bits: number;
  message?: string;
  isAnonymous: boolean;
}

export class EventSubEventHandlers {
  // cheer 在交易開始前遇暫時性 DB 錯誤的退避重試進行中筆數（上限保護）
  cheerRetryInFlight = 0;

  /**
   * 處理開台事件
   */
  async handleStreamOnline(
    twitchChannelId: string,
    data: { displayName: string; startedAt: Date }
  ): Promise<void> {
    try {
      // 使用重試機制查詢頻道
      const channel = await retryDatabaseOperation<ChannelResult | null>(() =>
        prisma.channel.findUnique({
          where: { twitchChannelId },
        })
      );

      if (!channel) {
        logger.warn("TwurpleEventSub", `Channel not found: ${hashLogId(twitchChannelId)}`);
        return;
      }

      // cleanup 停用後訂閱仍可能殘留到下次 reconcile，停用頻道的
      // online 事件不可寫回 isLive=true 或建立 session（殭屍直播，且不再被輪詢校正）。
      if (!channel.isMonitored) {
        logger.debug(
          "TwurpleEventSub",
          `stream.online ignored for unmonitored channel=${hashLogId(twitchChannelId)}`
        );
        return;
      }

      if (!EVENTSUB_WRITES_SESSION) {
        // 條件寫入，只在 isLive 仍為 false 時才算本次狀態轉換；
        // count=0 代表 Helix 輪詢已先寫入開台（且已推播），不再推播、不動防抖記錄。
        // 一併要求 isMonitored=true，擋住讀取後才被停用的競態。
        const result = await retryDatabaseOperation(() =>
          prisma.channel.updateMany({
            where: { id: channel.id, isLive: false, isMonitored: true },
            data: {
              isLive: true,
              currentStreamStartedAt: data.startedAt,
              currentViewerCount: null,
              currentTitle: null,
              currentGameName: null,
            }, // 清上一場殘留，null=尚未取得真實快照
          })
        );
        if (result.count === 0) {
          logger.debug(
            "TwurpleEventSub",
            `stream.online already applied for channel=${hashLogId(twitchChannelId)}`
          );
          return;
        }
      } else {
        let created = false;
        await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_CREATE, async () => {
          // interactive transaction 先條件寫入 channel 列
          // （isMonitored=true 才寫 isLive），拿列鎖並擋住「讀到啟用、接著
          // 被 cleanup 停用」的競態；count=0 代表已被停用，不建 session。
          // 順序不可對調：先寫 channel 列，cleanup 的關 session 語句才看得到
          // 本交易建立的 session（反之 cleanup 先 commit 時本寫入 count=0）。
          created = await retryDatabaseOperation(() =>
            prisma.$transaction(async (tx) => {
              const result = await tx.channel.updateMany({
                where: { id: channel.id, isMonitored: true },
                data: {
                  isLive: true,
                  currentStreamStartedAt: data.startedAt,
                  currentViewerCount: null,
                  currentTitle: null,
                  currentGameName: null,
                },
              });
              if (result.count === 0) {
                return false;
              }
              // 已有進行中 session 的檢查移到交易內、channel 列鎖之後，
              // shared authority 多實例下不與 Helix job 建出重複 open session
              const existingSession = await tx.streamSession.findFirst({
                where: { channelId: channel.id, endedAt: null },
              });
              if (existingSession) {
                return false;
              }
              await tx.streamSession.create({
                data: {
                  channelId: channel.id,
                  twitchStreamId: `eventsub_${twitchChannelId}_${data.startedAt.getTime()}`,
                  startedAt: data.startedAt,
                  title: "",
                  category: "",
                },
              });
              return true;
            })
          );
        });

        if (!created) {
          logger.debug(
            "TwurpleEventSub",
            `Session already exists for ${hashLogId(twitchChannelId)}`
          );
          return;
        }
      }

      // DB 已轉開台，推播前清追蹤列表快取
      await invalidateViewerChannelsCache(channel.id, channel.streamerId);

      // 開台已寫入，重置下播記錄；推播前過共用防抖，
      // Helix 已先推過 stream.online 時不重複 toast。
      markStreamOnlineTransition(channel.id);
      // 防抖只擋 toast，不擋狀態。DB 已轉為開台，仍推 stream.online
      // 但帶 notify:false，前端照常套用開台狀態、不跳通知；否則要等 Helix 輪詢才看到開台。
      const notify = shouldEmitStreamOnline(channel.id);
      if (!notify) {
        logger.debug(
          "TwurpleEventSub",
          `stream.online debounced (state only) for channel=${hashLogId(twitchChannelId)}`
        );
      }

      // 推送 WebSocket 事件
      webSocketGateway.broadcastStreamStatus("stream.online", {
        channelId: channel.id,
        channelName: channel.channelName,
        twitchChannelId,
        displayName: data.displayName,
        startedAt: data.startedAt,
        notify,
      });

      // 不記 displayName 明文，改記 hashLogId。
      logger.info(
        "TwurpleEventSub",
        `Stream online: channel=${hashLogId(twitchChannelId)} (WebSocket event sent)`
      );
    } catch (error) {
      logger.warn(
        "TwurpleEventSub",
        `Failed to handle stream.online for channel=${hashLogId(twitchChannelId)}`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * 處理關台事件
   */
  async handleStreamOffline(twitchChannelId: string): Promise<void> {
    try {
      // 使用重試機制查詢頻道
      const channel = await retryDatabaseOperation<ChannelResult | null>(() =>
        prisma.channel.findUnique({
          where: { twitchChannelId },
        })
      );

      if (!channel) {
        logger.warn("TwurpleEventSub", `Channel not found: ${hashLogId(twitchChannelId)}`);
        return;
      }

      let durationSeconds = 0;
      let updated = false;
      if (!EVENTSUB_WRITES_SESSION) {
        // 條件寫入，只在 isLive 仍為 true 時才算本次下播；
        // count=0 代表 Helix 已先寫入下播，晚到的 EventSub 不推播也不記寬限期記錄。
        const result = await retryDatabaseOperation(() =>
          prisma.channel.updateMany({
            where: { id: channel.id, isLive: true },
            data: {
              isLive: false,
              currentViewerCount: 0,
              currentStreamStartedAt: null,
            },
          })
        );
        updated = result.count > 0;
      } else {
        await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_END, async () => {
          // 使用重試機制找到進行中的 session；查詢與寫入同在閘門內，
          // shared 模式下 job 不會同時切到新場（閘門不可重入，service 不取）
          const openSession = await retryDatabaseOperation<StreamSessionResult | null>(() =>
            prisma.streamSession.findFirst({
              where: {
                channelId: channel.id,
                endedAt: null,
              },
              orderBy: { startedAt: "desc" },
            })
          );

          if (!openSession) {
            return;
          }

          // 結束語意集中 stream-session.service。offline 是即時
          // 事件：channel 目前場次與 session 同場（startedAt 差 60 秒內）
          // 時信任事件時刻，不因 metrics 停採低估；不符/null 代表孤兒
          // 場次，套 lastMetric 上限防灌大。endedAt 先固定，重試不漂移；
          // 前次重試其實已 commit 時 service 回既有值，照常算 updated。
          const eventAt = new Date();
          const sameStream =
            channel.currentStreamStartedAt != null &&
            Math.abs(channel.currentStreamStartedAt.getTime() - openSession.startedAt.getTime()) <=
              60_000;
          const result = await retryDatabaseOperation(() =>
            endStreamSession({
              session: openSession,
              endedAtOverride: eventAt,
              trustRequestedEndedAt: sameStream,
              resetChannelLive: true,
            })
          );
          durationSeconds = result.durationSeconds;
          updated = true;
        });
      }

      if (!updated) {
        logger.debug("TwurpleEventSub", `No open session found for ${channel.channelName}`);
        return;
      }

      // 結束交易已排關台前留言者的 watch-time 重算待辦，喚醒
      // 記憶體佇列補撈（createdAt 已回撥）；無 session 的下播
      // 喚醒也無害，只是多一輪補撈。
      wakePersistedWatchTimeTargets();

      // DB 已轉下播就清追蹤列表快取，必須在停用頻道
      // 靜默 return 與防抖 return 之前，否則這兩條路徑不清、狀態來回跳
      await invalidateViewerChannelsCache(channel.id, channel.streamerId);

      // 停用頻道的 offline 寫入照常（校正殭屍 isLive、關漏網
      // session），但不推播、不記防抖、更不記 EventSub 下播時間——寬限窗口會
      // 壓掉頻道重新啟用後首查開台發現。
      if (!channel.isMonitored) {
        logger.debug(
          "TwurpleEventSub",
          `stream.offline applied silently for unmonitored channel=${hashLogId(twitchChannelId)}`
        );
        return;
      }

      // 推播前過共用防抖；Helix 窗口內已推過下播 → 這是晚到事件，
      // 不重複推播，也不記 EventSub 下播時間（避免擋掉寬限窗口內真正的重新開台）。
      if (!shouldEmitStreamOffline(channel.id)) {
        logger.debug("TwurpleEventSub", `stream.offline debounced for ${channel.channelName}`);
        return;
      }
      // 記錄下播時間，窗口內 update-live-status 忽略 Helix 過時的開台結果
      markEventSubStreamOffline(channel.id);

      // 推送 WebSocket 事件
      webSocketGateway.broadcastStreamStatus("stream.offline", {
        channelId: channel.id,
        channelName: channel.channelName,
        twitchChannelId,
        durationSeconds,
      });

      const durationMinutes = Math.floor(durationSeconds / 60);
      logger.info(
        "TwurpleEventSub",
        `Stream offline: ${channel.channelName}, duration: ${durationMinutes} min (WebSocket event sent)`
      );
    } catch (error) {
      logger.warn(
        "TwurpleEventSub",
        `Failed to handle stream.offline for ${hashLogId(twitchChannelId)}`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * 處理頻道更新事件
   */
  async handleChannelUpdate(
    twitchChannelId: string,
    data: { title: string; category: string }
  ): Promise<void> {
    try {
      // 使用重試機制查詢頻道
      const channel = await retryDatabaseOperation<ChannelResult | null>(() =>
        prisma.channel.findUnique({
          where: { twitchChannelId },
        })
      );

      if (!channel) return;

      if (!EVENTSUB_WRITES_SESSION) {
        return;
      }

      let updated = false;
      await runWithWriteGuard(WriteGuardKeys.STREAM_SESSION_UPDATE, async () => {
        // 使用重試機制查詢進行中的 session
        const openSession = await retryDatabaseOperation<StreamSessionResult | null>(() =>
          prisma.streamSession.findFirst({
            where: {
              channelId: channel.id,
              endedAt: null,
            },
            orderBy: { startedAt: "desc" },
          })
        );

        if (!openSession) {
          return;
        }

        // 使用重試機制更新 session
        await retryDatabaseOperation(() =>
          prisma.streamSession.update({
            where: { id: openSession.id },
            data: {
              title: data.title,
              category: data.category,
            },
          })
        );
        updated = true;
      });

      if (updated) {
        logger.debug("TwurpleEventSub", `Updated session info for ${channel.channelName}`);
      }
    } catch (error) {
      // 降級為 warning，因為 channel.update 事件失敗不影響核心功能
      logger.warn(
        "TwurpleEventSub",
        `Failed to handle channel.update for ${hashLogId(twitchChannelId)}`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  /**
   * 處理 Bits 贊助事件
   */
  async handleChannelCheer(event: ChannelCheerEventInput): Promise<void> {
    // cheeredAt 在收到事件時取值，退避補寫不記錯日期
    const cheeredAt = new Date();
    // Twitch 先回 202 才執行 handler，處理失敗不會重送。DB 中斷超過
    // withDbRetry 的約 6 秒時 cheer 原本永久遺失。交易 callback 尚未進入
    // （確定未寫入）的暫時性錯誤退避重試約 2 分鐘；已進入 callback 後的
    // 失敗維持不重試的取捨，避免 COMMIT 結果不明重複計 bits。
    const delaysMs = [1000, 5000, 15000, 30000, 60000];
    let counted = false;
    try {
      for (let attempt = 0; ; attempt++) {
        const state = { txEntered: false };
        try {
          await this.handleChannelCheerOnce(event, cheeredAt, state);
          return;
        } catch (error) {
          if (state.txEntered || !isTransientDbError(error) || attempt >= delaysMs.length) {
            throw error;
          }
          if (!counted) {
            if (this.cheerRetryInFlight >= 500) throw error;
            this.cheerRetryInFlight += 1;
            counted = true;
          }
          const delayMs = delaysMs[attempt] ?? 0;
          logger.warn(
            "TwurpleEventSub",
            `cheer 寫入前遇暫時性 DB 錯誤，${delayMs / 1000} 秒後重試 (${attempt + 1}/${delaysMs.length})`
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    } catch (error) {
      logger.error("TwurpleEventSub", "Error handling channel.cheer", error);
    } finally {
      if (counted) this.cheerRetryInFlight -= 1;
    }
  }

  async handleChannelCheerOnce(
    event: ChannelCheerEventInput,
    cheeredAt: Date,
    state: { txEntered: boolean }
  ): Promise<void> {
    // 找到對應的實況主
    const streamer = await withDbRetry(() =>
      prisma.streamer.findFirst({
        where: { twitchUserId: event.broadcasterId },
      })
    );

    if (!streamer) {
      logger.debug(
        "TwurpleEventSub",
        `Ignoring cheer event: Streamer ${event.broadcasterDisplayName} not found in database`
      );
      return;
    }

    // cheeredDate 直接在 create 寫入（UTC 午夜，與舊
    // UPDATE 的 ::date 語意一致）。舊寫法 create 與 UPDATE 不在同一
    // transaction，UPDATE 失敗或程序中斷會讓 cheeredDate 永久 NULL，
    // 該筆 bits 被收益聚合與 CSV 匯出排除且永不回補。
    const cheeredDate = new Date(
      Date.UTC(cheeredAt.getUTCFullYear(), cheeredAt.getUTCMonth(), cheeredAt.getUTCDate())
    );

    // cheer create 不套 DB 重試。無冪等鍵（Twurple
    // callback 不提供事件 id），INSERT 已 commit 但回應遺失時重試會
    // 重複計入 bits 且永久灌水；單次失敗只漏一筆，收益重算以
    // cheer_events 為準不會放大錯誤。
    // create 必須在 tx 內先鎖 streamer 資格，與刪帳 tx
    // 互斥。否則 findFirst 後刪帳 commit、create 再寫回匿名 streamer 列，
    // 贊助者身分與留言永久殘留（刪帳刪不掉事後寫入的列）
    const runCheerTx = () =>
      prisma.$transaction(
        async (tx) => {
          state.txEntered = true; // 進入 callback 後失敗不再重試
          // 暫停收集的觀眾 cheer 不得以實名寫入（設定頁
          // 宣稱暫停全面生效，聊天/觀看路徑都已擋，cheer 是漏網路徑）。
          // 改存匿名、bits 照存，營收總額不受影響。viewer 列 FOR SHARE
          // 與暫停切換（FOR NO KEY UPDATE）及刪帳 UPDATE 互斥；鎖序
          // viewer → streamer 與刪帳 tx 一致，避免死鎖反轉。
          let anonymize = event.isAnonymous;
          if (!anonymize && event.userId) {
            const rows = await tx.$queryRaw<
              Array<Pick<Viewer, "collectionPaused" | "consentedAt" | "consentVersion">>
            >`
              SELECT "collectionPaused", "consentedAt", "consentVersion" FROM viewers
              WHERE "twitchUserId" = ${event.userId}
              FOR SHARE
            `;
            // 已註冊但暫停或尚未明確同意者改匿名，bits 照存；
            // 從未註冊者無列可查，維持實名（殘餘，見待決文件）。
            if (
              rows[0] &&
              (rows[0].collectionPaused ||
                !hasValidConsent(rows[0].consentedAt, rows[0].consentVersion))
            ) {
              anonymize = true;
            }
          }
          if (!(await lockFollowOwnerEligible(tx, streamer.id, "streamer"))) {
            return false;
          }
          await tx.cheerEvent.create({
            data: omitUndefined<Prisma.CheerEventUncheckedCreateInput>({
              streamerId: streamer.id,
              twitchUserId: anonymize ? null : event.userId,
              userName: anonymize ? null : event.userDisplayName,
              bits: event.bits,
              // cheer 留言原文不落地。
              isAnonymous: anonymize,
              cheeredAt,
              cheeredDate,
            }),
          });
          return true;
        },
        { maxWait: 6000, timeout: 15000 }
      );
    // 取連線逾時發生在 BEGIN 前、確定未寫入，可安全重試（池逾時縮至 4s）
    let saved: boolean;
    for (let attempt = 0; ; attempt++) {
      try {
        saved = await runCheerTx();
        break;
      } catch (error) {
        if (!isPoolAcquireTimeout(error) || attempt >= 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
    if (!saved) {
      logger.debug("TwurpleEventSub", "Ignoring cheer event: streamer anonymized");
      return;
    }

    // 不再增量累加 cheer_daily_agg。舊寫法與 revenue 端的
    // 「從 cheer_events 重算覆寫」是兩個寫入者：重算已含這筆、buffer flush
    // 又加一次就重複計數，超出 3 天重算視窗後灌水永久保留。改由 revenue
    // 重算為唯一寫入者（cheer_events 為唯一事實來源）。

    // 不記錄觀眾名稱與頻道（個資），降為 debug 只留 bits
    logger.debug("TwurpleEventSub", `Saved cheer event: ${event.bits} bits`);
  }
}
