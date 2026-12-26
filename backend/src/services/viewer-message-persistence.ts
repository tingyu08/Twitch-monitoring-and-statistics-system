import { Prisma } from "@prisma/client";
import { logger } from "../utils/logger";
import { webSocketGateway } from "./websocket.gateway";
import {
  CACHE_INVALIDATION_CONCURRENCY,
  mapBoundedParallelSettled,
} from "../utils/bounded-parallel";
import { cacheManager } from "../utils/cache-manager";
import { lockViewerWrites } from "../utils/viewer-write-lock";
import { MessageType } from "../types/db-values";
import {
  BatchIncrements,
  DailyStatIncrement,
  FlushBatchResult,
  FlushMessage,
  LifetimeIncrement,
  MessageAggIncrement,
  WatchTimeRecalculationTarget,
} from "./viewer-message.types";

// ADM（rescore-2 #1）：自 viewer-message.repository 拆出，行為與原版完全相同。
// flush 交易內的持久化與 commit 後副作用。原方法只用 tx/參數、
// 不讀 class 狀態，改模組層函式，SQL 與執行順序不變。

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

// tx 內編排。子方法一律 await、不可吞錯，任一失敗
// 往上拋給 flushBatch 的單一 catch 重排原始 batch（M6/L2）。
export async function persistBatch(
  tx: Prisma.TransactionClient,
  dedupedBatch: FlushMessage[]
): Promise<FlushBatchResult | null> {
  const eligibleBatch = await filterEligible(tx, dedupedBatch);
  if (eligibleBatch === null) {
    return null;
  }

  const persistedBatch = await insertMessages(tx, eligibleBatch);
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
  await upsertMessageAggs(tx, messageAggRows);

  const dailyRows = Array.from(dailyStatIncrements.values()).sort(byViewerChannelDate);
  await upsertDailyStats(tx, dailyRows);

  const lifetimeRows = Array.from(lifetimeIncrements.values()).sort(
    (a, b) => a.viewerId.localeCompare(b.viewerId) || a.channelId.localeCompare(b.channelId)
  );
  await upsertLifetimeStats(tx, lifetimeRows);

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
async function filterEligible(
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
async function insertMessages(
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
      : eligibleBatch.filter((msg) => !!msg.fingerprint && insertedDedupKeys.has(msg.fingerprint));

  if (persistedBatch.length === 0) {
    return null;
  }

  return persistedBatch;
}

async function upsertMessageAggs(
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

async function upsertDailyStats(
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

async function upsertLifetimeStats(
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
export async function runPostCommitEffects(
  result: FlushBatchResult,
  enqueueWatchTimeTargets: (targets: Iterable<WatchTimeRecalculationTarget>) => void
): Promise<void> {
  // commit 之後的副作用另外包 try/catch：資料已落地，這些失敗不該觸發整批
  // 重排（否則 flushBuffers 會 break、整個 flush 迴圈停下來）。
  try {
    enqueueWatchTimeTargets(result.watchTimeTargets.values());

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

    // AEK（rescore-2 #14）：逐一 await 拉長 flush 且首個失敗害其餘
    // 觀眾不失效；改有限並行 allSettled 全部嘗試，失敗只計數 log
    // 不往外拋（資料已 commit，維持不重排語意）。Set 已去重，
    // 不會重複失效同一觀眾。
    const invalidations = await mapBoundedParallelSettled(
      Array.from(affectedViewerIds),
      CACHE_INVALIDATION_CONCURRENCY,
      (viewerId) => cacheManager.invalidateTag(`viewer:${viewerId}`)
    );
    const failures = invalidations.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );
    if (failures.length > 0) {
      logger.warn(
        "ViewerMessage",
        `批次寫入後快取失效失敗 ${failures.length}/${invalidations.length} 位觀眾（資料已落地，靠 TTL 兜底）`,
        failures[0].reason
      );
    }
  } catch (sideEffectError) {
    logger.error(
      "ViewerMessage",
      "批次寫入 commit 後副作用失敗（資料已落地，不重排）",
      sideEffectError
    );
  }
}
