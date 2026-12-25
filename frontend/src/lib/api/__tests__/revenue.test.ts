import {
  exportRevenue,
  getRevenueBits,
  getRevenueOverview,
  getRevenueSubscriptions,
  getTopSupporters,
  revenueKeys,
  syncRevenue,
} from "../revenue";

const mockHttpClient = jest.fn();
const mockFetchWithRefresh = jest.fn();

jest.mock("../httpClient", () => ({
  // VV（ERR-4）：exportRevenue 改用 HttpClientError/resolveErrorMessage，保留實際實作
  ...jest.requireActual("../httpClient"),
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
  fetchWithRefresh: (...args: unknown[]) => mockFetchWithRefresh(...args),
}));

jest.mock("../getApiUrl", () => ({
  getApiUrl: (path: string) => path,
}));

// 第 6 輪審查 VQ（ARC-6）：收益 api 集中層。查詢逾時 30 秒（後端
// 25 秒回 504，httpClient 預設 15 秒會先斷）、同步 70 秒（後端上限
// 60 秒），signal 透傳給 httpClient 合併。
describe("revenue api", () => {
  beforeEach(() => {
    mockHttpClient.mockReset();
    mockFetchWithRefresh.mockReset();
    mockHttpClient.mockResolvedValue({});
  });

  it("queries overview/subscriptions/bits/top-supporters with signal and 30s timeout", async () => {
    const signal = new AbortController().signal;
    await getRevenueOverview(signal);
    await getRevenueSubscriptions(7, signal);
    await getRevenueBits(90, signal);
    await getTopSupporters(5, signal);

    expect(mockHttpClient).toHaveBeenCalledWith("/api/streamer/revenue/overview", {
      signal,
      timeout: 30_000,
      validate: expect.any(Function),
    });
    expect(mockHttpClient).toHaveBeenCalledWith("/api/streamer/revenue/subscriptions?days=7", {
      signal,
      timeout: 30_000,
      validate: expect.any(Function),
    });
    expect(mockHttpClient).toHaveBeenCalledWith("/api/streamer/revenue/bits?days=90", {
      signal,
      timeout: 30_000,
      validate: expect.any(Function),
    });
    expect(mockHttpClient).toHaveBeenCalledWith("/api/streamer/revenue/top-supporters?limit=5", {
      signal,
      timeout: 30_000,
      validate: expect.any(Function),
    });
  });

  it("syncs with POST and 70s timeout", async () => {
    await syncRevenue();
    expect(mockHttpClient).toHaveBeenCalledWith("/api/streamer/revenue/sync", {
      method: "POST",
      timeout: 70_000,
    });
  });

  it("exports a blob via fetchWithRefresh and throws on failure", async () => {
    const blob = new Blob(["csv"]);
    mockFetchWithRefresh.mockResolvedValueOnce({ ok: true, blob: async () => blob });
    await expect(exportRevenue("csv", 30)).resolves.toBe(blob);
    expect(mockFetchWithRefresh).toHaveBeenCalledWith(
      "/api/streamer/revenue/export?format=csv&days=30",
      { credentials: "include" }
    );

    // VV（ERR-4）：失敗改丟帶 status/code 的 HttpClientError 供在地化
    mockFetchWithRefresh.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: "Forbidden", code: "TWITCH_REAUTH_REQUIRED" }),
      blob: async () => blob,
    });
    await expect(exportRevenue("pdf", 7)).rejects.toMatchObject({
      name: "HttpClientError",
      status: 403,
      code: "TWITCH_REAUTH_REQUIRED",
    });
  });

  it("exposes stable query keys under the revenue prefix", () => {
    expect(revenueKeys.all).toEqual(["streamer", "revenue"]);
    expect(revenueKeys.overview.slice(0, 2)).toEqual(["streamer", "revenue"]);
    expect(revenueKeys.subscriptions(30)).toEqual(["streamer", "revenue", "subscriptions", 30]);
    expect(revenueKeys.bits(30)).toEqual(["streamer", "revenue", "bits", 30]);
    expect(revenueKeys.topSupporters(5)).toEqual(["streamer", "revenue", "top-supporters", 5]);
  });
});
