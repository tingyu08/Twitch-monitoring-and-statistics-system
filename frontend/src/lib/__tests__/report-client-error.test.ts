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

  // ACK：訊息只差變動內容（獨立數字/UUID/時間戳）視為同一根因，
  // 輪詢每輪再 throw 只送第一筆、不吃光 session 上限；payload 原文。
  it("dedupes messages differing only by numbers, UUIDs or timestamps", () => {
    env.NODE_ENV = "production";
    reportClientError(new Error("viewer 12345 failed at 2026-12-26T01:02:03Z"), "locale", "a");
    reportClientError(new Error("viewer 67890 failed at 2026-12-26T01:03:03Z"), "locale", "a");
    reportClientError(new Error("job 550e8400-e29b-41d4-a716-446655440000 failed"), "locale", "b");
    reportClientError(new Error("job 6ba7b810-9dad-11d1-80b4-00c04fd430c8 failed"), "locale", "b");
    // 正規化併掉變動重複後，區段配額還留給真新錯誤
    reportClientError(new Error("totally different bug"), "locale", "a");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const messages = fetchMock.mock.calls.map(
      (call) => (JSON.parse(call[1].body as string) as Record<string, unknown>).message
    );
    expect(messages[0]).toBe("[section:a] viewer 12345 failed at 2026-12-26T01:02:03Z");
    expect(messages[2]).toBe("[section:a] totally different bug");
  });

  // ACK：屬性名內嵌數字不併（tier1Count vs tier2Count 是不同根因）
  it("does not merge property names with embedded digits", () => {
    env.NODE_ENV = "production";
    reportClientError(
      new TypeError("Cannot read properties of undefined (reading 'tier1Count')"),
      "locale",
      "a"
    );
    reportClientError(
      new TypeError("Cannot read properties of undefined (reading 'tier2Count')"),
      "locale",
      "a"
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ACK：Minified React error 跳過正規化，#31 與 #185 各送
  it("does not merge distinct minified React errors", () => {
    env.NODE_ENV = "production";
    reportClientError(
      new Error("Minified React error #31; visit https://react.dev/errors/31"),
      "locale",
      "a"
    );
    reportClientError(
      new Error("Minified React error #185; visit https://react.dev/errors/185"),
      "locale",
      "a"
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ACK：同區段配額 2 筆，未預見的變動型態也吃不光 session 上限，
  // 別的區段的新錯誤仍送得出。
  it("caps reports per section so other sections still report", () => {
    env.NODE_ENV = "production";
    for (let i = 0; i < 5; i += 1) {
      reportClientError(new Error(`varying ${"x".repeat(i + 1)} failure`), "locale", "heatmap");
    }
    reportClientError(new Error("new bug elsewhere"), "locale", "timeseries");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // ACK：同訊息不同區段各送一筆（知道哪幾區段壞）
  it("reports the same message once per section", () => {
    env.NODE_ENV = "production";
    const sliceError = () => new TypeError("value.slice is not a function");
    reportClientError(sliceError(), "locale", "revenue-bits");
    reportClientError(sliceError(), "locale", "revenue-subscriptions");
    reportClientError(sliceError(), "locale", "revenue-bits");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ACK：chunk 合併那筆不扣區段配額（但計入 session 上限）
  it("does not charge chunk-load reports to the section quota", () => {
    env.NODE_ENV = "production";
    reportClientError(
      Object.assign(new Error("Loading chunk 9 failed"), { name: "ChunkLoadError" }),
      "locale",
      "heatmap"
    );
    reportClientError(new Error("real bug one"), "locale", "heatmap");
    reportClientError(new Error("real bug two"), "locale", "heatmap");
    reportClientError(new Error("real bug three"), "locale", "heatmap");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // ACK：非 Error throw 送出正確訊息（舊版送 undefined 或沒送）
  it("reports non-Error throws with a usable message", () => {
    env.NODE_ENV = "production";
    reportClientError("string failure", "locale", "a");
    reportClientError(null, "locale", "b");
    reportClientError({ code: 42 }, "locale", "c");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const messages = fetchMock.mock.calls.map(
      (call) => (JSON.parse(call[1].body as string) as Record<string, unknown>).message
    );
    expect(messages).toEqual([
      "[section:a] string failure",
      "[section:b] null",
      "[section:c] [object Object]",
    ]);
  });

  // ACK：toString 會 throw 的物件不丟錯、不扣額度
  it("does not consume quota when String(error) throws", () => {
    env.NODE_ENV = "production";
    const evil = {
      toString() {
        throw new Error("nope");
      },
    };
    expect(() => reportClientError(evil, "locale", "a")).not.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    reportClientError(new Error("real bug one"), "locale", "a");
    reportClientError(new Error("real bug two"), "locale", "a");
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
