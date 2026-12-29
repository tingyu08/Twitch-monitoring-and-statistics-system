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
  // exportRevenue 改用 HttpClientError/resolveErrorMessage，保留實際實作
  ...jest.requireActual("../httpClient"),
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
  fetchWithRefresh: (...args: unknown[]) => mockFetchWithRefresh(...args),
}));

jest.mock("../getApiUrl", () => ({
  getApiUrl: (path: string) => path,
}));

// 收益 api 集中層。查詢逾時 30 秒（後端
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
    await getTopSupporters(5, 7, signal);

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
    expect(mockHttpClient).toHaveBeenCalledWith(
      "/api/streamer/revenue/top-supporters?limit=5&days=7",
      {
        signal,
        timeout: 30_000,
        validate: expect.any(Function),
      }
    );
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
    // 自帶 60 秒逾時 signal（逾時轉 RequestTimeoutError 用）
    expect(mockFetchWithRefresh).toHaveBeenCalledWith(
      "/api/streamer/revenue/export?format=csv&days=30",
      { credentials: "include", signal: expect.any(AbortSignal) }
    );

    // 失敗改丟帶 status/code 的 HttpClientError 供在地化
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

  // 匯出逾時轉 RequestTimeoutError，toast 才對應
  // timeout 文案而非 generic；fetch 與 blob 兩階段都要轉。
  describe("exportRevenue timeout (ABR)", () => {
    const withControlledSignal = async (run: (controller: AbortController) => Promise<void>) => {
      const controller = new AbortController();
      const timeoutSpy = jest.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
        expect(ms).toBe(60_000);
        return controller.signal;
      });
      try {
        await run(controller);
      } finally {
        timeoutSpy.mockRestore();
      }
    };

    it("converts a fetch-stage timeout to RequestTimeoutError", async () => {
      await withControlledSignal(async (controller) => {
        mockFetchWithRefresh.mockImplementationOnce(async () => {
          controller.abort(new DOMException("timed out", "TimeoutError"));
          throw controller.signal.reason;
        });
        await expect(exportRevenue("csv", 30)).rejects.toMatchObject({
          name: "RequestTimeoutError",
          code: "REQUEST_TIMEOUT",
        });
      });
    });

    it("converts a blob-stage timeout to RequestTimeoutError", async () => {
      await withControlledSignal(async (controller) => {
        mockFetchWithRefresh.mockResolvedValueOnce({
          ok: true,
          blob: async () => {
            controller.abort(new DOMException("timed out", "TimeoutError"));
            throw controller.signal.reason;
          },
        });
        await expect(exportRevenue("pdf", 7)).rejects.toMatchObject({
          name: "RequestTimeoutError",
          code: "REQUEST_TIMEOUT",
        });
      });
    });

    it("does not mask an HTTP error response when the signal expires after it", async () => {
      await withControlledSignal(async (controller) => {
        mockFetchWithRefresh.mockResolvedValueOnce({
          ok: false,
          status: 504,
          json: async () => {
            controller.abort(new DOMException("timed out", "TimeoutError"));
            return { error: "Query timeout", code: "QUERY_TIMEOUT" };
          },
          blob: async () => new Blob(["x"]),
        });
        await expect(exportRevenue("csv", 30)).rejects.toMatchObject({
          name: "HttpClientError",
          status: 504,
          code: "QUERY_TIMEOUT",
        });
      });
    });

    it("rethrows non-timeout network errors unchanged", async () => {
      await withControlledSignal(async () => {
        mockFetchWithRefresh.mockRejectedValueOnce(new TypeError("fetch failed"));
        await expect(exportRevenue("csv", 30)).rejects.toBeInstanceOf(TypeError);
      });
    });
  });

  it("exposes stable query keys under the revenue prefix", () => {
    expect(revenueKeys.all).toEqual(["streamer", "revenue"]);
    expect(revenueKeys.overview.slice(0, 2)).toEqual(["streamer", "revenue"]);
    expect(revenueKeys.subscriptions(30)).toEqual(["streamer", "revenue", "subscriptions", 30]);
    expect(revenueKeys.bits(30)).toEqual(["streamer", "revenue", "bits", 30]);
    expect(revenueKeys.topSupporters(5, 7)).toEqual([
      "streamer",
      "revenue",
      "top-supporters",
      5,
      7,
    ]);
  });
});
