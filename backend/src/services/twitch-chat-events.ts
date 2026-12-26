import { logger } from "../utils/logger";
import { viewerMessageRepository } from "../services/viewer-message.repository";
import type {
  TwitchChatMessage,
  TwitchSubInfo,
  TwitchGiftSubInfo,
  TwitchRaidInfo,
} from "../types/twurple-chat.types";
import { webSocketGateway } from "./websocket.gateway";
import { MessageType } from "../types/db-values";
import { describeTwitchError } from "../utils/twitch-auth-error";
import type { ChatServiceState } from "./twitch-chat-state";

// ADT（rescore-2 #1）：自 twitch-chat.service 拆出，行為與原版完全相同。
// Twurple 事件註冊與訊息/訂閱/贈訂/Raid 處理。跨元件呼叫與有 spy 的
// 呼叫點經同步 callback 回 facade 動態分派，編排行為不變。

export interface ChatEventDeps {
  handleMessage: (channel: string, user: string, text: string, msg: TwitchChatMessage) => void;
  handleSubscription: (
    channel: string,
    user: string,
    subInfo: TwitchSubInfo,
    msg: TwitchChatMessage | null
  ) => void;
  handleGiftSub: (
    channel: string,
    user: string,
    subInfo: TwitchGiftSubInfo,
    msg: TwitchChatMessage | null
  ) => void;
  handleRaid: (
    channel: string,
    user: string,
    raidInfo: TwitchRaidInfo,
    msg: TwitchChatMessage | null
  ) => Promise<void>;
  rejoinTrackedChannels: () => Promise<void>;
  ensureOwnChannelJoined: () => Promise<void>;
  handleAuthenticationFailure: (
    text: string,
    retryCount: number,
    expectedTokenId?: string | null
  ) => Promise<void>;
  disconnect: () => Promise<void>;
  scheduleRetry: () => void;
  checkChatHeat: (channelName: string, text: string) => Promise<void>;
  getChannelId: (channelName: string) => Promise<string | null>;
}

export class ChatEventHandlers {
  constructor(
    private state: ChatServiceState,
    private deps: ChatEventDeps
  ) {}

  /**
   * 設定事件處理器
   */
  setupEventHandlers(): void {
    if (!this.state.chatClient) return;
    // handler 綁在 this 上，舊 client quit 後的事件不能覆蓋新 client
    // 狀態（onDisconnect 把 isConnected 設 false 等），每個 handler 先驗身分。
    const client = this.state.chatClient;
    // 綁定此 client 的 token。重建時 currentTokenId 先換新、舊 client
    // 稍後才 quit，舊 client 驗證失敗不可把新 token 標 invalid。
    const clientTokenId = this.state.currentTokenId;
    const isCurrent = () => client === this.state.chatClient;

    // 監聽一般訊息
    client.onMessage((channel: string, user: string, text: string, msg: TwitchChatMessage) => {
      if (!isCurrent()) return;
      this.deps.handleMessage(channel, user, text, msg);
    });

    client.onAction?.((channel: string, user: string, text: string, msg: TwitchChatMessage) => {
      if (!isCurrent()) return;
      this.deps.handleMessage(channel, user, text, msg);
    });

    // 監聯訂閱事件
    client.onSub(
      (channel: string, user: string, subInfo: TwitchSubInfo, msg: TwitchChatMessage | null) => {
        if (!isCurrent()) return;
        this.deps.handleSubscription(channel, user, subInfo, msg);
      }
    );

    // 監聽續訂事件
    client.onResub(
      (channel: string, user: string, subInfo: TwitchSubInfo, msg: TwitchChatMessage | null) => {
        if (!isCurrent()) return;
        this.deps.handleSubscription(channel, user, subInfo, msg);
      }
    );

    // 監聽贈送訂閱
    client.onSubGift(
      (
        channel: string,
        user: string,
        subInfo: TwitchGiftSubInfo,
        msg: TwitchChatMessage | null
      ) => {
        if (!isCurrent()) return;
        this.deps.handleGiftSub(channel, user, subInfo, msg);
      }
    );

    // 監聽揪團 (Raid)
    client.onRaid(
      (channel: string, user: string, raidInfo: TwitchRaidInfo, msg: TwitchChatMessage | null) => {
        if (!isCurrent()) return;
        // XY：handleRaid 內部 try/catch 全包，fire-and-forget 加 void
        void this.deps.handleRaid(channel, user, raidInfo, msg);
      }
    );

    // 監聽斷線事件
    client.onDisconnect((manually: boolean, reason: Error | undefined) => {
      if (!isCurrent()) return;
      this.state.isConnected = false;
      this.state.connectionGeneration += 1;
      this.state.reconnectInFlight = false;
      if (!manually) {
        logger.warn("Twurple Chat", `已斷線：${reason}`);
      }
    });

    // 監聽連線事件。ZN：onConnect 只是 socket 連上，IRC 驗證
    // 尚未完成，不可設 isConnected；設 false 確保驗證成功是
    // false→true 轉換（重連時舊狀態不可殘留）
    client.onConnect(() => {
      if (!isCurrent()) return;
      this.state.isConnected = false;
      logger.info("Twurple Chat", "已連接，等待驗證");
    });

    // ZN：驗證成功（ircv3 onRegister）才是可用連線，isConnected
    // 只在此設 true；只在 false→true 時 rejoin，避免同連線重複
    // 觸發重送 JOIN。先 rejoin 再補 own channel（並行時 own
    // 可能因已在集合被跳過、rejoin 失敗後要等健康檢查才補）
    client.onAuthenticationSuccess(() => {
      if (!isCurrent() || this.state.isConnected) return;
      this.state.isConnected = true;
      logger.info("Twurple Chat", "已連接/重連");
      void (async () => {
        await this.deps.rejoinTrackedChannels();
        await this.deps.ensureOwnChannelJoined();
      })().catch((err) => logger.error("Twurple Chat", "驗證成功後重新加入頻道失敗", err));
    });

    // 監聽驗證失敗（5：`connect` 在驗證完成前就回傳，IRC
    // 驗證失敗不會 reject，要靠這個事件；Twurple 自己也會用 backoff 重試，
    // handler 必須先 quit 停掉它，否則會和我方的重選 timer 打架）。
    if (typeof client.onAuthenticationFailure === "function") {
      client.onAuthenticationFailure((text: string, retryCount: number) => {
        if (!isCurrent() || clientTokenId !== this.state.currentTokenId) return;
        void this.deps.handleAuthenticationFailure(text, retryCount, clientTokenId);
      });
    }

    // 取 token 時 validate 暫時性失敗（5xx/網路）會觸發
    // onTokenFetchFailure，ircv3 隨後 quit（手動斷線、不自動重連），
    // onDisconnect 也不排重試，聊天監聽會停擺到有人登入或重啟。
    // 這不是 token 已死的證據，不標 INVALID；斷線後排背景重試重選。
    if (typeof client.onTokenFetchFailure === "function") {
      client.onTokenFetchFailure((error: Error) => {
        if (!isCurrent() || clientTokenId !== this.state.currentTokenId) return;
        logger.error("Twurple Chat", "取 Token 失敗，排背景重試", describeTwitchError(error));
        void (async () => {
          await this.deps.disconnect();
          this.deps.scheduleRetry();
        })();
      });
    }
  }

  /**
   * 處理一般訊息
   */
  handleMessage(channel: string, user: string, text: string, msg: TwitchChatMessage): void {
    const channelName = channel.replace(/^#/, "");

    try {
      // 1. 轉換訊息格式
      const parsedMessage = {
        viewerId: msg.userInfo.userId,
        username: user,
        displayName: msg.userInfo.displayName,
        messageText: text,
        messageType: msg.bits && msg.bits > 0 ? MessageType.CHEER : MessageType.CHAT,
        timestamp: msg.date,
        badges: this.extractBadges(msg),
        bitsAmount: msg.bits || null,
        emotesUsed: this.extractEmotes(msg),
        twitchMessageId: msg.id,
      };

      // 2. 儲存訊息
      // XY：saveMessage 內部 catch 記 log 不 rethrow，fire-and-forget 加 void
      void viewerMessageRepository.saveMessage(channelName, parsedMessage);

      // 3. 檢測熱度 (Heat Check) - now async, fire and forget
      this.deps
        .checkChatHeat(channelName, text)
        .catch((err) => logger.error("Twurple Chat", "檢查聊天室熱度時發生錯誤", err));
    } catch (err) {
      logger.error("Twurple Chat", "處理聊天室訊息失敗", err);
    }
  }

  /**
   * 處理訂閱事件
   */
  handleSubscription(
    channel: string,
    user: string,
    subInfo: TwitchSubInfo,
    msg: TwitchChatMessage | null
  ): void {
    const channelName = channel.replace(/^#/, "");

    try {
      const parsedMessage = {
        viewerId: msg?.userInfo?.userId || user,
        username: user,
        displayName: subInfo.displayName || user,
        messageText: subInfo.message || "",
        messageType: MessageType.SUBSCRIPTION,
        timestamp: msg?.date ?? new Date(),
        badges: null as Record<string, string> | null,
        bitsAmount: null as number | null,
        emotesUsed: null as string[] | null,
        twitchMessageId: msg?.id,
      };

      // XY：saveMessage 內部 catch 記 log 不 rethrow，fire-and-forget 加 void
      void viewerMessageRepository.saveMessage(channelName, parsedMessage);

      // 訂閱也算熱度 - now async, fire and forget
      this.deps
        .checkChatHeat(channelName, "New Subscription!")
        .catch((err) => logger.error("Twurple Chat", "檢查聊天室熱度時發生錯誤", err));
    } catch (err) {
      logger.error("Twurple Chat", "處理訂閱事件失敗", err);
    }
  }

  // ... (保留 handleGiftSub, extractBadges, extractEmotes, getStatus, disconnect)

  /**
   * 處理贈送訂閱
   */
  handleGiftSub(
    channel: string,
    user: string,
    subInfo: TwitchGiftSubInfo,
    msg: TwitchChatMessage | null
  ): void {
    const channelName = channel.replace(/^#/, "");

    try {
      const parsedMessage = {
        viewerId: msg?.userInfo?.userId || user,
        username: user,
        displayName: subInfo.gifterDisplayName || user,
        // 受贈者不是此筆記錄的主體，不把其 displayName 存進贈送者的
        // messageText（受贈者刪帳也清不到）；改固定字串。
        messageText: "Gifted sub",
        messageType: MessageType.GIFT_SUBSCRIPTION,
        timestamp: msg?.date ?? new Date(),
        badges: null as Record<string, string> | null,
        bitsAmount: null as number | null,
        emotesUsed: null as string[] | null,
        twitchMessageId: msg?.id,
      };

      // XY：saveMessage 內部 catch 記 log 不 rethrow，fire-and-forget 加 void
      void viewerMessageRepository.saveMessage(channelName, parsedMessage);

      // Gift sub 也算熱度 - now async, fire and forget
      this.deps
        .checkChatHeat(channelName, "Gift Sub!")
        .catch((err) => logger.error("Twurple Chat", "檢查聊天室熱度時發生錯誤", err));
    } catch (err) {
      logger.error("Twurple Chat", "處理贈送訂閱事件失敗", err);
    }
  }

  /**
   * 處理揪團 (Raid)
   * P1 Optimization: Now uses room-based broadcasting with channelId
   */
  async handleRaid(
    channel: string,
    user: string,
    raidInfo: TwitchRaidInfo,
    msg: TwitchChatMessage | null
  ): Promise<void> {
    const channelName = channel.replace(/^#/, "");

    try {
      const viewerCount = raidInfo.viewerCount;
      const parsedMessage = {
        viewerId: msg?.userInfo?.userId || user,
        username: user,
        displayName: raidInfo.displayName || user,
        messageText: `Raid with ${viewerCount} viewers`,
        messageType: MessageType.RAID,
        timestamp: msg?.date ?? new Date(),
        badges: null as Record<string, string> | null,
        bitsAmount: null as number | null,
        emotesUsed: null as string[] | null,
        twitchMessageId: msg?.id,
      };

      // XY：saveMessage 內部 catch 記 log 不 rethrow，fire-and-forget 加 void
      void viewerMessageRepository.saveMessage(channelName, parsedMessage);

      // Get channelId for room-based broadcasting
      const channelId = await this.deps.getChannelId(channelName);
      if (channelId) {
        // 強制推播 Raid 事件 (room-based)
        webSocketGateway.broadcastRaid({
          channelId,
          channelName,
          raider: raidInfo.displayName || user,
          viewers: viewerCount,
        });
      }

      await this.deps.checkChatHeat(channelName, `Raid from ${user}`);
    } catch (err) {
      logger.error("Twurple Chat", "處理 Raid 事件失敗", err);
    }
  }

  /**
   * 提取徽章資訊
   */
  extractBadges(msg: TwitchChatMessage): Record<string, string> | null {
    try {
      const badges: Record<string, string> = {};
      const badgeInfo = msg.userInfo.badges;

      if (badgeInfo) {
        badgeInfo.forEach((version: string, badge: string) => {
          badges[badge] = version;
        });
      }

      return Object.keys(badges).length > 0 ? badges : null;
    } catch {
      return null;
    }
  }

  /**
   * 提取表情符號資訊
   */
  extractEmotes(msg: TwitchChatMessage): string[] | null {
    try {
      const emotes = msg.emoteOffsets;
      if (!emotes || emotes.size === 0) return null;

      const emoteIds: string[] = [];
      emotes.forEach((offsets: string[], emoteId: string) => {
        // emoteOffsets 是「表情 ID → 出現位置陣列」，
        // 每種只 push 一次會把 Kappa Kappa Kappa 計成 1（下游以
        // emotes.length 當 emoteCount）。每個位置 push 一次；位置陣列
        // 異常為空/非陣列時退回計 1，保留舊行為。
        const occurrences = Array.isArray(offsets) && offsets.length > 0 ? offsets.length : 1;
        for (let i = 0; i < occurrences; i++) {
          emoteIds.push(emoteId);
        }
      });

      return emoteIds.length > 0 ? emoteIds : null;
    } catch {
      return null;
    }
  }
}
