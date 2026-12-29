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
