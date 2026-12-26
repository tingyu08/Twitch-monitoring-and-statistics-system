/**
 * ADN：EventSub service 拆分後，測試仍以單一 `service` 物件讀寫 private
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

export function eventSubServiceAccess<T extends object>(facade: T): AnyRecord {
  const record = facade as AnyRecord;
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
  });
}
