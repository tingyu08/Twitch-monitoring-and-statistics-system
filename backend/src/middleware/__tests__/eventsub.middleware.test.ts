import crypto from "crypto";
import {
  verifyEventSubSignature,
  clearSeenEventSubMessageIds,
  EVENTSUB_MESSAGE_TYPE,
} from "../eventsub.middleware";

jest.mock("../../utils/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const SECRET = "test-eventsub-secret";

const makeReqResNext = (
  overrides: Partial<{
    messageId: string;
    timestamp: string;
    signature: string;
    messageType: string;
    rawBody: string;
    body: unknown;
  }> = {}
) => {
  const messageId = overrides.messageId ?? "msg-123";
  const timestamp = overrides.timestamp ?? new Date().toISOString();
  const rawBody = overrides.rawBody ?? '{"event":"test"}';
  const body = overrides.body ?? { event: "test" };
  const signature = overrides.signature ?? computeValidSignature(messageId, timestamp, rawBody);
  const messageType = overrides.messageType ?? "notification";

  const req: any = {
    headers: {
      "twitch-eventsub-message-id": messageId,
      "twitch-eventsub-message-timestamp": timestamp,
      "twitch-eventsub-message-signature": signature,
      "twitch-eventsub-message-type": messageType,
    },
    rawBody,
    body,
  };
  const res: any = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    on: jest.fn().mockReturnThis(),
    statusCode: 200,
  };
  const next = jest.fn();
  return { req, res, next };
};

function computeValidSignature(messageId: string, timestamp: string, body: string): string {
  return (
    "sha256=" +
    crypto
      .createHmac("sha256", SECRET)
      .update(messageId + timestamp + body)
      .digest("hex")
  );
}

describe("verifyEventSubSignature", () => {
  beforeEach(() => {
    // 第 3 輪審查 L2：去重表是模組級的 Map，每個案例開始前清掉，否則預設
    // 的 messageId（msg-123）會在第一個案例後就被去重。
    clearSeenEventSubMessageIds();
    process.env.EVENTSUB_SECRET = SECRET;
  });

  afterEach(() => {
    delete process.env.EVENTSUB_SECRET;
  });

  it("should call next() for valid signature", () => {
    const { req, res, next } = makeReqResNext();
    verifyEventSubSignature(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it("should attach eventsubMessageType to request", () => {
    const { req, res, next } = makeReqResNext({ messageType: "webhook_callback_verification" });
    verifyEventSubSignature(req, res, next);
    expect(req.eventsubMessageType).toBe("webhook_callback_verification");
  });

  it("should return 403 when messageId is missing", () => {
    const { req, res, next } = makeReqResNext();
    delete req.headers["twitch-eventsub-message-id"];
    verifyEventSubSignature(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Missing required headers" });
    expect(next).not.toHaveBeenCalled();
  });

  it("should return 403 when timestamp is missing", () => {
    const { req, res, next } = makeReqResNext();
    delete req.headers["twitch-eventsub-message-timestamp"];
    verifyEventSubSignature(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("should return 403 when signature is missing", () => {
    const { req, res, next } = makeReqResNext();
    delete req.headers["twitch-eventsub-message-signature"];
    verifyEventSubSignature(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it("should return 403 for expired timestamp", () => {
    const oldTimestamp = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { req, res, next } = makeReqResNext({ timestamp: oldTimestamp });
    verifyEventSubSignature(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Timestamp expired" });
    expect(next).not.toHaveBeenCalled();
  });

  it("should return 403 for invalid signature", () => {
    const { req, res, next } = makeReqResNext({ signature: "sha256=invalidsignature" });
    verifyEventSubSignature(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Invalid signature" });
    expect(next).not.toHaveBeenCalled();
  });

  it("should return 500 when EVENTSUB_SECRET is not set", () => {
    delete process.env.EVENTSUB_SECRET;
    const { req, res, next } = makeReqResNext();
    verifyEventSubSignature(req, res, next);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(next).not.toHaveBeenCalled();
  });

  it("should return 403 when rawBody is absent", () => {
    // 第 3 輪審查 L2：沒有 rawBody 就直接拒絕，不再 fallback 到
    // JSON.stringify(req.body)——re-serialize 後的格式可能與 Twitch 簽名時
    // 的原始 body 不同，會誤拒合法事件。
    const messageId = "msg-456";
    const timestamp = new Date().toISOString();
    const bodyObj = { event: "channel.update" };
    const rawBodyStr = JSON.stringify(bodyObj);
    const signature = computeValidSignature(messageId, timestamp, rawBodyStr);

    const req: any = {
      headers: {
        "twitch-eventsub-message-id": messageId,
        "twitch-eventsub-message-timestamp": timestamp,
        "twitch-eventsub-message-signature": signature,
        "twitch-eventsub-message-type": "notification",
      },
      // No rawBody property
      body: bodyObj,
    };
    const res: any = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
      on: jest.fn().mockReturnThis(),
      statusCode: 200,
    };
    const next = jest.fn();

    verifyEventSubSignature(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Missing raw body" });
    expect(next).not.toHaveBeenCalled();
  });

  it("should return 403 when rawBody is absent and body is a string", () => {
    const messageId = "msg-789";
    const timestamp = new Date().toISOString();
    const bodyStr = '{"event":"sub"}';
    const signature = computeValidSignature(messageId, timestamp, bodyStr);

    const req: any = {
      headers: {
        "twitch-eventsub-message-id": messageId,
        "twitch-eventsub-message-timestamp": timestamp,
        "twitch-eventsub-message-signature": signature,
        "twitch-eventsub-message-type": "notification",
      },
      body: bodyStr,
    };
    const res: any = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
      on: jest.fn().mockReturnThis(),
      statusCode: 200,
    };
    const next = jest.fn();

    verifyEventSubSignature(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Missing raw body" });
    expect(next).not.toHaveBeenCalled();
  });

  it("should return 403 for a future timestamp beyond the allowed skew", () => {
    const futureTimestamp = new Date(Date.now() + 6 * 60 * 1000).toISOString();
    const { req, res, next } = makeReqResNext({ timestamp: futureTimestamp });
    verifyEventSubSignature(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Timestamp expired" });
    expect(next).not.toHaveBeenCalled();
  });

  it("should return 403 for a non-parseable timestamp", () => {
    const { req, res, next } = makeReqResNext({ timestamp: "not-a-date" });
    verifyEventSubSignature(req, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ error: "Timestamp expired" });
    expect(next).not.toHaveBeenCalled();
  });

  it("should return 204 for a duplicate messageId within the window", () => {
    const first = makeReqResNext({ messageId: "msg-dup" });
    verifyEventSubSignature(first.req, first.res, first.next);
    expect(first.next).toHaveBeenCalled();

    const second = makeReqResNext({ messageId: "msg-dup" });
    verifyEventSubSignature(second.req, second.res, second.next);
    // 重送要回 2xx，不要回 403——回 403 會被 Twitch 算成投遞失敗，
    // 累積下來訂閱會被撤銷（notification_failures_exceeded）。
    expect(second.res.status).toHaveBeenCalledWith(204);
    expect(second.next).not.toHaveBeenCalled();
  });

  it("should allow retry with the same messageId after the handler returns 5xx", () => {
    const first = makeReqResNext({ messageId: "msg-retry" });
    verifyEventSubSignature(first.req, first.res, first.next);
    expect(first.next).toHaveBeenCalled();

    // 模擬 handler 回 5xx：res finish 時把 id 從去重表移除。
    const finishHandler = first.res.on.mock.calls.find(
      ([event]: [string]) => event === "finish"
    )[1];
    first.res.statusCode = 500;
    finishHandler();

    const second = makeReqResNext({ messageId: "msg-retry" });
    verifyEventSubSignature(second.req, second.res, second.next);
    expect(second.next).toHaveBeenCalled();
  });
});

describe("EVENTSUB_MESSAGE_TYPE", () => {
  it("should have correct constants", () => {
    expect(EVENTSUB_MESSAGE_TYPE.NOTIFICATION).toBe("notification");
    expect(EVENTSUB_MESSAGE_TYPE.VERIFICATION).toBe("webhook_callback_verification");
    expect(EVENTSUB_MESSAGE_TYPE.REVOCATION).toBe("revocation");
  });
});
