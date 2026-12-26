import { test, expect } from "@playwright/test";

import type { components } from "../src/lib/api/openapi-types";

// AEZ：API mock 綁 OpenAPI 合約型別（比照 viewer-auth），後端改合約
// 重新產生 openapi-types 後編譯期就爆，不靠 e2e 假綠。
type Schemas = components["schemas"];

// 第 6 輪審查 ABK：比照 cross-browser.spec.ts，dev 冷編譯（圖表 dynamic
// chunk）可超過預設 60 秒；拉長的是等待上限，不是放寬斷言。
test.setTimeout(120000);

test.describe("Dashboard Charts and Data Visualization", () => {
  test.beforeEach(async ({ page, context }) => {
    // Mock authentication
    await context.addCookies([
      {
        name: "twitch-session",
        value: "mock-session-token",
        domain: "localhost",
        path: "/",
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ]);

    // Mock auth endpoint
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          streamerId: "test-streamer-123",
          twitchUserId: "test-twitch-id",
          displayName: "Test Streamer",
          avatarUrl: "https://static-cdn.jtvnw.net/user-default-pictures-uv/placeholder.png",
          channelUrl: "https://twitch.tv/teststreamer",
          role: "streamer",
          consentedAt: null,
          consentVersion: null,
        } satisfies Schemas["AuthMeResponse"]),
      });
    });

    // Mock streamer summary data (正確的 API 結構)
    await page.route("**/api/streamer/me/summary**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          range: "30d",
          totalStreamHours: 120.5,
          totalStreamSessions: 45,
          avgStreamDurationMinutes: 161,
          isEstimated: false,
        } satisfies Schemas["StreamerSummary"]),
      });
    });

    // Mock time series data (修正 API 路徑和響應格式)
    await page.route("**/api/streamer/me/time-series**", async (route) => {
      const mockData = Array.from({ length: 7 }, (_, i) => ({
        date: new Date(Date.now() - (6 - i) * 24 * 60 * 60 * 1000).toISOString().split("T")[0],
        totalHours: Math.random() * 8 + 2,
        sessionCount: Math.floor(Math.random() * 3) + 1,
      }));

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          range: "30d",
          granularity: "day",
          data: mockData,
        } satisfies Schemas["TimeSeriesResponse"]),
      });
    });

    // Mock heatmap data (修正 API 路徑和響應格式)
    await page.route("**/api/streamer/me/heatmap**", async (route) => {
      // 產生 7×24 = 168 個扁平化的 cells
      const mockData: Array<{ dayOfWeek: number; hour: number; value: number }> = [];
      for (let day = 0; day < 7; day++) {
        for (let hour = 0; hour < 24; hour++) {
          mockData.push({
            dayOfWeek: day,
            hour,
            value: Math.random() > 0.7 ? Math.random() * 3 : 0,
          });
        }
      }

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          range: "30d",
          data: mockData,
        } satisfies Schemas["HeatmapResponse"]),
      });
    });

    // Mock subscription trend data (Story 1.4, 修正 API 路徑)
    await page.route("**/api/streamer/me/subscription-trend**", async (route) => {
      const mockData = {
        range: "30d",
        data: Array.from({ length: 7 }, (_, i) => ({
          date: new Date(Date.now() - (6 - i) * 24 * 60 * 60 * 1000).toISOString().split("T")[0],
          subsTotal: 100 + Math.floor(Math.random() * 20),
          subsDelta: Math.floor(Math.random() * 10) - 5,
        })),
        hasExactData: false,
        isEstimated: true,
        estimateSource: "daily_snapshot",
        minDataDays: 7,
        currentDataDays: 7,
        availableDays: 7,
      } satisfies Schemas["SubscriptionTrendResponse"];

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(mockData),
      });
    });

    // Mock dashboard bootstrap endpoint used by page-level prefetch
    await page.route("**/api/streamer/dashboard**", async (route) => {
      const timeSeriesData = Array.from({ length: 7 }, (_, i) => ({
        date: new Date(Date.now() - (6 - i) * 24 * 60 * 60 * 1000).toISOString().split("T")[0],
        totalHours: Math.random() * 8 + 2,
        sessionCount: Math.floor(Math.random() * 3) + 1,
      }));

      const heatmapData: Array<{ dayOfWeek: number; hour: number; value: number }> = [];
      for (let day = 0; day < 7; day++) {
        for (let hour = 0; hour < 24; hour++) {
          heatmapData.push({ dayOfWeek: day, hour, value: Math.random() > 0.7 ? 1.5 : 0 });
        }
      }

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          summary: {
            range: "30d",
            totalStreamHours: 120.5,
            totalStreamSessions: 45,
            avgStreamDurationMinutes: 161,
            isEstimated: false,
          } satisfies Schemas["StreamerSummary"],
          timeSeries: {
            range: "30d",
            granularity: "day",
            data: timeSeriesData,
          } satisfies Schemas["TimeSeriesResponse"],
          heatmap: {
            range: "30d",
            data: heatmapData,
          } satisfies Schemas["HeatmapResponse"],
          subscriptionTrend: {
            range: "30d",
            data: Array.from({ length: 7 }, (_, i) => ({
              date: new Date(Date.now() - (6 - i) * 24 * 60 * 60 * 1000)
                .toISOString()
                .split("T")[0],
              subsTotal: 100 + Math.floor(Math.random() * 20),
              subsDelta: Math.floor(Math.random() * 10) - 5,
            })),
            hasExactData: false,
            isEstimated: true,
            estimateSource: "daily_snapshot",
            minDataDays: 7,
            currentDataDays: 7,
            availableDays: 7,
          } satisfies Schemas["SubscriptionTrendResponse"],
        }),
      });
    });
  });

  test("should display summary statistics cards", async ({ page }) => {
    // ABK：不先等 auth/me 與 bootstrap 的 waitForResponse——兩者在 goto
    // 前就開始計 30 秒，本檔第一案冷編譯實測逾時；下方數值斷言已涵蓋
    // 登入、bootstrap 預填（UH）與渲染完成，等待上限拉到 30 秒。
    await page.goto("/dashboard/streamer");

    const summarySection = page.getByTestId("summary-section");
    await expect(summarySection).toBeVisible({ timeout: 30000 });

    // Check for actual data values in summary cards (120.5 小時, 45 場)
    // 使用更具體的 selector 避免與 heatmap 的標籤衝突
    await expect(summarySection.getByText("120.5")).toBeVisible({ timeout: 10000 });
    await expect(summarySection.getByText("45")).toBeVisible({ timeout: 10000 });
  });

  test("should render time series chart with animation", async ({ page }) => {
    // ABK：不先等 auth/me——waitForResponse 在 goto 前就開始計 30 秒，
    // 冷編譯會吃掉額度；auth 沒過圖表不會出現，下方斷言已涵蓋。
    await page.goto("/dashboard/streamer");

    // ABK：svg.recharts-surface.first() 在 Recharts 3 選到的是圖例圖示
    // （portal 渲染、DOM 順序在主 svg 之前），不是主圖表。改斷言兩條
    // 資料線真的渲染；dynamic chunk 冷編譯慢，等待上限 30 秒。
    const chartContainer = page.getByTestId("timeseries-chart");
    await expect(chartContainer.locator(".recharts-line")).toHaveCount(2, { timeout: 30000 });
  });

  test("should render heatmap chart", async ({ page }) => {
    // ABK：同 summary 案，不先等 auth/me（冷編譯吃掉 waitForResponse 額度）。
    await page.goto("/dashboard/streamer");

    // Look for heatmap container using data-testid（dynamic chunk 冷編譯慢）
    const heatmapContainer = page.getByTestId("heatmap-chart");
    await expect(heatmapContainer).toBeVisible({ timeout: 30000 });
    // ABQ：dynamic fallback 有固定高（320）後外層容器在 chunk 到達前
    // 就可見，只斷言容器會假綠；補斷言真圖表（figure role=img）渲染。
    await expect(heatmapContainer.getByRole("img")).toBeVisible({ timeout: 30000 });

    // HeatmapChart 使用 div 網格,不是 SVG - 檢查標題文字
    await expect(page.getByTestId("heatmap-title")).toBeVisible();
  });

  test("should show tooltip on chart hover", async ({ page }) => {
    // ABK：同 render 案，不先等 auth/me（冷編譯吃掉 waitForResponse 額度）。
    await page.goto("/dashboard/streamer");

    const chartContainer = page.getByTestId("timeseries-chart");
    // ABK：等兩條資料線渲染（dynamic chunk 冷編譯慢，上限 30 秒）。
    // 舊版 svg.recharts-surface.first() 選到圖例圖示（Recharts 3 portal、
    // DOM 順序在主 svg 之前），hover position {100,100} 從 14px 圖示
    // 往下 100px 落到 heatmap 卡片，actionability 永遠被攔截。
    await expect(chartContainer.locator(".recharts-line")).toHaveCount(2, { timeout: 30000 });

    // hover 主圖表 wrapper 中心（繪圖區），觸發 Recharts tooltip。
    await chartContainer.locator(".recharts-wrapper").hover();

    // ABK：限定在 timeseries 容器內，且要真的可見並帶資料文字；
    // 舊版全頁 first() + toBeAttached 在未 hover 時也可能綠。
    const tooltip = chartContainer.locator(".recharts-tooltip-wrapper");
    await expect(tooltip).toBeVisible({ timeout: 10000 });
    await expect(tooltip).toContainText("開台時數");
  });

  test("should handle API errors gracefully", async ({ page }) => {
    // 第 6 輪審查 UJ/ABK：bootstrap 成功時 summary 由 BFF 預填、不自抓；
    // 但 bootstrap 失敗會降級（invalidateQueries）改由各 query 自行重抓，
    // 只覆寫 bootstrap 時 summary 自抓仍被 beforeEach mock 成 200，
    // 畫面正常渲染、永遠等不到 alert（ABK 實跑快照顯示 120.5）。
    // 兩個覆寫都要：bootstrap 500 觸發降級，summary 500 讓自抓也失敗。
    // 不覆寫全部 streamer 端點——要證明單區失敗、其他區照常（見下方
    // timeseries-chart 斷言）。
    await page.route("**/api/streamer/dashboard**", async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Internal server error",
          code: "INTERNAL_ERROR",
        } satisfies Schemas["Error"]),
      });
    });
    await page.route("**/api/streamer/me/summary**", async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Internal server error",
          code: "INTERNAL_ERROR",
        } satisfies Schemas["Error"]),
      });
    });
    // ACJ：summary 錯誤納入 alert 槽位後，GameStats 自抓失敗的
    // ChartError 逾時間窗接手會移除 summary 的 role 讓下方斷言
    // flaky；mock 成空資料讓本案只驗 summary 單區失敗。
    await page.route("**/api/streamer/me/game-stats**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([] satisfies Schemas["GameStats"][]),
      });
    });

    // ABK：不先等 auth/me（冷編譯吃掉 waitForResponse 額度），
    // 下方 alert 斷言已涵蓋登入與載入完成。
    await page.goto("/dashboard/streamer");

    // VK（TEST-3）：不只驗外層容器，要驗錯誤內容真的渲染（alert + 重試鈕）
    const summarySection = page.getByTestId("summary-section");
    await expect(summarySection).toBeVisible({ timeout: 10000 });
    await expect(summarySection.getByRole("alert")).toBeVisible({ timeout: 10000 });
    await expect(summarySection.getByRole("button", { name: /重試|Retry/ })).toBeVisible();
    // ABK：其他區照常——timeseries 降級自抓成功，容器 div 只在有資料
    // 且無錯誤時渲染（不需等 recharts chunk 載入，故用 toBeAttached）。
    await expect(page.getByTestId("timeseries-chart")).toBeAttached({ timeout: 10000 });
  });

  test("should show loading state while fetching data", async ({ page }) => {
    // 第 6 輪審查 UJ：舊版 route.continue() 打假後端、斷言失敗又被 .catch
    // 吞掉。改延遲後 fallback 到 beforeEach 的 mock，骨架（aria-busy）必須出現，
    // 資料到達後 summary 區塊顯示。
    await page.route("**/api/streamer/**", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.fallback();
    });

    await page.goto("/dashboard/streamer");

    // ABQ：限定 summary 區，避免其他區的載入狀態滿足斷言、掩蓋
    // summary skeleton 回歸
    await expect(page.getByTestId("summary-section").locator('[aria-busy="true"]')).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByTestId("summary-section")).toBeVisible({ timeout: 15000 });
  });
});
