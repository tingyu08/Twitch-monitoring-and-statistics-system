/**
 * Socket.IO 事件 runtime 守衛。
 *
 * 編譯期契約（socket-events.ts，與 backend 逐字鏡像）管不到分開部署的
 * 版本差（前端 Vercel、後端 VPS、舊分頁連新後端），handler 入口先收
 * unknown、過守衛才取得契約型別。分級比照 response-guards 慣例：
 * - 識別欄位（channelId/channelName）至少一者為 string，更新端有其一
 *   即可套用；toast 端另要求 channelName（呼叫端檢查）。
 * - startedAt 型別錯誤降為 null 照常套用，不丟整個事件（次要欄位
 *   不該擋開台狀態；null 是契約合法值，helpers 已處理）。
 * - 數值欄位（messageCountDelta/viewerCount/heatLevel/viewers）必須是
 *   有限數字：undefined/NaN 曾通過 `<= 0` 判斷把 NaN 寫進頻道快取。
 * 守衛回 null 時呼叫端 console.warn 事件名，漂移不靜默。
 */
import { omitUndefined } from "./omit-undefined";
import type {
  ChannelUpdatePayload,
  ChatHeatPayload,
  StatsUpdateBatchPayload,
  StatsUpdatePayload,
  StreamOfflinePayload,
  StreamOnlinePayload,
  StreamRaidPayload,
} from "./socket-events";

function isRecord(data: unknown): data is Record<string, unknown> {
  return !!data && typeof data === "object" && !Array.isArray(data);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function optionalStringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function hasChannelIdentity(data: Record<string, unknown>): boolean {
  return typeof data.channelId === "string" || typeof data.channelName === "string";
}

function normalizeStartedAt(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function parseStreamOnlinePayload(data: unknown): StreamOnlinePayload | null {
  if (!isRecord(data) || !hasChannelIdentity(data)) return null;
  return omitUndefined<StreamOnlinePayload>({
    channelId: optionalStringField(data.channelId) as string,
    channelName: optionalStringField(data.channelName) as string,
    twitchChannelId: optionalStringField(data.twitchChannelId),
    displayName: optionalStringField(data.displayName),
    title: optionalStringField(data.title),
    gameName: optionalStringField(data.gameName),
    viewerCount: isFiniteNumber(data.viewerCount) ? data.viewerCount : undefined,
    startedAt: normalizeStartedAt(data.startedAt),
    notify: typeof data.notify === "boolean" ? data.notify : undefined,
  });
}

export function parseStreamOfflinePayload(data: unknown): StreamOfflinePayload | null {
  if (!isRecord(data) || !hasChannelIdentity(data)) return null;
  return omitUndefined<StreamOfflinePayload>({
    channelId: optionalStringField(data.channelId) as string,
    channelName: optionalStringField(data.channelName) as string,
    twitchChannelId: optionalStringField(data.twitchChannelId),
    durationSeconds: isFiniteNumber(data.durationSeconds) ? data.durationSeconds : undefined,
  });
}

export function parseChannelUpdatePayload(data: unknown): ChannelUpdatePayload | null {
  if (!isRecord(data)) return null;
  const hasIdentity =
    typeof data.channelId === "string" ||
    typeof data.channelName === "string" ||
    typeof data.twitchChannelId === "string";
  if (!hasIdentity) return null;
  return omitUndefined<ChannelUpdatePayload>({
    channelId: optionalStringField(data.channelId),
    channelName: optionalStringField(data.channelName),
    twitchChannelId: optionalStringField(data.twitchChannelId),
    title: optionalStringField(data.title),
    gameName: optionalStringField(data.gameName),
    viewerCount: isFiniteNumber(data.viewerCount) ? data.viewerCount : undefined,
    startedAt: normalizeStartedAt(data.startedAt),
  });
}

export function parseStatsUpdatePayload(data: unknown): StatsUpdatePayload | null {
  if (!isRecord(data)) return null;
  if (typeof data.channelId !== "string" || !isFiniteNumber(data.messageCountDelta)) {
    return null;
  }
  return { channelId: data.channelId, messageCountDelta: data.messageCountDelta };
}

export function parseStatsUpdateBatchPayload(data: unknown): StatsUpdateBatchPayload | null {
  if (!isRecord(data) || !Array.isArray(data.updates)) return null;
  // 逐筆過濾：壞筆丟棄、好筆照套，不因一筆壞掉整批。
  const updates = data.updates
    .map((item) => parseStatsUpdatePayload(item))
    .filter((item): item is StatsUpdatePayload => item !== null);
  return { updates };
}

export function parseChatHeatPayload(data: unknown): ChatHeatPayload | null {
  if (!isRecord(data)) return null;
  if (typeof data.channelName !== "string" || !isFiniteNumber(data.heatLevel)) return null;
  return {
    channelId: optionalStringField(data.channelId) as string,
    channelName: data.channelName,
    heatLevel: data.heatLevel,
  };
}

export function parseStreamRaidPayload(data: unknown): StreamRaidPayload | null {
  if (!isRecord(data)) return null;
  if (
    typeof data.channelName !== "string" ||
    typeof data.raider !== "string" ||
    !isFiniteNumber(data.viewers)
  ) {
    return null;
  }
  return {
    channelId: optionalStringField(data.channelId) as string,
    channelName: data.channelName,
    raider: data.raider,
    viewers: data.viewers,
  };
}
