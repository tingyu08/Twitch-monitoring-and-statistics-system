import enMessages from "../../messages/en.json";
import zhMessages from "../../messages/zh-TW.json";

function collectKeys(value: unknown, prefix = ""): string[] {
  if (!value || typeof value !== "object") return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    collectKeys(child, prefix ? `${prefix}.${key}` : key)
  );
}

describe("i18n messages", () => {
  // en 缺 viewer.loadFailed/retry 時英文介面會顯示翻譯鍵名，兩份鍵集合須一致
  it("keeps zh-TW and en message keys in sync (VA)", () => {
    expect(collectKeys(enMessages).sort()).toEqual(collectKeys(zhMessages).sort());
  });

  // accountStateChanged 兩語系都須有非空文案（鍵集合一致擋不住兩邊同時漏加）
  it("defines accountStateChanged auth error copy in both locales (ZH)", () => {
    expect(zhMessages.home.authErrors.accountStateChanged).toBeTruthy();
    expect(enMessages.home.authErrors.accountStateChanged).toBeTruthy();
  });

  // 已登入授權未完成提示文案兩語系都須非空，鍵集合一致擋不住兩邊同時漏加
  it("defines logged-in authorization error copy in both locales", () => {
    for (const messages of [zhMessages, enMessages]) {
      expect(messages.home.authorizationIncomplete).toBeTruthy();
      expect(messages.home.authErrorsLoggedIn.generic).toBeTruthy();
      expect(messages.home.authErrorsLoggedIn.cancelled).toBeTruthy();
      expect(messages.home.authErrorsLoggedIn.serverConfig).toBeTruthy();
      expect(messages.home.authErrorsLoggedIn.unknownState).toBeTruthy();
    }
  });

  // viewer 背景失敗/首載等待/有資料離線文案兩語系
  // 非空且 refreshFailed 帶 {reason}
  it("defines viewer refreshFailed/loadWaiting/refreshWaiting copy in both locales (ADC/ADK)", () => {
    for (const messages of [zhMessages, enMessages]) {
      expect(messages.viewer.refreshFailed).toContain("{reason}");
      expect(messages.viewer.loadWaiting).toBeTruthy();
      expect(messages.viewer.refreshWaiting).toBeTruthy();
    }
  });

  // 頁面測試把翻譯 mock 掉，兩邊同時漏加或漏帶 {minutes} 只有這裡抓得到
  it("explains sync rate limiting and missing consent in both locales", () => {
    for (const messages of [zhMessages, enMessages]) {
      expect(messages.streamer.revenue.syncRateLimited).toContain("{minutes}");
      expect(messages.viewer.consentRequired).toBeTruthy();
      expect(messages.viewer.reviewConsent).toBeTruthy();
    }
  });

  it("explains lost authorization, save rate limiting and follow syncing in both locales", () => {
    for (const messages of [zhMessages, enMessages]) {
      expect(messages.streamer.reauthorizeTitle).toBeTruthy();
      expect(messages.streamer.reauthorizeDescription).toBeTruthy();
      expect(messages.streamer.reauthorizeButton).toBeTruthy();
      expect(messages.streamer.settingsEditor.saveRateLimited).toContain("{minutes}");
      expect(messages.viewer.followSyncing).toBeTruthy();
    }
  });

  it("explains UTC dates and missing viewer samples in both locales", () => {
    for (const messages of [zhMessages, enMessages]) {
      expect(messages.timeRange.utcNote).toContain("UTC");
      expect(messages.charts.utcDate).toContain("{date}");
      expect(messages.charts.utcDate).toContain("UTC");
      expect(messages.charts.unsampledStreams).toContain("{count}");
      expect(messages.charts.notSampled).toBeTruthy();
    }
  });

  it("explains lost viewer authorization, rejected settings and consent rate limiting", () => {
    for (const messages of [zhMessages, enMessages]) {
      expect(messages.viewer.followReauthRequired).toBeTruthy();
      expect(messages.viewer.followReauthDescription).toBeTruthy();
      expect(messages.streamer.settingsEditor.saveRejected).toContain("Twitch");
      expect(messages.common.consentBanner.acceptRateLimited).toContain("{minutes}");
    }
  });

  // 觀眾頁也有重新授權入口，授權未完成的提示不可只叫人回實況主頁
  it("does not point incomplete authorization only to the streamer dashboard", () => {
    for (const key of ["generic", "unknownState"] as const) {
      expect(zhMessages.home.authErrorsLoggedIn[key]).not.toContain("實況主");
      expect(enMessages.home.authErrorsLoggedIn[key]).not.toContain("streamer");
    }
  });

  // DisplayPreferences 非 compact 版面刪除，customize/count 兩鍵
  // 隨刪；保留的 layout 鍵兩邊同時誤刪時鍵集合與 tsc 都抓不到，逐鍵鎖
  it("defines streamer layout copy in both locales (ADF)", () => {
    for (const messages of [zhMessages, enMessages]) {
      const layout = messages.streamer.layout;
      expect(layout.displaySettings).toBeTruthy();
      expect(layout.showHide).toBeTruthy();
      expect(layout.showAll).toBeTruthy();
      expect(layout.hideAll).toBeTruthy();
      expect(layout.summaryCards).toBeTruthy();
      expect(layout.summaryCardsDesc).toBeTruthy();
      expect(layout.timeSeries).toBeTruthy();
      expect(layout.timeSeriesDesc).toBeTruthy();
      expect(layout.heatmap).toBeTruthy();
      expect(layout.heatmapDesc).toBeTruthy();
      expect(layout.subs).toBeTruthy();
      expect(layout.subsDesc).toBeTruthy();
      expect(layout.gameStats).toBeTruthy();
      expect(layout.gameStatsDesc).toBeTruthy();
    }
  });

  // 資料摘要：訊息三格標近 90 天、追蹤格不標，zh 不寫「總」
  it("labels data summary message cells as last 90 days in both locales (AJO)", () => {
    for (const messages of [zhMessages, enMessages]) {
      const ds = messages.settings.dataSummary;
      expect(ds.totalMessages).toContain("90");
      expect(ds.oldestRecord).toContain("90");
      expect(ds.newestRecord).toContain("90");
      expect(ds.followedChannels).not.toContain("90");
    }
    expect(zhMessages.settings.dataSummary.totalMessages).not.toContain("總");
  });

  // 忠誠徽章以累積活躍天數解鎖（trackingDays），文案不可寫追蹤期間
  it("labels loyalty badges by active days, not follow duration (AJP)", () => {
    expect(zhMessages.footprint.badgeItems["long-term"].desc).toBe("累積活躍 30 天");
    expect(zhMessages.footprint.badgeItems["die-hard"].desc).toBe("累積活躍 365 天");
    expect(zhMessages.footprint.badgeItems["new-follower"].name).toBe("初次活躍");
    expect(enMessages.footprint.badgeItems["long-term"].desc).toBe("Active on 30 days total");
    expect(zhMessages.footprint.trackingDays).toBe("累積活躍天數");
    expect(zhMessages.streamer.revenue.topSupporters).toContain("{days}");
    expect(enMessages.streamer.revenue.topSupporters).toContain("{days}");
  });

  // 名次由元件帶入，漏掉 {count} 時畫面不會報錯，只會少了「前幾名」
  it("states the category limit in the game stats note in both locales", () => {
    for (const messages of [zhMessages, enMessages]) {
      expect(messages.streamer.charts.gameStatsTop).toContain("{count}");
    }
  });

  // 標籤須對應實際計算口徑：Bits 全額只有訂閱打五折、cheers 是次數
  // 不是 Bits 數、chatRatio 是聊天占全部訊息、sessionCount/avgSessionMinutes
  // 以有觀看的日為單位、清單含看過或留言過但未追蹤的頻道、
  // timeSeries 開關只管趨勢圖
  it("labels metrics by what they actually count in both locales (AJU)", () => {
    expect(zhMessages.streamer.revenue.revenueDisclaimer).toContain("訂閱以標準 50% 分潤計算");
    expect(zhMessages.streamer.revenue.revenueDisclaimer).toContain("Bits 以每個 0.01 美元全額");
    expect(enMessages.streamer.revenue.revenueDisclaimer).toContain(
      "subscriptions at the standard 50% split, Bits at the full $0.01"
    );
    expect(zhMessages.stats.interactionTypes.cheer).toBe("小奇點贊助次數");
    expect(enMessages.stats.interactionTypes.cheer).toBe("Cheer Events");
    expect(zhMessages.footprint.chatRatio).toBe("其中聊天訊息占 {percent}%");
    expect(enMessages.footprint.chatRatio).toBe("{percent}% are chat messages");
    expect(zhMessages.stats.watchCount).toBe("觀看天數");
    expect(enMessages.stats.watchCount).toBe("Days Watched");
    expect(zhMessages.footprint.avgSession).toBe("觀看日平均時長");
    expect(enMessages.footprint.avgSession).toBe("Avg per Day Watched");
    expect(zhMessages.viewer.followedChannels).toBe("追蹤、看過或留言過的頻道");
    expect(enMessages.viewer.followedChannels).toBe("Followed, Watched, or Chatted Channels");
    expect(zhMessages.streamer.layout.timeSeriesDesc).not.toContain("熱力圖");
    expect(enMessages.streamer.layout.timeSeriesDesc.toLowerCase()).not.toContain("heatmap");
  });

  // 排名卡測試把翻譯 mock 掉，兩邊同時漏加時只有這裡抓得到
  it("defines the first-place ranking copy in both locales", () => {
    expect(zhMessages.footprint.topRank).toBe("第 1 名");
    expect(enMessages.footprint.topRank).toBe("1st place");
  });

  // 足跡總觀看卡只有一列高，標題與說明合計最多四行，再長就掉出
  // 卡片、被下一列蓋住；縮短時仍須說明是由聊天推估
  it("keeps the watch time card copy short enough for a one-row card in both locales", () => {
    expect(zhMessages.footprint.totalWatchHours).toBe("總觀看時數");
    expect(enMessages.footprint.totalWatchHours).toBe("Total Watched");
    expect(zhMessages.footprint.watchTimeEstimateNote).toBe("可能含依聊天訊息推估的時數");
    expect(enMessages.footprint.watchTimeEstimateNote).toBe("May include chat estimates");
  });

  // 平板上卡片內寬約 130px，標籤加三位數天數須放得進一行，加長就會
  // 多折一到兩行
  it("keeps the longest streak label short enough for a tablet card in both locales", () => {
    expect(zhMessages.footprint.longestStreak).toBe("最長連續");
    expect(enMessages.footprint.longestStreak).toBe("Longest");
  });

  // ChannelVideosSection 分頁/無縮圖文案改走 i18n，兩邊同時漏加鍵集合測試抓不到
  it("defines videos tab and noThumbnail copy in both locales (ABH)", () => {
    for (const messages of [zhMessages, enMessages]) {
      expect(messages.streamer.pages.videos.vods).toBeTruthy();
      expect(messages.streamer.pages.videos.clips).toBeTruthy();
      expect(messages.streamer.pages.videos.noThumbnail).toBeTruthy();
    }
  });
});

describe("i18n config", () => {
  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  it("exports supported locales and resolves valid request locales", async () => {
    let configFactory: ((args: { requestLocale: Promise<string> }) => Promise<unknown>) | undefined;

    jest.doMock("next-intl/server", () => ({
      getRequestConfig: jest.fn((factory) => {
        configFactory = factory;
        return factory;
      }),
    }));

    const i18nModule = await import("../i18n");
    const result = await configFactory?.({ requestLocale: Promise.resolve("en") });

    expect(i18nModule.locales).toEqual(["zh-TW", "en"]);
    expect(i18nModule.defaultLocale).toBe("zh-TW");
    expect(result).toEqual(
      expect.objectContaining({
        locale: "en",
        messages: expect.any(Object),
      })
    );
  });

  it("falls back to the default locale for invalid or missing locales", async () => {
    let configFactory:
      ((args: { requestLocale: Promise<string | undefined> }) => Promise<unknown>) | undefined;

    jest.doMock("next-intl/server", () => ({
      getRequestConfig: jest.fn((factory) => {
        configFactory = factory;
        return factory;
      }),
    }));

    await import("../i18n");

    const invalidResult = await configFactory?.({ requestLocale: Promise.resolve("jp") });
    const missingResult = await configFactory?.({ requestLocale: Promise.resolve(undefined) });

    expect(invalidResult).toEqual(
      expect.objectContaining({
        locale: "zh-TW",
        messages: expect.any(Object),
      })
    );
    expect(missingResult).toEqual(
      expect.objectContaining({
        locale: "zh-TW",
        messages: expect.any(Object),
      })
    );
  });

  // 匯出說明不得宣稱「完整/complete」副本，
  // 實作有明記排除項（憑證、他人個資等），文案須與實作相符。
  it("does not claim a complete data archive in export copy (AEF)", () => {
    expect(zhMessages.settings.dataManagement.exportDesc).not.toContain("完整");
    expect(enMessages.settings.dataManagement.exportDesc.toLowerCase()).not.toContain("complete");
    expect(zhMessages.settings.dataManagement.exportDesc).toContain("不包含在內");
    expect(enMessages.settings.dataManagement.exportDesc).toContain("not included");
  });
});
