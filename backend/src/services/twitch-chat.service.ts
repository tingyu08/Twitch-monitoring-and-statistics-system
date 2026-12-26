/**
 * Twurple Chat Service
 *
 * 使用 @twurple/chat 提供 Twitch 聊天監聽功能：
 * - 連接到頻道聊天室
 * - 監聯訊息事件
 * - 處理訂閱、Cheer 等互動事件
 */

import type {
  ChatClientInterface,
  TwitchChatMessage,
  TwitchSubInfo,
  TwitchGiftSubInfo,
  TwitchRaidInfo,
} from "../types/twurple-chat.types";
import type { TokenWriteOutcome } from "./token-persistence";
import type { pickActiveStreamerToken } from "./twitch-token-picker";
import {
  createChatServiceState,
  type ChatServiceState,
  type PendingJoin,
} from "./twitch-chat-state";
import { ChatHeatTracker } from "./twitch-chat-heat";
import { ChatEventHandlers } from "./twitch-chat-events";
import { ChatChannelManager } from "./twitch-chat-channels";
import { ChatConnectionManager } from "./twitch-chat-connection";

// ADT（rescore-2 #1）：原 1503 行單一 class 依職責拆分——
// twitch-chat-state（跨職責連線狀態）、twitch-chat-heat（熱度/channelId
// 快取/清理）、twitch-chat-events（事件註冊與訊息處理）、
// twitch-chat-channels（加入/離開/rejoin）、twitch-chat-connection
// （初始化/重試/token 失效/disconnect）。本檔留 facade 編排與公開 API，
// 行為不變。元件狀態經下方 accessor 委派、跨元件與有 spy 的呼叫經
// this.xxx 同步動態分派，既有測試的 private 存取與 spy 行為維持原樣。
export class TwurpleChatService {
  private readonly state: ChatServiceState;
  private readonly heat: ChatHeatTracker;
  private readonly events: ChatEventHandlers;
  private readonly channelManager: ChatChannelManager;
  private readonly connection: ChatConnectionManager;

  constructor() {
    this.state = createChatServiceState();
    this.heat = new ChatHeatTracker({
      cleanupStaleHeatData: () => this.cleanupStaleHeatData(),
    });
    this.channelManager = new ChatChannelManager(this.state);
    this.events = new ChatEventHandlers(this.state, {
      handleMessage: (channel, user, text, msg) => this.handleMessage(channel, user, text, msg),
      handleSubscription: (channel, user, subInfo, msg) =>
        this.handleSubscription(channel, user, subInfo, msg),
      handleGiftSub: (channel, user, subInfo, msg) =>
        this.handleGiftSub(channel, user, subInfo, msg),
      handleRaid: (channel, user, raidInfo, msg) => this.handleRaid(channel, user, raidInfo, msg),
      rejoinTrackedChannels: () => this.rejoinTrackedChannels(),
      ensureOwnChannelJoined: () => this.ensureOwnChannelJoined(),
      handleAuthenticationFailure: (text, retryCount, expectedTokenId) =>
        this.connection.handleAuthenticationFailure(text, retryCount, expectedTokenId),
      disconnect: () => this.disconnect(),
      scheduleRetry: () => this.scheduleRetry(),
      checkChatHeat: (channelName, text) => this.checkChatHeat(channelName, text),
      getChannelId: (channelName) => this.getChannelId(channelName),
    });
    this.connection = new ChatConnectionManager(this.state, {
      initializeInternal: (tokenRecord) => this.initializeInternal(tokenRecord),
      setupEventHandlers: () => this.setupEventHandlers(),
      ensureCleanupInterval: () => this.heat.ensureCleanupInterval(),
      stopCleanupInterval: () => this.heat.stopCleanupInterval(),
      clearHeatData: () => this.heat.clearHeatData(),
    });
    // P1 Memory: Start periodic cleanup to prevent unbounded Map growth
    this.startCleanupInterval();
  }

  // --- 元件狀態委派（原 private 欄位，讀寫行為不變） ---
  private get chatClient(): ChatClientInterface | null {
    return this.state.chatClient;
  }
  private set chatClient(value: ChatClientInterface | null) {
    this.state.chatClient = value;
  }
  private get channels(): Set<string> {
    return this.state.channels;
  }
  private set channels(value: Set<string>) {
    this.state.channels = value;
  }
  private get isConnected(): boolean {
    return this.state.isConnected;
  }
  private set isConnected(value: boolean) {
    this.state.isConnected = value;
  }
  private get ownChannelName(): string | null {
    return this.state.ownChannelName;
  }
  private set ownChannelName(value: string | null) {
    this.state.ownChannelName = value;
  }
  private get notInitializedWarned(): boolean {
    return this.state.notInitializedWarned;
  }
  private set notInitializedWarned(value: boolean) {
    this.state.notInitializedWarned = value;
  }
  private get reconnectInFlight(): boolean {
    return this.state.reconnectInFlight;
  }
  private set reconnectInFlight(value: boolean) {
    this.state.reconnectInFlight = value;
  }
  private get connectionGeneration(): number {
    return this.state.connectionGeneration;
  }
  private set connectionGeneration(value: number) {
    this.state.connectionGeneration = value;
  }
  private get pendingJoins(): Map<string, PendingJoin> {
    return this.state.pendingJoins;
  }
  private set pendingJoins(value: Map<string, PendingJoin>) {
    this.state.pendingJoins = value;
  }
  private get currentTokenId(): string | null {
    return this.state.currentTokenId;
  }
  private set currentTokenId(value: string | null) {
    this.state.currentTokenId = value;
  }
  private get messageTimestamps(): Map<string, number[]> {
    return this.heat.messageTimestamps;
  }
  private set messageTimestamps(value: Map<string, number[]>) {
    this.heat.messageTimestamps = value;
  }
  private get heatWindowStartIndex(): Map<string, number> {
    return this.heat.heatWindowStartIndex;
  }
  private set heatWindowStartIndex(value: Map<string, number>) {
    this.heat.heatWindowStartIndex = value;
  }
  private get lastHeatAlert(): Map<string, number> {
    return this.heat.lastHeatAlert;
  }
  private set lastHeatAlert(value: Map<string, number>) {
    this.heat.lastHeatAlert = value;
  }
  private get cleanupInterval(): NodeJS.Timeout | null {
    return this.heat.cleanupInterval;
  }
  private set cleanupInterval(value: NodeJS.Timeout | null) {
    this.heat.cleanupInterval = value;
  }
  private get channelIdCache(): Map<string, string> {
    return this.heat.channelIdCache;
  }
  private set channelIdCache(value: Map<string, string>) {
    this.heat.channelIdCache = value;
  }
  private get channelIdNegativeCache(): Map<string, number> {
    return this.heat.channelIdNegativeCache;
  }
  private set channelIdNegativeCache(value: Map<string, number>) {
    this.heat.channelIdNegativeCache = value;
  }
  private get channelIdInFlight(): Map<string, Promise<string | null>> {
    return this.heat.channelIdInFlight;
  }
  private set channelIdInFlight(value: Map<string, Promise<string | null>>) {
    this.heat.channelIdInFlight = value;
  }
  private get initAttempted(): boolean {
    return this.connection.initAttempted;
  }
  private set initAttempted(value: boolean) {
    this.connection.initAttempted = value;
  }
  private get retryTimer(): NodeJS.Timeout | null {
    return this.connection.retryTimer;
  }
  private set retryTimer(value: NodeJS.Timeout | null) {
    this.connection.retryTimer = value;
  }
  private get initializing(): boolean {
    return this.connection.initializing;
  }
  private set initializing(value: boolean) {
    this.connection.initializing = value;
  }
  private get initializingSince(): number {
    return this.connection.initializingSince;
  }
  private set initializingSince(value: number) {
    this.connection.initializingSince = value;
  }
  private get handlingAuthFailure(): boolean {
    return this.connection.handlingAuthFailure;
  }
  private set handlingAuthFailure(value: boolean) {
    this.connection.handlingAuthFailure = value;
  }
  private get lastAmbiguousInit(): { tokenId: string; at: number } | null {
    return this.connection.lastAmbiguousInit;
  }
  private set lastAmbiguousInit(value: { tokenId: string; at: number } | null) {
    this.connection.lastAmbiguousInit = value;
  }

  // --- 元件方法委派（同步分派，spy 行為不變） ---
  private startCleanupInterval(): void {
    this.heat.startCleanupInterval();
  }

  private cleanupStaleHeatData(): void {
    this.heat.cleanupStaleHeatData();
  }

  private getChannelId(channelName: string): Promise<string | null> {
    return this.heat.getChannelId(channelName);
  }

  private checkChatHeat(channelName: string, text: string): Promise<void> {
    return this.heat.checkChatHeat(channelName, text);
  }

  private initializeInternal(
    tokenRecord: NonNullable<Awaited<ReturnType<typeof pickActiveStreamerToken>>>
  ): Promise<void> {
    return this.connection.initializeInternal(tokenRecord);
  }

  private scheduleRetry(delayMs?: number): void {
    this.connection.scheduleRetry(delayMs);
  }

  private markTokenInvalid(
    tokenId: string,
    knownRefreshTokens: ReadonlySet<string | null>
  ): Promise<TokenWriteOutcome | "error"> {
    return this.connection.markTokenInvalid(tokenId, knownRefreshTokens);
  }

  private setupEventHandlers(): void {
    this.events.setupEventHandlers();
  }

  private handleMessage(channel: string, user: string, text: string, msg: TwitchChatMessage): void {
    this.events.handleMessage(channel, user, text, msg);
  }

  private handleSubscription(
    channel: string,
    user: string,
    subInfo: TwitchSubInfo,
    msg: TwitchChatMessage | null
  ): void {
    this.events.handleSubscription(channel, user, subInfo, msg);
  }

  private handleGiftSub(
    channel: string,
    user: string,
    subInfo: TwitchGiftSubInfo,
    msg: TwitchChatMessage | null
  ): void {
    this.events.handleGiftSub(channel, user, subInfo, msg);
  }

  private handleRaid(
    channel: string,
    user: string,
    raidInfo: TwitchRaidInfo,
    msg: TwitchChatMessage | null
  ): Promise<void> {
    return this.events.handleRaid(channel, user, raidInfo, msg);
  }

  private extractBadges(msg: TwitchChatMessage): Record<string, string> | null {
    return this.events.extractBadges(msg);
  }

  private extractEmotes(msg: TwitchChatMessage): string[] | null {
    return this.events.extractEmotes(msg);
  }

  private rejoinTrackedChannels(): Promise<void> {
    return this.channelManager.rejoinTrackedChannels();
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
      connected: this.isConnected,
      channels: Array.from(this.channels),
      channelCount: this.channels.size,
    };
  }

  /**
   * 聊天監聽是否處於不可用狀態（已初始化過、目前不在初始化中、
   * 卻沒有連線）。涵蓋未設 TWITCH_CHAT_BOT_STREAMER_ID、找不到 token、缺 client
   * 憑證、連線失敗與執行中斷線。尚未初始化（啟動中）不算，避免剛啟動就誤報。
   * ZE：initializing 超過 5 分鐘（與 server twitch 看門狗同門檻）
   * 且未連線也算不可用——登入先觸發 initialize 卡住時 server
   * 看門狗會被「已在初始化」直接返回解除，這裡是唯一可見性。
   * 已連線時重建卡住不算（舊 client 仍在監聽）。
   */
  public isUnavailable(): boolean {
    if (!this.initAttempted || this.isConnected) return false;
    return !this.initializing || Date.now() - this.initializingSince > 5 * 60_000;
  }

  public disconnect(): Promise<void> {
    return this.connection.disconnect();
  }
}

// 單例模式
export const twurpleChatService = new TwurpleChatService();
