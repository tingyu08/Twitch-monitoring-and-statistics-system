/**
 * Twurple EventSub 共用 context（自 twurple-eventsub.service 拆出）：
 * 跨元件共享型別/常數、DB 重試與監控頻道查詢、共享狀態與小幫手。
 * 單一元件專屬的型別/欄位放在該元件檔，不進 context。
 */
import { prisma } from "../db/prisma";
import { logger } from "../utils/logger";
import { retryDatabaseOperation } from "../utils/db-retry";
import { withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";
import { TokenStatus } from "../types/db-values";
import { getSessionWriteAuthority } from "../config/session-write-authority";

const SESSION_WRITE_AUTHORITY = getSessionWriteAuthority();
export const EVENTSUB_WRITES_SESSION = SESSION_WRITE_AUTHORITY !== "job";
const EVENTSUB_DB_RETRY_OPTIONS = {
  maxRetries: 4,
  initialDelayMs: 400,
  maxDelayMs: 6000,
  backoffMultiplier: 2,
  jitterMs: 300,
};

// EventSub 訂閱物件介面
export interface EventSubSubscription {
  id: string;
  type: string;
  status: string;
  condition: Record<string, unknown>;
  created_at: string;
  cost: number;
  transport?: {
    method: string;
    callback: string;
  };
  // Helix 物件的 transport 在 _transport（getter 只有 transportMethod）
  _transport?: {
    method?: string;
    callback?: string;
  };
}

// ApiClient 類型（用於類型斷言）
export type ApiClientWithEventSub = {
  eventSub: {
    getSubscriptions(): Promise<{ data: EventSubSubscription[] }>;
    getSubscriptionsPaginated?: () => {
      getAll(): Promise<EventSubSubscription[]>;
    };
    getSubscriptionsForUserPaginated?: (userId: string) => {
      getAll(): Promise<EventSubSubscription[]>;
    };
    deleteSubscription(id: string): Promise<void>;
    deleteAllSubscriptions(): Promise<void>;
  };
};

// channel.cheer 需要實況主授權 bits:read。觀眾追蹤帶進來
// 的外部頻道從未登入本站，訂閱必定 403；舊寫法仍每 60–90 分鐘重打一次
// 無效 POST 並各印一筆 ERROR，呼叫量隨監控頻道數線性成長、還吃 app token
// 額度。改以 DB 證據判定授權：頻道所屬 streamer 有 active 且 scopes 含
// bits:read 的 token 才訂 cheer；實況主日後登入授權，30 分鐘 reconcile
// 會補訂（見 processMonitoredChannelSubscriptions），不必等重啟。
export interface MonitoredChannelRow {
  twitchChannelId: string;
  channelName: string;
  // 最近授權的 token。登入寫入新授權時一律重建該列，createdAt 即授權時間
  streamer?: { twitchTokens: Array<{ createdAt: Date }> } | null;
}

export const MONITORED_CHANNEL_SELECT = {
  twitchChannelId: true,
  channelName: true,
  streamer: {
    select: {
      twitchTokens: {
        where: { status: TokenStatus.ACTIVE, scopes: { contains: "bits:read" } },
        select: { createdAt: true },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  },
} as const;

export function hasCheerAuthorization(channel: MonitoredChannelRow): boolean {
  return (channel.streamer?.twitchTokens.length ?? 0) > 0;
}

// 遠端列是否屬本服務且為該頻道（callback 前綴相符、後綴末段
// 為頻道 id、condition 有值時相符）。退訂逐列比對用，不用 Map 索引，
// 同後綴重複列也要全刪。
export function isOwnSubscriptionRow(
  sub: EventSubSubscription,
  callbackUrlPrefix: string,
  twitchChannelId: string
): boolean {
  const callback = sub._transport?.callback ?? sub.transport?.callback;
  if (!callback?.startsWith(callbackUrlPrefix)) return false;
  const suffix = callback.slice(callbackUrlPrefix.length);
  if (suffix.includes("/") || suffix.split(".").pop() !== twitchChannelId) return false;
  const condition = sub.condition as { broadcaster_user_id?: string } | undefined;
  return !condition?.broadcaster_user_id || condition.broadcaster_user_id === twitchChannelId;
}

export async function withDbRetry<T>(operation: () => Promise<T>): Promise<T> {
  return retryDatabaseOperation(operation, EVENTSUB_DB_RETRY_OPTIONS);
}

// 啟動 subscribeToMonitoredChannels 與 runReconcile 共用的
// 監控頻道查詢原本無逾時——語句執行中卡死時啟動永遠到不了
// isInitialized／reconcile timer，reconcile 的 reconcilePromise
// 也永不清除、之後每輪全被防重入擋下。DB 封頂
// 依呼叫路徑而異——啟動/EventSub 路徑走主池 statement_timeout
// 預設 60 秒，sync-user-follows 在 runWithBackgroundDb 內觸發
// reconcile 的路徑走 job 池預設 9 分鐘（ALS context 一路傳下
// 去）；30 秒 app 逾時在兩者都先到，env 設 0 且 role 無預設或
// 網路停滯時無 DB 封頂。唯讀查詢在 retry 內層包 30 秒逾時
// TimeoutError 非 transient，逾時不重試、直接
// 拋給兩呼叫端既有 catch（啟動照常完成、60 秒後補訂；
// reconcile 本輪放棄、下輪再來）。等鎖者由 lock_timeout 20 秒
// 先回 55P03 並經 retry（共 5 次嘗試，約 106 秒）——那是等鎖
// 的既有上限，不在此另截。被放棄查詢仍占一條池連線直到
// statement_timeout 封頂或網路自行結束。逾時訊息用 "timed out"
// 不含 "timeout"：測試的 db-retry mock 以 /timeout/i 判重試。
export async function fetchMonitoredChannels() {
  return withDbRetry(() =>
    withTimeout(
      prisma.channel.findMany({
        where: { isMonitored: true },
        select: MONITORED_CHANNEL_SELECT,
      }),
      API_TIMEOUT_MS.LONG,
      "fetchMonitoredChannels timed out"
    )
  );
}

/**
 * 跨元件共享狀態與小幫手。欄位與原 TwurpleEventSubService 同名同初值；
 * scheduleRevokeReconcile 需呼叫 reconciler，callback 由 facade 建構時
 * 以必填參數注入（closure 延遲求值，建構完成前無呼叫路徑）。
 */
export class EventSubContext {
  constructor(private readonly reconcileCallback: () => Promise<void>) {}

  // EventSubMiddleware 透過動態導入，使用 unknown 類型
  middleware: unknown = null;
  // ApiClient 透過動態導入，使用 unknown 類型
  apiClient: unknown = null;
  isInitialized = false;
  subscribedChannels: Set<string> = new Set();
  // authorization_revoked / user_removed 等不可重訂的撤銷，
  // 記下來讓 reconcile 跳過，避免每輪都打一輪 Twitch API 必失敗。
  // 撤銷標記帶時間戳、1 小時過期；重新授權後 reconcile 可補訂，
  // 不必等程序重啟（建立仍 403 時 onSubscriptionCreateFailure 會重新標記）
  revokedChannels: Map<string, number> = new Map();
  // 被撤銷的單一 topic 待重建（只重建該 topic，不要
  // 四個全重建，否則還活著的訂閱回 409 又觸發建立失敗、每輪迴圈）。
  pendingTopicResubscribe = new Map<string, Set<string>>();
  // cheer 403（授權已撤銷但 DB 未更新）時間，節流期滿或實況主重新
  // 授權後 reconcile 再試（見 isCheerThrottled），不必等重啟；DB 已無
  // bits:read 證據時 reconcile 丟棄該 pending，不無限保留
  cheerForbiddenAt = new Map<string, number>();
  // 建立失敗補訂次數上限，避免無限迴圈
  createFailureRetries = new Map<string, { count: number; lastAt: number }>();
  // 保存 Twurple subscription 物件，unsubscribe 時用
  // stop 清 Twurple 內部快取，否則頻道恢復監控時 start 以為已恢復、
  // 不打 API，Twitch 端其實沒有訂閱。
  // 記錄 topic，重建單一 topic 前可先 stop 並移除舊物件。
  subscriptionObjects = new Map<
    string,
    Array<{
      topic: string;
      createdAt: number;
      subscription: { stop: () => void; verified?: boolean };
    }>
  >();
  // 大量撤銷只排一次 reconcile（單一計時器合併），且
  // reconcile 不重入；執行中又被要求則結束後再補跑一次。
  revokeReconcileTimer: NodeJS.Timeout | null = null;
  // 退訂未完成的頻道（遠端列刪除非 404 失敗或列表查詢失敗）。
  // unsubscribeFromChannel 已 stop 本地物件並移出 subscribedChannels，
  // 不記下來 reconcile 退訂迴圈看不到、遠端列佔 quota 永不重試；
  // 下輪 reconcile 對仍未監控者重跑退訂，恢復監控或退訂成功即移除。
  pendingUnsubscribeChannels = new Set<string>();
  // 撤銷通知到達時間（key 為 Twurple subscription id，topic.channelId）。
  // 遠端列表抓取期間收到撤銷時，列表快照的 enabled 列已是舊狀態，
  // adopt 須跳過，否則 resume 假存活、補訂延後一輪以上。
  revokedRemoteAt = new Map<string, number>();
  // 刪除進行中的遠端訂閱 id（Helix id）。刪除逾時後可能仍在背景
  // 完成，該列不可 adopt，否則晚到的刪除生效後變假存活。
  inFlightDeleteIds = new Set<string>();
  // 本輪 reconcile 遠端呼叫逾時次數，達 3 次熔斷（後續遠端呼叫
  // 直接拋錯走既有失敗路徑），避免大量壞列逐筆各等 30 秒拖住整輪。
  remoteTimeoutsThisReconcile = 0;
  // 本服務 callback 前綴，reconcile 比對遠端訂閱歸屬用
  callbackUrlPrefix: string | null = null;

  isRevokedChannel(twitchChannelId: string): boolean {
    const at = this.revokedChannels.get(twitchChannelId);
    if (at === undefined) return false;
    if (Date.now() - at >= 60 * 60 * 1000) {
      this.revokedChannels.delete(twitchChannelId);
      return false;
    }
    return true;
  }

  // cheer 403／撤銷後 1 小時內不重試，避免授權還沒恢復就反覆送出必定
  // 403 的訂閱。之後重新授權過就不再節流，否則到期前的 Bits 全部漏記
  // 且補不回來。須比 createdAt：updatedAt 在刷新、驗證憑證時也會變，
  // 不代表重新授權。
  isCheerThrottled(channel: MonitoredChannelRow | undefined, twitchChannelId: string): boolean {
    const at = this.cheerForbiddenAt.get(twitchChannelId);
    if (at === undefined || Date.now() - at >= 60 * 60 * 1000) return false;
    const authorizedAt = channel?.streamer?.twitchTokens[0]?.createdAt;
    return !authorizedAt || authorizedAt.getTime() <= at;
  }

  // pending topic 一律就地加進既有 Set（reconcile 快照持有原 Set
  // 參照，換新 Set 會漏讀 await 期間新增的 topic）。單數參數避免
  // string 誤傳被當 Iterable 逐字元加入。
  addPendingTopic(twitchChannelId: string, topic: string): void {
    const topics = this.pendingTopicResubscribe.get(twitchChannelId) ?? new Set();
    topics.add(topic);
    this.pendingTopicResubscribe.set(twitchChannelId, topics);
  }

  // 已有排程就不再排，同一波撤銷/建立失敗合併成一次 reconcile。
  scheduleRevokeReconcile(): void {
    if (this.revokeReconcileTimer) return;
    this.revokeReconcileTimer = setTimeout(() => {
      this.revokeReconcileTimer = null;
      void this.reconcileCallback();
    }, 60_000);
    this.revokeReconcileTimer.unref?.();
  }

  // 清 Twurple _twitchSubscriptions 舊快取（不清的話重訂會 resume
  // 死訂閱不打 API）。以 method 呼叫保住 middleware 的 this；
  // 例外不吞，兩處呼叫端語意不同（job 刪除路徑拋錯跳過 log、
  // 遺失補訂路徑自行 try/catch 後仍排 pending）。
  dropTwurpleSubscription(remoteId: string): void {
    const middleware = this.middleware as {
      _dropTwitchSubscription?: (id: string) => void;
    } | null;
    middleware?._dropTwitchSubscription?.(remoteId);
  }

  // 遠端呼叫 30 秒逾時（同列表查詢）。逾時不代表操作
  // 失敗（刪除可能仍在背景完成），呼叫端既有失敗語意照走，下輪
  // 遠端列已消失或 404 自然收斂。本輪逾時達 3 次熔斷，後續呼叫
  // 直接拋錯不打 API，避免大量壞列逐筆各等 30 秒拖住 reconcile
  // （防重入下後續 reconcile 全被擋）。Promise.race 已掛 rejection
  // 處理，底層晚到 rejection 不會 unhandled。
  async callRemoteWithTimeout<T>(operation: () => Promise<T>, label: string): Promise<T> {
    if (this.remoteTimeoutsThisReconcile >= 3) {
      throw Object.assign(new Error(`${label} skipped: remote timeout circuit open`), {
        code: "EVENTSUB_REMOTE_CIRCUIT_OPEN",
      });
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      // return await 不可省：少了 await，finally 會立刻清掉 timer
      // 使逾時失效，catch 也接不到 rejection。
      return await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                Object.assign(new Error(`${label} timed out`), {
                  code: "EVENTSUB_REMOTE_TIMEOUT",
                })
              ),
            30_000
          );
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      if ((error as { code?: string })?.code === "EVENTSUB_REMOTE_TIMEOUT") {
        this.remoteTimeoutsThisReconcile += 1;
        if (this.remoteTimeoutsThisReconcile === 3) {
          logger.warn(
            "TwurpleEventSub",
            "遠端呼叫本輪已逾時 3 次，熔斷後續遠端呼叫，下輪 reconcile 再試"
          );
        }
      }
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // 刪除遠端訂閱（30 秒逾時+熔斷）。進行中 id 記錄供 adopt
  // 跳過；逾時後底層完成才移除記錄。
  async deleteRemoteSubscription(apiClient: ApiClientWithEventSub, id: string): Promise<void> {
    return this.callRemoteWithTimeout(() => {
      this.inFlightDeleteIds.add(id);
      const deletion = apiClient.eventSub.deleteSubscription(id);
      const clear = (): void => {
        this.inFlightDeleteIds.delete(id);
      };
      deletion.then(clear, clear);
      return deletion;
    }, "deleteSubscription");
  }

  // 分頁抓遠端訂閱，30 秒逾時。失敗回 null（呼叫端跳過本輪比對，
  // 不可當全部遺失）。
  async fetchRemoteSubscriptions(
    apiClient: ApiClientWithEventSub
  ): Promise<EventSubSubscription[] | null> {
    try {
      return await this.callRemoteWithTimeout(
        () =>
          apiClient.eventSub.getSubscriptionsPaginated
            ? apiClient.eventSub.getSubscriptionsPaginated().getAll()
            : apiClient.eventSub.getSubscriptions().then((r) => r.data),
        "getSubscriptions"
      );
    } catch (error) {
      logger.warn("TwurpleEventSub", "遠端訂閱比對抓取失敗，跳過本輪", error);
      return null;
    }
  }
}
