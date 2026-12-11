// 第 6 輪審查 CG N1 / CH N2：channelId 可能是 DB uuid 或 Twitch 數字 ID，
// 只接受 1..64 字元的英數與 -_。WebSocket 房間與公開 /api/streamer/:id/* 共用。
export const CHANNEL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidChannelId(value: unknown): value is string {
  return typeof value === "string" && CHANNEL_ID_PATTERN.test(value);
}
