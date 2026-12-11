// 第 6 輪審查 BS：channelId 不存在時以專用錯誤通知 controller 回 404
// （以前 upsert 撞 FK 變成 500）。獨立檔案，避免 service 被 mock 時 class 消失。
export class LifetimeStatsChannelNotFoundError extends Error {
  constructor(channelId: string) {
    super(`Channel not found: ${channelId}`);
    this.name = "LifetimeStatsChannelNotFoundError";
  }
}
