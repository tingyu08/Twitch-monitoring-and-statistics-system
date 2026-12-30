/**
 * 追蹤名單同步核心
 *
 * cron 版（SyncUserFollowsJob 每小時）與登入版（triggerFollowSyncForUser）
 * 原本各有一份近乎重複的實作且行為分歧，合併至此。cron 入口留在
 * jobs/sync-user-follows.job.ts 當薄包裝（token 取得方式、統計/熔斷/
 * 孤兒清理/EventSub）；登入版 trigger 已移入本檔，
 * auth.service 不再需要 import jobs 的分層例外。
 *
 * 合併時統一的行為：
 * - 先讀 DB 既有追蹤、再抓 Twitch（競態修正，順序不可變），
 *   fetchFollows 必須是函式，由核心讀完 DB 才呼叫。
 * - 清單先全域去重；followedAt 未變的既有追蹤不 upsert。
 * - 每 200 筆分塊查頻道/streamer 與寫入；無資料不開頻道交易。
 * - 擁有者已刪除/匿名化即停止：不建頻道、不寫追蹤、不刪除、
 *   不排摘要刷新（先判斷匿名化，再判斷清單完整性）。
 * - 頻道衝突更新含 channelUrl；DB 操作統一 DB_RETRY_OPTIONS。
 * - 已寫入後中途拋錯也要排摘要刷新（onFollowsWritten），避免摘要
 *   停在舊狀態；刪除只在清單 complete 時執行。
 * - 不為新頻道訂 EventSub（由既有對帳週期處理，同合併前）。
 */

import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import {
  twurpleHelixService,
  type FollowedChannel,
  type FollowedChannelsStatus,
  type UserTokenInfo,
} from "./twitch-helix.service";
import { hashLogId } from "../utils/log-hash";
import { lockFollowOwnerEligible } from "../utils/viewer-eligibility";
import { logger } from "../utils/logger";
import { retryDatabaseOperation } from "../utils/db-retry";
import { AccountType, type AccountTypeValue } from "../types/db-values";
import { scheduleLiveStatusRefresh, scheduleSummaryRefresh } from "./summary-refresh-queue.service";
import { hasValidConsent } from "./privacy-consent.service";
import { decryptToken } from "../utils/crypto.utils";
import { DELETED_CHANNEL_ID_PREFIX } from "../utils/deleted-channel";

type TransactionClient = Prisma.TransactionClient;

interface ExistingFollow {
  id: string;
  followedAt: Date;
  channel: { twitchChannelId: string };
}

interface ExistingChannel {
  id: string;
  twitchChannelId: string;
  isMonitored: boolean;
  streamerId: string | null;
}

interface ExistingStreamer {
  id: string;
  twitchUserId: string;
  avatarUrl?: string | null;
}

interface TwitchUserProfile {
  id: string;
  displayName: string;
  profileImageUrl: string;
}

type StreamerProfileRecord = {
  twitchUserId: string;
  displayName: string;
  avatarUrl: string;
};

const FOLLOW_LOOKUP_CHUNK_SIZE = 200;
const FOLLOW_UPSERT_BATCH_SIZE = 100;

export const DB_RETRY_OPTIONS = {
  maxRetries: 4,
  initialDelayMs: 400,
  maxDelayMs: 6000,
  backoffMultiplier: 2,
  jitterMs: 300,
};

function withDbRetry<T>(operation: () => Promise<T>): Promise<T> {
  return retryDatabaseOperation(operation, DB_RETRY_OPTIONS);
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function fetchTwitchUserProfileMapByIds(
  twitchUserIds: string[]
): Promise<Map<string, TwitchUserProfile>> {
  if (twitchUserIds.length === 0) {
    return new Map();
  }

  const users = await twurpleHelixService.getUsersByIds(twitchUserIds);
  return new Map(
    users.map((user) => [
      user.id,
      {
        id: user.id,
        displayName: user.displayName,
        profileImageUrl: user.profileImageUrl,
      },
    ])
  );
}

async function backfillExistingStreamerProfiles(
  streamers: Array<{ id: string; twitchUserId: string }>
): Promise<number> {
  if (streamers.length === 0) {
    return 0;
  }

  const userMap = await fetchTwitchUserProfileMapByIds(streamers.map((s) => s.twitchUserId));
  const updates: Array<{ id: string; displayName: string; avatarUrl: string }> = [];
  for (const streamer of streamers) {
    const profile = userMap.get(streamer.twitchUserId);
    if (!profile) {
      continue;
    }
    updates.push({
      id: streamer.id,
      displayName: profile.displayName,
      avatarUrl: profile.profileImageUrl,
    });
  }

  const UPDATE_BATCH_SIZE = 200;
  for (let i = 0; i < updates.length; i += UPDATE_BATCH_SIZE) {
    const batch = updates.slice(i, i + UPDATE_BATCH_SIZE);
    await Promise.all(
      batch.map((update) =>
        prisma.streamer.update({
          where: { id: update.id },
          data: {
            displayName: update.displayName,
            avatarUrl: update.avatarUrl,
          },
        })
      )
    );
  }

  return updates.length;
}

function hydrateStreamerProfileRecords(
  records: Iterable<StreamerProfileRecord>,
  profileMap: Map<string, TwitchUserProfile>
): number {
  let hydratedCount = 0;
  for (const record of records) {
    const profile = profileMap.get(record.twitchUserId);
    if (!profile) {
      continue;
    }
    record.displayName = profile.displayName;
    record.avatarUrl = profile.profileImageUrl;
    hydratedCount += 1;
  }
  return hydratedCount;
}

export interface SyncFollowsForOwnerResult {
  channelsCreated: number;
  followsCreated: number;
  followsRemoved: number;
  followStatus: FollowedChannelsStatus;
  /** 從 Twitch 抓到的追蹤筆數（去重前） */
  fetchedCount: number;
  /** 擁有者已刪除/匿名化而停止同步（未刪除、未排摘要刷新） */
  ownerIneligible: boolean;
  /** collectionPaused 暫停收集而略過同步（未抓 Twitch、未刪既有追蹤） */
  collectionPaused: boolean;
  /** 尚未明確同意而略過同步（未抓 Twitch、未刪既有追蹤） */
  consentMissing: boolean;
  /**
   * 整批 upsert 失敗或找不到頻道而未寫入的
   * 追蹤筆數。>0 代表部分失敗，呼叫端不可記成功；下輪同步冪等
   * 重跑同一批（withDbRetry 已先重試）。尾段刪除照常：失敗批的
   * 既有追蹤已在 planChunkWrites 移出刪除集合，不會誤刪。
   */
  writeFailures: number;
}

export interface SyncFollowsForOwnerOptions {
  ownerId: string;
  ownerType: AccountTypeValue;
  twitchUserId: string;
  /**
   * 抓取追蹤清單。必須是函式：核心先讀完 DB 既有追蹤才呼叫，
   * 維持先讀 DB 再抓 Twitch 的順序。
   */
  fetchFollows: () => Promise<{ items: FollowedChannel[]; status: FollowedChannelsStatus }>;
  /**
   * 排摘要刷新。只在本次真的嘗試寫入（新建頻道/追蹤
   * upsert/刪除）或 forceSummaryRefresh 時呼叫一次；追蹤沒變的每小時
   * 同步不再無條件排摘要重建。已嘗試寫入後中途拋錯也會呼叫後再往上
   * 拋。擁有者匿名化時不呼叫。
   */
  onFollowsWritten: () => void;
  /**
   * 無差異也強制排摘要刷新。摘要刷新失敗放棄或程序在 commit 後
   * 當機時，gate 後的下一輪看不到差異、不會自行補排；呼叫端應定期
   * （如 cron 每 24 小時、登入路徑）強制一次當兜底。
   */
  forceSummaryRefresh?: boolean;
}

// syncFollowsForOwner 原 334 行、complexity 32，
// 拆為下列 helper，主函式只留編排（chunk 迴圈、break、尾段複查/刪除、
// notifyWritten）。逐字搬移：await 順序、Map 跨 chunk 累積與 tx 內
// mutation、wrote 標記時點、錯誤吞/拋語意均與拆分前一致。

async function loadExistingFollowMap(ownerId: string): Promise<Map<string, ExistingFollow>> {
  const existingFollows = await withDbRetry(() =>
    prisma.userFollow.findMany({
      where: { userId: ownerId },
      select: {
        id: true,
        followedAt: true,
        channel: { select: { twitchChannelId: true } },
      },
    })
  );
  return new Map(existingFollows.map((f: ExistingFollow) => [f.channel.twitchChannelId, f]));
}

async function lookupChunkEntities(
  chunk: FollowedChannel[],
  existingChannelMap: Map<string, ExistingChannel>,
  existingStreamerMap: Map<string, ExistingStreamer>
): Promise<void> {
  const broadcasterIds = chunk.map((f) => f.broadcasterId);
  const [channelChunk, streamerChunk] = await Promise.all([
    withDbRetry(() =>
      prisma.channel.findMany({
        where: { twitchChannelId: { in: broadcasterIds } },
        select: { id: true, twitchChannelId: true, isMonitored: true, streamerId: true },
      })
    ),
    withDbRetry(() =>
      prisma.streamer.findMany({
        where: { twitchUserId: { in: broadcasterIds } },
        select: { id: true, twitchUserId: true, avatarUrl: true },
      })
    ),
  ]);

  for (const channel of channelChunk as ExistingChannel[]) {
    existingChannelMap.set(channel.twitchChannelId, channel);
  }
  const chunkStreamers = streamerChunk as ExistingStreamer[];
  for (const streamer of chunkStreamers) {
    existingStreamerMap.set(streamer.twitchUserId, streamer);
  }

  // 補齊缺頭貼的現有 Streamer（失敗不影響同步主流程）。只看本 chunk
  // 查到的列：累積 Map 含交易寫入、無 avatarUrl 的項目，拿來判斷會
  // 重複打 Helix。
  const streamersNeedingUpdate = chunkStreamers.filter(
    (streamer) => !streamer.avatarUrl || streamer.avatarUrl === ""
  );
  if (streamersNeedingUpdate.length > 0) {
    try {
      const updatedCount = await backfillExistingStreamerProfiles(streamersNeedingUpdate);
      logger.info(
        "SyncFollows",
        `已更新 ${updatedCount}/${streamersNeedingUpdate.length} 個現有 Streamer 的頭貼和名稱`
      );
    } catch (error) {
      logger.warn("SyncFollows", "更新現有 Streamer 資料失敗", error);
    }
  }
}

interface ChunkWritePlan {
  streamersToUpsert: Map<string, StreamerProfileRecord>;
  channelsToCreate: Map<
    string,
    { twitchChannelId: string; channelName: string; channelUrl: string }
  >;
  channelIdsToEnable: Set<string>;
  followsToUpsert: FollowedChannel[];
}

function planChunkWrites(
  chunk: FollowedChannel[],
  existingFollowMap: Map<string, ExistingFollow>,
  existingChannelMap: Map<string, ExistingChannel>,
  existingStreamerMap: Map<string, ExistingStreamer>
): ChunkWritePlan {
  const streamersToUpsert = new Map<string, StreamerProfileRecord>();
  const channelsToCreate = new Map<
    string,
    { twitchChannelId: string; channelName: string; channelUrl: string }
  >();
  const channelIdsToEnable = new Set<string>();
  const followsToUpsert: FollowedChannel[] = [];

  for (const follow of chunk) {
    const existingFollow = existingFollowMap.get(follow.broadcasterId);
    if (existingFollow) {
      existingFollowMap.delete(follow.broadcasterId);
      // 日期沒變就不 upsert，避免每小時鎖全部既有追蹤列
      if (existingFollow.followedAt?.getTime() !== follow.followedAt.getTime()) {
        followsToUpsert.push(follow);
      }
    } else {
      followsToUpsert.push(follow);
    }

    const channel = existingChannelMap.get(follow.broadcasterId);
    if (!channel) {
      if (!existingStreamerMap.has(follow.broadcasterId)) {
        streamersToUpsert.set(follow.broadcasterId, {
          twitchUserId: follow.broadcasterId,
          displayName: follow.broadcasterLogin,
          avatarUrl: "",
        });
      }
      channelsToCreate.set(follow.broadcasterId, {
        twitchChannelId: follow.broadcasterId,
        channelName: follow.broadcasterLogin,
        channelUrl: `https://www.twitch.tv/${follow.broadcasterLogin}`,
      });
    } else if (!channel.isMonitored) {
      // cleanup 競態可能把仍被追蹤的頻道設成
      // isMonitored=false，既有 follow 也要恢復監控，否則永久不監控。
      channelIdsToEnable.add(channel.id);
    }
  }

  return { streamersToUpsert, channelsToCreate, channelIdsToEnable, followsToUpsert };
}

async function hydrateNewStreamers(
  streamersToUpsert: Map<string, StreamerProfileRecord>
): Promise<void> {
  // 抓新 Streamer 的完整資料（頭貼、顯示名稱；失敗用預設值）
  if (streamersToUpsert.size > 0) {
    try {
      const twitchIds = Array.from(streamersToUpsert.keys());
      const userMap = await fetchTwitchUserProfileMapByIds(twitchIds);
      const hydratedCount = hydrateStreamerProfileRecords(streamersToUpsert.values(), userMap);
      logger.info(
        "SyncFollows",
        `已抓取 ${hydratedCount}/${twitchIds.length} 個新 Streamer 的完整資料`
      );
    } catch (error) {
      logger.warn("SyncFollows", "抓取 Streamer 資料失敗，使用預設值", error);
    }
  }
}

async function writeChannelsAndStreamers(params: {
  ownerId: string;
  ownerType: AccountTypeValue;
  plan: ChunkWritePlan;
  existingChannelMap: Map<string, ExistingChannel>;
  existingStreamerMap: Map<string, ExistingStreamer>;
}): Promise<{ ineligible: boolean; channelsCreated: number }> {
  const { ownerId, ownerType, existingChannelMap, existingStreamerMap } = params;
  const { streamersToUpsert, channelsToCreate, channelIdsToEnable } = params.plan;

  // 頻道/streamer 寫入交易：交易內先 FOR SHARE 鎖擁有者列檢查資格，
  // 已匿名化就整塊不寫，不替匿名化使用者建頻道。
  // tx 內直接 mutate 兩個累積 Map（retry 重跑 tx 時前次 mutation 殘留
  // 為拆分前既有行為，重試會覆寫、最終失敗則整體拋出）。
  return withDbRetry(() =>
    prisma.$transaction(async (tx: TransactionClient) => {
      const eligible = await lockFollowOwnerEligible(tx, ownerId, ownerType, {
        requireCollectionActive: true,
      });
      if (!eligible) {
        return { ineligible: true, channelsCreated: 0 };
      }
      const now = new Date();
      let channelsCreated = 0;

      if (streamersToUpsert.size > 0) {
        const streamerRows = [...streamersToUpsert.values()].map(
          (streamerData) =>
            Prisma.sql`(${randomUUID()}::text, ${streamerData.twitchUserId}::text, ${streamerData.displayName}::text, ${streamerData.avatarUrl}::text, ${now}::timestamptz)`
        );
        await tx.$executeRaw(
          Prisma.sql`
                INSERT INTO streamers (id, "twitchUserId", "displayName", "avatarUrl", "updatedAt")
                VALUES ${Prisma.join(streamerRows)}
                ON CONFLICT("twitchUserId") DO UPDATE SET
                  "displayName" = excluded."displayName",
                  "avatarUrl" = excluded."avatarUrl",
                  "updatedAt" = excluded."updatedAt"
              `
        );
        const upsertedStreamers = await tx.streamer.findMany({
          where: { twitchUserId: { in: [...streamersToUpsert.keys()] } },
          select: { id: true, twitchUserId: true },
        });
        for (const upserted of upsertedStreamers) {
          existingStreamerMap.set(upserted.twitchUserId, upserted);
        }
      }

      if (channelsToCreate.size > 0) {
        const channelRows: ReturnType<typeof Prisma.sql>[] = [];
        for (const channelData of channelsToCreate.values()) {
          const streamer = existingStreamerMap.get(channelData.twitchChannelId);
          if (!streamer) {
            logger.warn("Jobs", `無法解析 streamerId for ${channelData.channelName}, 跳過此頻道`);
            continue;
          }
          channelRows.push(
            Prisma.sql`(${randomUUID()}::text, ${channelData.twitchChannelId}::text, ${channelData.channelName}::text, ${channelData.channelUrl}::text, ${streamer.id}::text, ${"external"}::text, ${true}::boolean, ${now}::timestamptz)`
          );
        }

        if (channelRows.length > 0) {
          await tx.$executeRaw(
            Prisma.sql`
                  INSERT INTO channels (id, "twitchChannelId", "channelName", "channelUrl", "streamerId", source, "isMonitored", "updatedAt")
                  VALUES ${Prisma.join(channelRows)}
                  ON CONFLICT("twitchChannelId") DO UPDATE SET
                    "channelName" = excluded."channelName",
                    "channelUrl" = excluded."channelUrl",
                    "streamerId" = excluded."streamerId",
                    "isMonitored" = true,
                    -- 由停用轉為重新啟用時重設直播快取（SET 內引用的是舊列值）
                    -- lastLiveCheckAt / currentViewerCount 一併重設，
                    -- 停用頻道的這兩欄不保證已被清空（舊資料、輪詢/EventSub 無條件寫回）。
                    "isLive" = CASE WHEN channels."isMonitored" THEN channels."isLive" ELSE false END,
                    "currentViewerCount" = CASE WHEN channels."isMonitored"
                      THEN channels."currentViewerCount" ELSE 0 END,
                    "currentStreamStartedAt" = CASE WHEN channels."isMonitored"
                      THEN channels."currentStreamStartedAt" ELSE NULL END,
                    "lastLiveCheckAt" = CASE WHEN channels."isMonitored"
                      THEN channels."lastLiveCheckAt" ELSE NULL END,
                    "updatedAt" = excluded."updatedAt"
                `
          );
          const upsertedChannels = await tx.channel.findMany({
            where: { twitchChannelId: { in: [...channelsToCreate.keys()] } },
            select: { id: true, twitchChannelId: true, isMonitored: true, streamerId: true },
          });
          for (const channel of upsertedChannels) {
            existingChannelMap.set(channel.twitchChannelId, channel);
          }
          channelsCreated += channelRows.length;
        }
      }

      if (channelIdsToEnable.size > 0) {
        // 重新啟用時清空 lastLiveCheckAt，讓
        // update-live-status 下一輪就查（首次發現只寫 DB，不推開台 toast）。
        // 一併重設直播快取，萬一停用期間被寫成殭屍
        // isLive=true，首查才不會被當成「下播」推播。
        // 只重設真的停用中的列，避免清掉剛被別的路徑
        // 啟用、正在開台的頻道直播快取（先讀後寫競態）。
        await tx.channel.updateMany({
          where: {
            id: { in: Array.from(channelIdsToEnable) },
            isMonitored: false,
            // 已匿名化的刪帳頻道不可重新啟用監控（假 ID 進 Helix 批次會整批失敗）
            twitchChannelId: { not: { startsWith: DELETED_CHANNEL_ID_PREFIX } },
          },
          data: {
            isMonitored: true,
            lastLiveCheckAt: null,
            isLive: false,
            currentViewerCount: 0,
            currentStreamStartedAt: null,
          },
        });
      }

      return { ineligible: false, channelsCreated };
    })
  );
}

async function upsertChunkFollows(params: {
  ownerId: string;
  ownerType: AccountTypeValue;
  twitchUserId: string;
  followsToUpsert: FollowedChannel[];
  existingChannelMap: Map<string, ExistingChannel>;
  markWrote: () => void;
}): Promise<{ ineligible: boolean; followsCreated: number; writeFailures: number }> {
  const { ownerId, ownerType, twitchUserId, followsToUpsert, existingChannelMap, markWrote } =
    params;
  let followsCreated = 0;
  let writeFailures = 0;

  // 追蹤 upsert（退追再追時 followedAt 更新；日期未變者已在規劃濾掉）
  const followRows: Array<{ channelId: string; followedAt: Date }> = [];
  for (const follow of followsToUpsert) {
    const channel = existingChannelMap.get(follow.broadcasterId);
    if (!channel) {
      // 靜默遺失同樣計入 writeFailures，不可假成功
      writeFailures++;
      logger.warn("Jobs", `找不到頻道 ${follow.broadcasterLogin}，跳過追蹤記錄建立`);
      continue;
    }
    followRows.push({ channelId: channel.id, followedAt: follow.followedAt });
  }

  for (const batch of chunkArray(followRows, FOLLOW_UPSERT_BATCH_SIZE)) {
    // DO UPDATE 同批重複 channelId 會 21000，先去重保留最後一筆
    const rows = Array.from(new Map(batch.map((f) => [f.channelId, f])).values()).map(
      (followData) =>
        Prisma.sql`(${randomUUID()}::text, ${ownerId}::text, ${ownerType}::text, ${followData.channelId}::text, ${followData.followedAt}::timestamptz)`
    );
    // 嘗試寫入前就標記；insertedCount=0 可能只是 retry 時被
    // IS DISTINCT guard 擋下（第一次已 commit），仍須排刷新。rows 建構
    // 拋錯時不標記（callback 才與原時點嚴格等價）。
    markWrote();
    try {
      // 每批在 tx 內先 FOR SHARE 鎖追蹤擁有者列檢查
      // 資格，刪帳已 commit 就整批跳過並停止同步，
      // 避免替匿名化使用者重建追蹤清單且永久殘留。retry 包整個 tx。
      const insertedCount = await withDbRetry(() =>
        prisma.$transaction(
          async (tx: TransactionClient) => {
            const eligible = await lockFollowOwnerEligible(tx, ownerId, ownerType, {
              requireCollectionActive: true,
            });
            if (!eligible) {
              return null;
            }
            return tx.$executeRaw(
              Prisma.sql`
                    INSERT INTO user_follows (id, "userId", "userType", "channelId", "followedAt")
                    VALUES ${Prisma.join(rows)}
                    ON CONFLICT("userId", "channelId") DO UPDATE
                      SET "followedAt" = excluded."followedAt"
                      WHERE user_follows."followedAt" IS DISTINCT FROM excluded."followedAt"
                  `
            );
          },
          { maxWait: 6000, timeout: 15000 }
        )
      );

      if (insertedCount === null) {
        logger.debug("Jobs", `使用者已刪除或匿名化，停止追蹤同步：user=${hashLogId(twitchUserId)}`);
        return { ineligible: true, followsCreated, writeFailures };
      }
      followsCreated += Number(insertedCount);
    } catch (error) {
      // 整批失敗計入 writeFailures 反映 job 狀態，
      // 不再只 warn 假成功；其餘批次照常寫入（partial）。
      writeFailures += rows.length;
      logger.warn(
        "Jobs",
        `批次 upsert 失敗 (size=${batch.length}):`,
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  return { ineligible: false, followsCreated, writeFailures };
}

export async function syncFollowsForOwner(
  options: SyncFollowsForOwnerOptions
): Promise<SyncFollowsForOwnerResult> {
  const { ownerId, ownerType, twitchUserId, fetchFollows, onFollowsWritten } = options;
  const forceSummaryRefresh = options.forceSummaryRefresh === true;
  const result: SyncFollowsForOwnerResult = {
    channelsCreated: 0,
    followsCreated: 0,
    followsRemoved: 0,
    followStatus: "complete",
    fetchedCount: 0,
    ownerIneligible: false,
    collectionPaused: false,
    consentMissing: false,
    writeFailures: 0,
  };
  let wrote = false;

  // wrote 為真（或呼叫端強制）才排摘要刷新。wrote 在
  // 「嘗試寫入前」就設：commit 成功但回應遺失時 retry 會被 IS DISTINCT
  // guard 擋成 0 筆，不能用回傳筆數判斷有沒有寫過。
  const notifyWritten = (): void => {
    if ((!wrote && !forceSummaryRefresh) || result.ownerIneligible) {
      return;
    }
    try {
      onFollowsWritten();
    } catch (error) {
      logger.warn("Jobs", "排摘要刷新失敗", error);
    }
  };

  try {
    // 暫停收集後仍每小時/登入同步追蹤清單是隱私開關
    // 未生效的一環。viewer 型別先查 collectionPaused，暫停就整輪
    // 略過（不抓 Twitch、不刪既有追蹤、不排摘要刷新）；寫入交易內
    // 再以 requireCollectionActive 重查，抓取途中暫停也不寫入。
    // streamer 型別無對應 viewer 暫停旗標，維持現行。
    if (ownerType === AccountType.VIEWER) {
      const viewer = await withDbRetry(() =>
        prisma.viewer.findUnique({
          where: { id: ownerId },
          select: { collectionPaused: true, consentedAt: true, consentVersion: true },
        })
      );
      if (viewer?.collectionPaused) {
        result.collectionPaused = true;
        logger.debug("Jobs", `暫停收集中，略過追蹤同步：user=${hashLogId(twitchUserId)}`);
        return result;
      }
      if (viewer && !hasValidConsent(viewer.consentedAt, viewer.consentVersion)) {
        result.consentMissing = true;
        logger.debug("Jobs", `尚未明確同意，略過追蹤同步：user=${hashLogId(twitchUserId)}`);
        return result;
      }
    }
    // 先讀 DB 既有追蹤再抓 Twitch。原 cron 順序先抓
    // Twitch（多頁耗時）再讀 DB：抓取期間另一路徑新寫入的追蹤會被讀進
    // existing、又不在舊名單裡，差異刪除把剛追蹤的刪掉。先讀 DB 後，
    // 期間新寫入者不在 existing、不會被刪；插入走 ON CONFLICT 重複無害。
    // loadExistingFollowMap 留在 try 內，force 模式首讀失敗仍先
    // 排刷新再拋錯（catch 的 notifyWritten）。
    const existingFollowMap = await loadExistingFollowMap(ownerId);

    const { items: rawFollowedChannels, status: followStatus } = await fetchFollows();
    result.followStatus = followStatus;
    result.fetchedCount = rawFollowedChannels.length;
    // Twitch 分頁可能回傳重複 broadcaster，批次
    // INSERT ... ON CONFLICT 同一 statement 影響同一列兩次會整批失敗，
    // 先全域去重（保留最後一筆）。
    const followedChannels = Array.from(
      new Map(rawFollowedChannels.map((f) => [f.broadcasterId, f])).values()
    );

    const existingChannelMap = new Map<string, ExistingChannel>();
    const existingStreamerMap = new Map<string, ExistingStreamer>();

    for (const chunk of chunkArray(followedChannels, FOLLOW_LOOKUP_CHUNK_SIZE)) {
      await lookupChunkEntities(chunk, existingChannelMap, existingStreamerMap);
      const plan = planChunkWrites(
        chunk,
        existingFollowMap,
        existingChannelMap,
        existingStreamerMap
      );
      await hydrateNewStreamers(plan.streamersToUpsert);

      // 頻道/streamer 寫入：有資料才開交易（交易本體見
      // writeChannelsAndStreamers）。
      if (
        plan.streamersToUpsert.size > 0 ||
        plan.channelsToCreate.size > 0 ||
        plan.channelIdsToEnable.size > 0
      ) {
        // 嘗試寫入前就標記（理由見 notifyWritten）；交易內判定
        // 匿名化時 notifyWritten 的 ownerIneligible guard 會擋下通知。
        wrote = true;
        const channelTx = await writeChannelsAndStreamers({
          ownerId,
          ownerType,
          plan,
          existingChannelMap,
          existingStreamerMap,
        });

        if (channelTx.ineligible) {
          result.ownerIneligible = true;
          logger.debug(
            "Jobs",
            `使用者已刪除或匿名化，停止追蹤同步：user=${hashLogId(twitchUserId)}`
          );
          break;
        }
        result.channelsCreated += channelTx.channelsCreated;
      }

      const followUpsert = await upsertChunkFollows({
        ownerId,
        ownerType,
        twitchUserId,
        followsToUpsert: plan.followsToUpsert,
        existingChannelMap,
        markWrote: () => {
          wrote = true;
        },
      });
      // 先累加已寫入筆數、設旗標，再 break（第 1 批成功、第 2 批
      // 才匿名化時仍回報第 1 批筆數）。
      result.followsCreated += followUpsert.followsCreated;
      result.writeFailures += followUpsert.writeFailures;
      if (followUpsert.ineligible) {
        result.ownerIneligible = true;
        break;
      }
    }

    // 先判斷匿名化、再判斷清單完整性：刪除與排摘要刷新前一律再驗資格
    // （寫入交易驗過之後仍可能被匿名化），避免替匿名化使用者刪追蹤或
    // 排刷新（合併前 cron 在清單不完整時會先排刷新、登入版照跑刪除）。
    if (!result.ownerIneligible) {
      const eligible = await withDbRetry(() =>
        prisma.$transaction(
          async (tx: TransactionClient) =>
            lockFollowOwnerEligible(tx, ownerId, ownerType, { requireCollectionActive: true }),
          { maxWait: 6000, timeout: 15000 }
        )
      );
      if (!eligible) {
        result.ownerIneligible = true;
        logger.debug("Jobs", `使用者已刪除或匿名化，停止追蹤同步：user=${hashLogId(twitchUserId)}`);
      }
    }
    if (result.ownerIneligible) {
      return result;
    }

    // 只有追蹤清單完整時才能刪除：API 中途失敗或清單被截斷時，沒出現的
    // 頻道很可能只是沒抓到，刪掉會讓使用者失去追蹤、甚至停用該頻道的
    // 監控。不完整時只跳過刪除（已抓到的追蹤照常 upsert），留待下次同步。
    if (followStatus !== "complete") {
      logger.warn(
        "Jobs",
        `追蹤清單不完整（${followStatus}），跳過刪除步驟：user=${hashLogId(twitchUserId)}`
      );
      notifyWritten();
      return result;
    }

    const followIdsToDelete = Array.from(existingFollowMap.values()).map((f) => f.id);
    if (followIdsToDelete.length > 0) {
      wrote = true;
      await withDbRetry(() =>
        prisma.userFollow.deleteMany({
          where: { id: { in: followIdsToDelete } },
        })
      );
      result.followsRemoved = followIdsToDelete.length;
    }

    notifyWritten();
    return result;
  } catch (error) {
    // 已嘗試寫入後中途拋錯也要排摘要刷新，否則摘要停在舊狀態（合併前
    // 登入版中途拋錯已寫入卻不排刷新）；gate 在 notifyWritten 內。
    notifyWritten();
    throw error;
  }
}

/**
 * 同意完成後立即同步一次追蹤清單：登入時因未同意略過的同步，
 * 不等下一個整點 cron。access token 約 4 小時到期，登入到同意可能
 * 隔更久，必須比照 cron 帶完整 token 資訊才會自動刷新，否則過期就
 * 抓不到清單。失敗只記 log，不影響同意回應。
 */
export async function triggerFollowSyncAfterConsent(viewerId: string): Promise<void> {
  try {
    const token = await prisma.twitchToken.findFirst({
      where: { viewerId, status: "active" },
      orderBy: { createdAt: "desc" },
      select: { id: true, accessToken: true, refreshToken: true, expiresAt: true },
    });
    if (!token) return;
    await triggerFollowSyncForUser(viewerId, {
      accessToken: decryptToken(token.accessToken),
      refreshToken: token.refreshToken ? decryptToken(token.refreshToken) : "",
      expiresAt: token.expiresAt,
      tokenId: token.id,
    });
  } catch (error) {
    logger.warn("Jobs", "同意後追蹤同步失敗（下輪 cron 會補）", error);
  }
}

/**
 * 為單一使用者觸發追蹤名單同步（登入後與同意後使用，薄包裝：核心
 * 在 syncFollowsForOwner，另排開台狀態刷新）
 * @param viewerId - Viewer ID
 * @param credential - 已解密的 Twitch 憑證。登入當下剛拿到的 access
 *   token 傳字串即可（不會自動刷新）；DB 已存的 token 可能過期，
 *   必須傳完整資訊
 */
export async function triggerFollowSyncForUser(
  viewerId: string,
  credential: string | UserTokenInfo
): Promise<void> {
  try {
    // info log 不帶 viewerId，只記事件
    logger.info("Jobs", "🔄 登入後同步使用者追蹤名單");

    const viewer = await retryDatabaseOperation(
      () =>
        prisma.viewer.findUnique({
          where: { id: viewerId },
          select: { twitchUserId: true },
        }),
      DB_RETRY_OPTIONS
    );

    if (!viewer) {
      // viewerId 以 hashLogId 短 hash 記錄
      logger.warn("Jobs", `找不到 Viewer: viewer=${hashLogId(viewerId)}`);
      return;
    }

    const result = await syncFollowsForOwner({
      ownerId: viewerId,
      ownerType: AccountType.VIEWER,
      twitchUserId: viewer.twitchUserId,
      // 函式形式：核心先讀完 DB 既有追蹤才抓 Twitch；
      // 抓取統一 getFollowedChannels（上限 2000，同 cron 版）
      fetchFollows: () =>
        typeof credential === "string"
          ? twurpleHelixService.getFollowedChannels(viewer.twitchUserId, credential)
          : twurpleHelixService.getFollowedChannels(viewer.twitchUserId, undefined, credential),
      onFollowsWritten: () => scheduleSummaryRefresh(viewerId),
      // 登入一律 force 摘要刷新。cron force 只覆蓋
      // ACTIVE token，失效/久未登入者靠登入這次兜底；已匿名化者核心
      // 仍不排（ownerIneligible gate）。
      forceSummaryRefresh: true,
    });

    logger.info("Jobs", `📋 從 Twitch 取得 ${result.fetchedCount} 個追蹤頻道`);

    if (result.ownerIneligible || result.collectionPaused || result.consentMissing) {
      // 已刪除/匿名化/暫停收集：核心已停止且未排摘要刷新，開台刷新也不必排
      return;
    }

    if (result.writeFailures > 0) {
      // 部分寫入失敗不印完成；下輪同步冪等重跑
      logger.warn(
        "Jobs",
        `⚠️ 追蹤同步部分失敗: 新增 ${result.followsCreated}, 移除 ${result.followsRemoved}, ` +
          `未寫入 ${result.writeFailures}（下輪重跑）`
      );
    } else if (result.followStatus === "error") {
      // 抓取失敗時清單是空的或只有一部分，不可印完成
      logger.warn(
        "Jobs",
        `⚠️ 追蹤清單抓取失敗，同步未完成: 新增 ${result.followsCreated}, 移除 0（下輪重跑）`
      );
    } else if (result.followStatus !== "complete") {
      logger.info(
        "Jobs",
        `✅ 追蹤同步完成（清單不完整，未刪除）: 新增 ${result.followsCreated}, 移除 0`
      );
    } else {
      logger.info(
        "Jobs",
        `✅ 追蹤同步完成: 新增 ${result.followsCreated}, 移除 ${result.followsRemoved}`
      );
    }

    // 延遲合併觸發開台狀態更新，避免大量登入造成重複壓力
    scheduleLiveStatusRefresh();
  } catch (error) {
    logger.error("Jobs", "追蹤同步失敗", error);
    throw error;
  }
}
