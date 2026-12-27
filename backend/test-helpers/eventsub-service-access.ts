import type { EventSubContext } from "../src/services/twurple-eventsub-context";
import type { EventSubEventHandlers } from "../src/services/twurple-eventsub-handlers";
import type { EventSubLifecycle } from "../src/services/twurple-eventsub-lifecycle";
import type { EventSubReconciler } from "../src/services/twurple-eventsub-reconcile";
import type { EventSubSubscriptions } from "../src/services/twurple-eventsub-subscriptions";
import type { twurpleEventSubService } from "../src/services/twurple-eventsub.service";

type TwurpleEventSubService = typeof twurpleEventSubService;

/** 以 indexed access 取 private 成員真型別，逐元件列出測試用到的鍵。 */
type PickPrivate<T, K extends string> = { [P in K]: T[P & keyof T] };

export type EventSubServiceAccess = TwurpleEventSubService &
  PickPrivate<
    EventSubContext,
    | "callbackUrlPrefix"
    | "cheerForbiddenAt"
    | "createFailureRetries"
    | "inFlightDeleteIds"
    | "isInitialized"
    | "pendingTopicResubscribe"
    | "pendingUnsubscribeChannels"
    | "remoteTimeoutsThisReconcile"
    | "revokeReconcileTimer"
    | "revokedChannels"
    | "revokedRemoteAt"
    | "subscribedChannels"
  > &
  PickPrivate<
    EventSubEventHandlers,
    "cheerRetryInFlight" | "handleChannelCheer" | "handleStreamOffline" | "handleStreamOnline"
  > &
  PickPrivate<EventSubSubscriptions, "unsubscribeDeleteFailures"> &
  PickPrivate<EventSubReconciler, "reconcilePromise" | "reconcileRerunRequested"> &
  PickPrivate<
    EventSubLifecycle,
    "middlewareApplied" | "reconcileTimer" | "registerSubscriptionListeners"
  > & {
    apiClient: {
      eventSub: {
        getSubscriptionsPaginated?: jest.Mock;
        getSubscriptionsForUserPaginated?: jest.Mock;
        deleteSubscription: jest.Mock;
      };
    } | null;
    middleware: {
      _dropTwitchSubscription?: jest.Mock;
      _twitchSubscriptions?: unknown;
      onRevoke?: jest.Mock;
      onSubscriptionCreateFailure?: jest.Mock;
      onStreamOnline?: jest.Mock;
      onStreamOffline?: jest.Mock;
      onChannelUpdate?: jest.Mock;
      onChannelCheer?: jest.Mock;
    } | null;
    subscriptionObjects: Map<
      string,
      Array<{
        topic: string;
        createdAt: number;
        subscription: {
          stop: jest.Mock;
          verified?: boolean;
          _twitchSubscriptionData?: { id: string };
        };
      }>
    >;
    // 已移除的舊方法：型別明寫 undefined，執行期反向斷言守住不被加回
    incrementCheerDailyAgg: undefined;
    flushCheerDailyAggBuffer: undefined;
  };

/**
 * EventSub service 拆分後，測試仍以單一 `service` 物件讀寫 private
 * 欄位/呼叫 private 方法。本 helper 以 Proxy 把屬性路由到實際擁有它的
 * 元件（facade / ctx / handlers / subscriptions / reconciler / lifecycle）：
 * - 讀取：依序找擁有該屬性的元件，函式綁定該元件回傳；都沒有回 undefined
 *   （反向斷言如 incrementCheerDailyAgg 應為 undefined，若有人加回任一
 *   元件，斷言會正確變紅，不會被 facade 遮蔽）。
 * - 寫入：只允許寫入已存在屬性的擁有者，未知屬性直接 throw，
 *   避免打錯字在 facade 上長出新屬性、狀態卻沒改的靜默失效。
 * 拆分前（單一 class）owners 只有 facade 本身，行為等同直接存取。
 */
type AnyRecord = Record<string | symbol, unknown>;

export function eventSubServiceAccess(facade: TwurpleEventSubService): EventSubServiceAccess {
  const record = facade as unknown as AnyRecord;
  const owners: AnyRecord[] = [
    record,
    record.ctx as AnyRecord,
    record.handlers as AnyRecord,
    record.subscriptions as AnyRecord,
    record.reconciler as AnyRecord,
    record.lifecycle as AnyRecord,
  ].filter((owner): owner is AnyRecord => typeof owner === "object" && owner !== null);

  const findOwner = (prop: string | symbol): AnyRecord | undefined =>
    owners.find((owner) => prop in owner);

  return new Proxy(record, {
    get(_target, prop) {
      const owner = findOwner(prop);
      if (!owner) return undefined;
      const value = owner[prop];
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(owner)
        : value;
    },
    set(_target, prop, value) {
      const owner = findOwner(prop);
      if (!owner) {
        throw new Error(`eventSubServiceAccess: unknown property ${String(prop)}`);
      }
      owner[prop] = value;
      return true;
    },
  }) as unknown as EventSubServiceAccess;
}
