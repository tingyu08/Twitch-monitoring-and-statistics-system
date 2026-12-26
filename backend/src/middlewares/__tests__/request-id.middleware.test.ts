/**
 * AEJ（rescore-2 #64）：request id 產生/透傳/驗證與 context 關聯。
 */
import { requestIdMiddleware, resolveRequestId } from "../request-id.middleware";
import { getRequestId, runWithoutRequestContext } from "../../utils/request-context";
import { logger } from "../../utils/logger";

describe("resolveRequestId", () => {
  it("透傳合法的上游 id", () => {
    expect(resolveRequestId("abc-123_X.y")).toBe("abc-123_X.y");
  });

  it("非法 id（換行注入/過長/非字串）改產生 UUID", () => {
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(resolveRequestId("bad\nid")).toMatch(uuidPattern);
    expect(resolveRequestId("a".repeat(65))).toMatch(uuidPattern);
    expect(resolveRequestId(undefined)).toMatch(uuidPattern);
    expect(resolveRequestId(["a", "b"])).toMatch(uuidPattern);
  });
});

describe("requestIdMiddleware", () => {
  it("設定 req.requestId、回應標頭，並在 context 內呼叫 next", () => {
    const req = { headers: { "x-request-id": "req-42" } } as never;
    const setHeader = jest.fn();
    const res = { setHeader } as never;
    let contextId: string | undefined;
    requestIdMiddleware(req, res, () => {
      contextId = getRequestId();
    });

    expect((req as { requestId?: string }).requestId).toBe("req-42");
    expect(setHeader).toHaveBeenCalledWith("X-Request-Id", "req-42");
    expect(contextId).toBe("req-42");
    // context 不外洩到 middleware 之外
    expect(getRequestId()).toBeUndefined();
  });

  it("logger 在 request context 內帶 requestId，runWithoutRequestContext 清掉", () => {
    const infoSpy = jest.spyOn(console, "info").mockImplementation();
    try {
      const req = { headers: { "x-request-id": "req-log-1" } } as never;
      const res = { setHeader: jest.fn() } as never;
      requestIdMiddleware(req, res, () => {
        logger.info("TEST", "inside request");
        runWithoutRequestContext(() => logger.info("TEST", "background flush"));
      });

      const lines = infoSpy.mock.calls.map((call) => call.join(" "));
      expect(lines.some((line) => line.includes("[req:req-log-1]"))).toBe(true);
      const backgroundLine = lines.find((line) => line.includes("background flush"));
      expect(backgroundLine).toBeDefined();
      expect(backgroundLine).not.toContain("req-log-1");
    } finally {
      infoSpy.mockRestore();
    }
  });
});
