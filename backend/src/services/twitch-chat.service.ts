/**
 * Twurple Chat Service
 *
 * 使用 @twurple/chat 提供 Twitch 聊天監聽功能：
 * - 連接到頻道聊天室
 * - 監聯訊息事件
 * - 處理訂閱、Cheer 等互動事件
 */

import { createChatServiceState, type ChatServiceState } from "./twitch-chat-state";
import { ChatHeatTracker } from "./twitch-chat-heat";
import { ChatEventHandlers } from "./twitch-chat-events";
import { ChatChannelManager } from "./twitch-chat-channels";
import { ChatConnectionManager } from "./twitch-chat-connection";

// 原 1503 行單一 class 依職責拆分——
// twitch-chat-state（跨職責連線狀態）、twitch-chat-heat（熱度/channelId
// 快取/清理）、twitch-chat-events（事件註冊與訊息處理）、
// twitch-chat-channels（加入/離開/rejoin）、twitch-chat-connection
// （初始化/重試/token 失效/disconnect）。本檔留 facade 編排與公開 API，
// 跨元件呼叫經 deps 直接接到所屬元件，行為不變。
export class TwurpleChatService {
  private readonly state: ChatServiceState;
  private readonly heat: ChatHeatTracker;
  private readonly events: ChatEventHandlers;
  private readonly channelManager: ChatChannelManager;
  private readonly connection: ChatConnectionManager;

  constructor() {
    this.state = createChatServiceState();
    this.heat = new ChatHeatTracker();
    this.channelManager = new ChatChannelManager(this.state);
    // connection 在 events 之後建立，但 events 的 deps 閉包在呼叫時
    // 才讀 this.connection，建構期不會觸發。
    this.events = new ChatEventHandlers(this.state, {
      rejoinTrackedChannels: () => this.channelManager.rejoinTrackedChannels(),
      ensureOwnChannelJoined: () => this.channelManager.ensureOwnChannelJoined(),
      handleAuthenticationFailure: (text, retryCount, expectedTokenId) =>
        this.connection.handleAuthenticationFailure(text, retryCount, expectedTokenId),
      disconnect: () => this.connection.disconnect(),
      scheduleRetry: () => this.connection.scheduleRetry(),
      checkChatHeat: (channelName, text) => this.heat.checkChatHeat(channelName, text),
      getChannelId: (channelName) => this.heat.getChannelId(channelName),
    });
    this.connection = new ChatConnectionManager(this.state, {
      setupEventHandlers: () => this.events.setupEventHandlers(),
      ensureCleanupInterval: () => this.heat.ensureCleanupInterval(),
      stopCleanupInterval: () => this.heat.stopCleanupInterval(),
      clearHeatData: () => this.heat.clearHeatData(),
    });
    // P1 Memory: Start periodic cleanup to prevent unbounded Map growth
    this.heat.startCleanupInterval();
  }

  // --- 公開 API（簽章不變） ---
  public initialize(maxRetries = 3, retryDelayMs = 5000): Promise<void> {
    return this.connection.initialize(maxRetries, retryDelayMs);
  }

  public ensureOwnChannelJoined(): Promise<void> {
    return this.channelManager.ensureOwnChannelJoined();
  }

  public joinChannel(channel: string, retryCount = 0): Promise<boolean> {
    return this.channelManager.joinChannel(channel, retryCount);
  }

  public leaveChannel(channel: string): Promise<void> {
    return this.channelManager.leaveChannel(channel);
  }

  /**
   * 獲取服務狀態
   */
  public getStatus() {
    return {
      connected: this.state.isConnected,
      channels: Array.from(this.state.channels),
      channelCount: this.state.channels.size,
    };
  }

  /**
   * 聊天監聽是否處於不可用狀態（已初始化過、目前不在初始化中、
   * 卻沒有連線）。涵蓋未設 TWITCH_CHAT_BOT_STREAMER_ID、找不到 token、缺 client
   * 憑證、連線失敗與執行中斷線。尚未初始化（啟動中）不算，避免剛啟動就誤報。
   * initializing 超過 5 分鐘（與 server twitch 看門狗同門檻）
   * 且未連線也算不可用——登入先觸發 initialize 卡住時 server
   * 看門狗會被「已在初始化」直接返回解除，這裡是唯一可見性。
   * 已連線時重建卡住不算（舊 client 仍在監聽）。
   */
  public isUnavailable(): boolean {
    if (!this.connection.initAttempted || this.state.isConnected) return false;
    return (
      !this.connection.initializing || Date.now() - this.connection.initializingSince > 5 * 60_000
    );
  }

  public disconnect(): Promise<void> {
    return this.connection.disconnect();
  }
}

// 單例模式
export const twurpleChatService = new TwurpleChatService();
