import { reportClientError, resetClientErrorReportsForTests } from "../report-client-error";

// 第 6 輪審查 VV（ERR-1）：production 才回報、去重、單 session 上限、
// 只送 pathname、絕不丟錯。
describe("reportClientError (VV ERR-1)", () => {
  const env = process.env as Record<string, string | undefined>;
  const originalNodeEnv = env.NODE_ENV;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    resetClientErrorReportsForTests();
    fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as unknown as typeof fetch;
    window.history.pushState({}, "", "/dashboard/viewer?code=secret-code");
  });

  afterEach(() => {
    env.NODE_ENV = originalNodeEnv;
  });

  it("does not report outside production", () => {
    env.NODE_ENV = "development";
    reportClientError(new Error("boom"), "locale");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts a masked payload to /api/client-error in production", () => {
    env.NODE_ENV = "production";
    const error = Object.assign(new Error("render boom"), { digest: "digest-1" });
    reportClientError(error, "locale");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/client-error");
    expect(init.method).toBe("POST");
    expect(init.keepalive).toBe(true);
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      boundary: "locale",
      message: "render boom",
      digest: "digest-1",
      // 只送 pathname，query 的 code 不外送
      path: "/dashboard/viewer",
    });
  });

  it("dedupes by digest within a session", () => {
    env.NODE_ENV = "production";
    reportClientError(Object.assign(new Error("a"), { digest: "same" }), "locale");
    reportClientError(Object.assign(new Error("b"), { digest: "same" }), "global");
    reportClientError(Object.assign(new Error("c"), { digest: "other" }), "locale");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("caps reports at 5 per session", () => {
    env.NODE_ENV = "production";
    for (let i = 0; i < 8; i += 1) {
      reportClientError(Object.assign(new Error(`e${i}`), { digest: `d${i}` }), "locale");
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  // ABX：局部 boundary 傳 section，前綴併入 message 辨識失敗區段
  it("prefixes message with section when provided", () => {
    env.NODE_ENV = "production";
    reportClientError(new Error("Loading chunk 1 failed"), "locale", "heatmap");
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as Record<string, unknown>;
    expect(body.message).toBe("[section:heatmap] Loading chunk 1 failed");
    expect(body.boundary).toBe("locale");
  });

  // ABX：共用 chunk 失敗時多區段同時報，chunk 類跨區段只送第一筆，
  // 不吃光 session 上限；一般錯誤不受影響照送。
  it("dedupes chunk-load errors across sections", () => {
    env.NODE_ENV = "production";
    const chunkError = () =>
      Object.assign(new Error("Loading chunk 9 failed"), { name: "ChunkLoadError" });
    reportClientError(chunkError(), "locale", "heatmap");
    reportClientError(chunkError(), "locale", "timeseries");
    reportClientError(
      new Error("Failed to fetch dynamically imported module: x"),
      "global",
      "consent-banner"
    );
    reportClientError(new Error("real render bug"), "locale", "heatmap");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never throws when fetch rejects or returns undefined", async () => {
    env.NODE_ENV = "production";
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(() => reportClientError(new Error("x"), "locale")).not.toThrow();
    fetchMock.mockReturnValueOnce(undefined);
    expect(() => reportClientError(new Error("y"), "locale")).not.toThrow();
    await Promise.resolve();
  });
});
