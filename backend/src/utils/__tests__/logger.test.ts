import { Logger, logger, authLogger, streamerLogger, dbLogger, redactSecrets } from "../logger";

describe("Logger", () => {
  beforeEach(() => {
    jest.spyOn(console, "info").mockImplementation();
    jest.spyOn(console, "error").mockImplementation();
    jest.spyOn(console, "warn").mockImplementation();
    jest.spyOn(console, "debug").mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("should log info messages", () => {
    logger.info("Test", "Message", { data: 1 });
    expect(console.info).toHaveBeenCalled();
  });

  it("should log error messages", () => {
    logger.error("Test", "Fail", new Error("Boom"));
    expect(console.error).toHaveBeenCalled();
  });

  it("should log warn messages", () => {
    logger.warn("Test", "Careful");
    expect(console.warn).toHaveBeenCalled();
  });

  it("should log debug messages in development", () => {
    const originalEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    // We need to re-create or force refersh isDevelopment
    (logger as any).isDevelopment = true;
    logger.debug("Test", "Debug info");
    expect(console.debug).toHaveBeenCalled();
    process.env.NODE_ENV = originalEnv;
  });

  it("text format strips custom Error properties such as axios config (BC)", () => {
    const originalFormat = process.env.LOG_FORMAT;
    delete process.env.LOG_FORMAT;
    const testLogger = new Logger();
    const err = new Error("boom") as Error & { config: unknown };
    err.config = { headers: { Authorization: "OAuth FAKE_SECRET_TOKEN" } };

    testLogger.error("Test", "Fail", err);

    const serialized = JSON.stringify((console.error as jest.Mock).mock.calls);
    expect(serialized).not.toContain("FAKE_SECRET_TOKEN");
    expect(serialized).not.toContain("Authorization");
    expect(serialized).toContain("boom");
    if (originalFormat === undefined) delete process.env.LOG_FORMAT;
    else process.env.LOG_FORMAT = originalFormat;
  });

  it("should respect LOG_LEVEL threshold", () => {
    const original = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "warn";
    const testLogger = new Logger();

    testLogger.info("Test", "Info");
    testLogger.warn("Test", "Warn");

    expect(console.info).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalled();
    process.env.LOG_LEVEL = original;
  });

  it("should default to info level in production when LOG_LEVEL is invalid", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalLevel = process.env.LOG_LEVEL;

    process.env.NODE_ENV = "production";
    process.env.LOG_LEVEL = "not-a-level";

    const testLogger = new Logger();
    testLogger.debug("Test", "Debug should be filtered");
    testLogger.info("Test", "Info should log");

    expect(console.debug).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalled();

    process.env.NODE_ENV = originalNodeEnv;
    process.env.LOG_LEVEL = originalLevel;
  });

  it("should respect category log override", () => {
    const originalLevel = process.env.LOG_LEVEL;
    const originalOverrides = process.env.LOG_LEVEL_OVERRIDES;
    process.env.LOG_LEVEL = "error";
    process.env.LOG_LEVEL_OVERRIDES = "TEST:debug";

    const testLogger = new Logger();
    testLogger.debug("Test", "Debug by override");

    expect(console.debug).toHaveBeenCalled();
    process.env.LOG_LEVEL = originalLevel;
    process.env.LOG_LEVEL_OVERRIDES = originalOverrides;
  });

  // 第 6 輪審查 DK：Twurple 錯誤 message/stack 內含 token 端點 query string
  describe("secret redaction (DK)", () => {
    const fakeUrl =
      "https://id.twitch.tv/oauth2/token?grant_type=refresh_token&client_id=fake-id" +
      "&client_secret=FAKE_CLIENT_SECRET&refresh_token=FAKE_REFRESH_TOKEN";

    function makeTwurpleLikeError(): Error {
      const err = new Error(
        `Encountered HTTP status code 400: Bad Request\n\nURL: ${fakeUrl}\nMethod: POST`
      );
      err.name = "HttpStatusCodeError";
      err.stack = `${err.name}: ${err.message}\n    at fake (fake.js:1:1)`;
      return err;
    }

    it.each(["text", "json"])("masks secrets in Error message/stack (%s)", (format) => {
      const originalFormat = process.env.LOG_FORMAT;
      process.env.LOG_FORMAT = format;
      const testLogger = new Logger();

      testLogger.error("Test", `prefix ${fakeUrl}`, makeTwurpleLikeError(), `str ${fakeUrl}`);

      const serialized = JSON.stringify((console.error as jest.Mock).mock.calls);
      expect(serialized).not.toContain("FAKE_CLIENT_SECRET");
      expect(serialized).not.toContain("FAKE_REFRESH_TOKEN");
      expect(serialized).toContain("client_secret=[REDACTED]");
      expect(serialized).toContain("refresh_token=[REDACTED]");
      // 非機密欄位保留，方便排查
      expect(serialized).toContain("client_id=fake-id");
      expect(serialized).toContain("HttpStatusCodeError");
      if (originalFormat === undefined) delete process.env.LOG_FORMAT;
      else process.env.LOG_FORMAT = originalFormat;
    });

    it("redactSecrets masks access_token/code but not statusCode", () => {
      expect(redactSecrets("a?access_token=FAKE_A&code=FAKE_C statusCode=401")).toBe(
        "a?access_token=[REDACTED]&code=[REDACTED] statusCode=401"
      );
    });
  });

  // 第 6 輪審查 ED：保留 cause / code / AggregateError.errors 以利排查網路失敗
  describe("error cause/code normalization (ED)", () => {
    function makeConnRefused(port: number): Error {
      const err = new Error(`connect ECONNREFUSED 127.0.0.1:${port}`) as Error & {
        code: string;
        errno: number;
        config: unknown;
      };
      err.code = "ECONNREFUSED";
      err.errno = -111;
      err.config = { headers: { Authorization: "Bearer FAKE_TOKEN" } };
      return err;
    }

    function logJson(...args: unknown[]): Record<string, unknown>[] {
      const originalFormat = process.env.LOG_FORMAT;
      process.env.LOG_FORMAT = "json";
      try {
        new Logger().error("Test", "net fail", ...args);
      } finally {
        if (originalFormat === undefined) delete process.env.LOG_FORMAT;
        else process.env.LOG_FORMAT = originalFormat;
      }
      const [serialized] = (console.error as jest.Mock).mock.calls[0];
      return JSON.parse(serialized).context;
    }

    it("keeps fetch failed cause with code and redacts secrets inside", () => {
      const cause = makeConnRefused(443);
      cause.message += " url=https://x/?access_token=FAKE_ACCESS";
      const err = new TypeError("fetch failed") as TypeError & { cause: unknown };
      err.cause = cause;

      const [normalized] = logJson(err);

      expect(normalized).toMatchObject({
        name: "TypeError",
        message: "fetch failed",
        cause: { name: "Error", code: "ECONNREFUSED" },
      });
      const serialized = JSON.stringify(normalized);
      expect(serialized).toContain("ECONNREFUSED 127.0.0.1:443");
      expect(serialized).not.toContain("FAKE_ACCESS");
      // 白名單外欄位（config / errno）不展開
      expect(serialized).not.toContain("FAKE_TOKEN");
      expect(serialized).not.toContain("errno");
    });

    it("expands AggregateError errors (capped) and keeps status/statusCode", () => {
      const nested = Array.from({ length: 7 }, (_, i) => makeConnRefused(8000 + i));
      const aggregate = new Error("") as Error & { code: string; errors: unknown[] };
      aggregate.name = "AggregateError";
      aggregate.code = "ECONNREFUSED";
      aggregate.errors = nested;
      const err = new TypeError("fetch failed") as TypeError & {
        cause: unknown;
        status: number;
        statusCode: number;
      };
      err.cause = aggregate;
      err.status = 502;
      err.statusCode = 502;

      const [normalized] = logJson(err) as Array<{
        status: number;
        statusCode: number;
        cause: { name: string; code: string; errors: Array<{ code: string }>; errorsTotal: number };
      }>;

      expect(normalized.status).toBe(502);
      expect(normalized.statusCode).toBe(502);
      expect(normalized.cause.name).toBe("AggregateError");
      expect(normalized.cause.code).toBe("ECONNREFUSED");
      expect(normalized.cause.errors).toHaveLength(5);
      expect(normalized.cause.errors[0].code).toBe("ECONNREFUSED");
      expect(normalized.cause.errorsTotal).toBe(7);
      expect(JSON.stringify(normalized)).not.toContain("FAKE_TOKEN");
    });

    it("stops recursing cause beyond depth 3 (handles cycles)", () => {
      const a = new Error("a") as Error & { cause: unknown };
      a.cause = a;

      const [normalized] = logJson(a) as Array<Record<string, unknown>>;

      let node: Record<string, unknown> | undefined = normalized;
      let levels = 0;
      while (node?.cause) {
        node = node.cause as Record<string, unknown>;
        levels += 1;
      }
      expect(levels).toBe(3);
    });

    it("text format also carries cause code", () => {
      const err = new TypeError("fetch failed") as TypeError & { cause: unknown };
      err.cause = makeConnRefused(443);

      new Logger().error("Test", "net fail", err);

      const serialized = JSON.stringify((console.error as jest.Mock).mock.calls[0]);
      expect(serialized).toContain("ECONNREFUSED");
      expect(serialized).not.toContain("FAKE_TOKEN");
    });
  });

  it("should emit structured json logs when LOG_FORMAT=json", () => {
    const originalFormat = process.env.LOG_FORMAT;
    process.env.LOG_FORMAT = "json";

    const testLogger = new Logger();
    testLogger.error("Test", "JSON log", new Error("boom"));

    expect(console.error).toHaveBeenCalledTimes(1);
    const [serialized] = (console.error as jest.Mock).mock.calls[0];
    expect(typeof serialized).toBe("string");
    expect(serialized).toContain('"level":"error"');
    expect(serialized).toContain('"category":"Test"');
    expect(serialized).toContain('"message":"JSON log"');
    expect(serialized).toContain('"name":"Error"');

    process.env.LOG_FORMAT = originalFormat;
  });
});

describe("Logger - named loggers", () => {
  beforeEach(() => {
    jest.spyOn(console, "info").mockImplementation();
    jest.spyOn(console, "error").mockImplementation();
    jest.spyOn(console, "warn").mockImplementation();
    jest.spyOn(console, "debug").mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("authLogger should log with AUTH category", () => {
    authLogger.info("Auth message");
    expect(console.info).toHaveBeenCalled();
    const call = (console.info as jest.Mock).mock.calls[0];
    expect(call[0]).toContain("AUTH");
  });

  it("authLogger debug/warn/error should use AUTH category", () => {
    authLogger.debug("Auth debug");
    authLogger.warn("Auth warn");
    authLogger.error("Auth error");

    expect((console.debug as jest.Mock).mock.calls[0][0]).toContain("AUTH");
    expect((console.warn as jest.Mock).mock.calls[0][0]).toContain("AUTH");
    expect((console.error as jest.Mock).mock.calls[0][0]).toContain("AUTH");
  });

  it("streamerLogger should log with STREAMER category", () => {
    streamerLogger.warn("Streamer message");
    expect(console.warn).toHaveBeenCalled();
    const call = (console.warn as jest.Mock).mock.calls[0];
    expect(call[0]).toContain("STREAMER");
  });

  it("streamerLogger debug/info/error should use STREAMER category", () => {
    streamerLogger.debug("Streamer debug");
    streamerLogger.info("Streamer info");
    streamerLogger.error("Streamer error");

    expect((console.debug as jest.Mock).mock.calls[0][0]).toContain("STREAMER");
    expect((console.info as jest.Mock).mock.calls[0][0]).toContain("STREAMER");
    expect((console.error as jest.Mock).mock.calls[0][0]).toContain("STREAMER");
  });

  it("dbLogger should log with DATABASE category", () => {
    dbLogger.error("DB error");
    expect(console.error).toHaveBeenCalled();
    const call = (console.error as jest.Mock).mock.calls[0];
    expect(call[0]).toContain("DATABASE");
  });

  it("dbLogger debug/info/warn should use DATABASE category", () => {
    dbLogger.debug("DB debug");
    dbLogger.info("DB info");
    dbLogger.warn("DB warn");

    expect((console.debug as jest.Mock).mock.calls[0][0]).toContain("DATABASE");
    expect((console.info as jest.Mock).mock.calls[0][0]).toContain("DATABASE");
    expect((console.warn as jest.Mock).mock.calls[0][0]).toContain("DATABASE");
  });
});

describe("Logger - muted categories", () => {
  beforeEach(() => {
    jest.spyOn(console, "info").mockImplementation();
    jest.spyOn(console, "debug").mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("should not log muted categories", () => {
    const originalMute = process.env.LOG_MUTE_CATEGORIES;
    process.env.LOG_MUTE_CATEGORIES = "NOISY";
    const testLogger = new Logger();
    testLogger.info("NOISY", "Should be muted");
    expect(console.info).not.toHaveBeenCalled();
    process.env.LOG_MUTE_CATEGORIES = originalMute;
  });
});

describe("Logger - JSON format all levels", () => {
  beforeEach(() => {
    jest.spyOn(console, "info").mockImplementation();
    jest.spyOn(console, "warn").mockImplementation();
    jest.spyOn(console, "debug").mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("should emit JSON for info level", () => {
    const originalFormat = process.env.LOG_FORMAT;
    process.env.LOG_FORMAT = "json";
    const testLogger = new Logger();
    (testLogger as any).isDevelopment = true;
    testLogger.info("Test", "Info JSON");
    const [serialized] = (console.info as jest.Mock).mock.calls[0];
    expect(JSON.parse(serialized)).toMatchObject({ level: "info", message: "Info JSON" });
    process.env.LOG_FORMAT = originalFormat;
  });

  it("should emit JSON for warn level", () => {
    const originalFormat = process.env.LOG_FORMAT;
    process.env.LOG_FORMAT = "json";
    const testLogger = new Logger();
    testLogger.warn("Test", "Warn JSON");
    const [serialized] = (console.warn as jest.Mock).mock.calls[0];
    expect(JSON.parse(serialized)).toMatchObject({ level: "warn" });
    process.env.LOG_FORMAT = originalFormat;
  });

  it("should emit JSON for debug level", () => {
    const originalFormat = process.env.LOG_FORMAT;
    process.env.LOG_FORMAT = "json";
    const testLogger = new Logger();
    (testLogger as any).isDevelopment = true;
    (testLogger as any).defaultMinLevel = "debug";
    testLogger.debug("Test", "Debug JSON");
    const [serialized] = (console.debug as jest.Mock).mock.calls[0];
    expect(JSON.parse(serialized)).toMatchObject({ level: "debug" });
    process.env.LOG_FORMAT = originalFormat;
  });

  it("should normalize bigint in JSON format", () => {
    const originalFormat = process.env.LOG_FORMAT;
    process.env.LOG_FORMAT = "json";
    const testLogger = new Logger();
    testLogger.info("Test", "BigInt test", BigInt(9007199254740991));
    const [serialized] = (console.info as jest.Mock).mock.calls[0];
    const parsed = JSON.parse(serialized);
    expect(parsed.context[0]).toBe("9007199254740991");
    process.env.LOG_FORMAT = originalFormat;
  });

  it("should keep non-special args unchanged in JSON format", () => {
    const originalFormat = process.env.LOG_FORMAT;
    process.env.LOG_FORMAT = "json";
    const testLogger = new Logger();
    const context = { source: "unit-test", ok: true };

    testLogger.info("Test", "Context passthrough", context);

    const [serialized] = (console.info as jest.Mock).mock.calls[0];
    const parsed = JSON.parse(serialized);
    expect(parsed.context[0]).toEqual(context);

    process.env.LOG_FORMAT = originalFormat;
  });

  it("should support LOG_LEVEL_OVERRIDES with = separator", () => {
    jest.spyOn(console, "error").mockImplementation();
    const originalOverrides = process.env.LOG_LEVEL_OVERRIDES;
    const originalLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "error";
    process.env.LOG_LEVEL_OVERRIDES = "SPECIAL=info";
    const testLogger = new Logger();
    testLogger.info("SPECIAL", "Should appear");
    expect(console.info).toHaveBeenCalled();
    process.env.LOG_LEVEL = originalLevel;
    process.env.LOG_LEVEL_OVERRIDES = originalOverrides;
    jest.restoreAllMocks();
  });
});
