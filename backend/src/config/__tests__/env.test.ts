/**
 * Tests for src/config/env.ts
 *
 * env.ts executes at import time (side effects), so each branch test
 * must use jest.isolateModules() after setting process.env to the
 * desired state. We also mock dotenv so it does not read disk files.
 */

import fs from "fs";
import path from "path";

// 假 .env 內容以「路徑 → 變數」對照表注入，預設空（不讀磁碟）。
// 寫入走真 dotenv 的 populate 並原樣帶入 env.ts 傳的 options，
// 「已設不覆寫」等語意由真實作保證，env.ts 誤加 override 也抓得到。
const mockDotenvFiles: Record<string, Record<string, string>> = {};
jest.mock("dotenv", () => ({
  config: jest.fn((options?: import("dotenv").DotenvConfigOptions) => {
    // 對照表只以字串路徑為鍵；env.ts 改傳陣列或 URL 時查無內容，測試會紅。
    const envPath = options?.path;
    const contents = typeof envPath === "string" ? mockDotenvFiles[envPath] : undefined;
    if (contents) {
      (jest.requireActual("dotenv") as typeof import("dotenv")).populate(
        process.env,
        contents,
        options
      );
    }
    return {};
  }),
}));

// Keep a snapshot of the original env so we can restore it after each test.
const ORIGINAL_ENV = { ...process.env };

// production 需 32-byte base64 且非 repo 公開金鑰。
const STRONG_ENC_KEY = Buffer.from("Zq8#nR2!vL6@tW0$xC4%bM9^hJ3&kP7*").toString("base64");
// 已知公開金鑰從來源讀取，不在測試內重抄：setupTests.ts 設定值與 .env.test.example 範例值。
const SETUP_TESTS_ENC_KEY = ORIGINAL_ENV.VIEWER_TOKEN_ENCRYPTION_KEY as string;
const ENV_TEST_EXAMPLE_ENC_KEY = (
  fs
    .readFileSync(path.resolve(__dirname, "..", "..", "..", ".env.test.example"), "utf8")
    .match(/^VIEWER_TOKEN_ENCRYPTION_KEY=(.+)$/m) as RegExpMatchArray
)[1]!.trim();

afterEach(() => {
  for (const key of Object.keys(mockDotenvFiles)) {
    delete mockDotenvFiles[key];
  }
  // Restore original environment completely.
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, ORIGINAL_ENV);
});

// ─────────────────────────────────────────────────────────────────────────────
// Helper: load env module in isolation with given process.env overrides.
// Returns the module exports so tests can inspect env object.
// ─────────────────────────────────────────────────────────────────────────────
function loadEnvModule(envOverrides: Record<string, string | undefined>) {
  // Apply overrides before isolating so the module sees them on import.
  // Keys explicitly set to undefined must be deleted from process.env.
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  let envModule!: typeof import("../env");
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    envModule = require("../env");
  });
  return envModule;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests: getRequiredEnv branches (tested indirectly via env object properties)
// ─────────────────────────────────────────────────────────────────────────────

describe("env - test environment (NODE_ENV=test)", () => {
  it("uses provided env variable value when it exists", () => {
    const { env } = loadEnvModule({
      NODE_ENV: "test",
      APP_JWT_SECRET: "my-jwt-secret",
      VIEWER_TOKEN_ENCRYPTION_KEY: "my-enc-key",
    });

    expect(env.nodeEnv).toBe("test");
  });

  it("falls back to defaultValue when env var is missing in test env", () => {
    // APP_JWT_SECRET has a default in getRequiredEnv calls inside env.ts
    // but we can verify the exported port uses process.env.PORT or 4000 default
    const { env } = loadEnvModule({
      NODE_ENV: "test",
      APP_JWT_SECRET: "any",
      VIEWER_TOKEN_ENCRYPTION_KEY: "any",
      PORT: undefined,
    });

    expect(env.port).toBe(4000);
  });

  it("returns correct port when PORT is set", () => {
    const { env } = loadEnvModule({
      NODE_ENV: "test",
      APP_JWT_SECRET: "any",
      VIEWER_TOKEN_ENCRYPTION_KEY: "any",
      PORT: "5000",
    });

    expect(env.port).toBe(5000);
  });

  it("exports twitchClientId from TWITCH_CLIENT_ID env var", () => {
    const { env } = loadEnvModule({
      NODE_ENV: "test",
      TWITCH_CLIENT_ID: "test_client_id_value",
      TWITCH_CLIENT_SECRET: "test_secret_value",
      APP_JWT_SECRET: "any",
      VIEWER_TOKEN_ENCRYPTION_KEY: "any",
    });

    expect(env.twitchClientId).toBe("test_client_id_value");
  });

  it("exports twitchClientSecret from TWITCH_CLIENT_SECRET env var", () => {
    const { env } = loadEnvModule({
      NODE_ENV: "test",
      TWITCH_CLIENT_ID: "cid",
      TWITCH_CLIENT_SECRET: "csecret",
      APP_JWT_SECRET: "any",
      VIEWER_TOKEN_ENCRYPTION_KEY: "any",
    });

    expect(env.twitchClientSecret).toBe("csecret");
  });

  it("uses default twitchRedirectUri when not set", () => {
    const { env } = loadEnvModule({
      NODE_ENV: "test",
      APP_JWT_SECRET: "any",
      VIEWER_TOKEN_ENCRYPTION_KEY: "any",
      TWITCH_REDIRECT_URI: undefined,
    });

    expect(env.twitchRedirectUri).toBe("http://localhost:3000/auth/twitch/callback");
  });

  it("uses provided TWITCH_REDIRECT_URI when set", () => {
    const { env } = loadEnvModule({
      NODE_ENV: "test",
      APP_JWT_SECRET: "any",
      VIEWER_TOKEN_ENCRYPTION_KEY: "any",
      TWITCH_REDIRECT_URI: "http://custom.host/callback",
    });

    expect(env.twitchRedirectUri).toBe("http://custom.host/callback");
  });

  it("uses default frontendUrl when FRONTEND_URL is not set", () => {
    const { env } = loadEnvModule({
      NODE_ENV: "test",
      APP_JWT_SECRET: "any",
      VIEWER_TOKEN_ENCRYPTION_KEY: "any",
      FRONTEND_URL: undefined,
    });

    expect(env.frontendUrl).toBe("http://localhost:3000");
  });

  it("does not throw when VIEWER_TOKEN_ENCRYPTION_KEY is missing in test env", () => {
    // In test env the !isTest guard prevents the throw
    expect(() => {
      loadEnvModule({
        NODE_ENV: "test",
        APP_JWT_SECRET: "any",
        VIEWER_TOKEN_ENCRYPTION_KEY: undefined,
      });
    }).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tests: development environment (NODE_ENV=development)
// ─────────────────────────────────────────────────────────────────────────────

describe("env - development environment (NODE_ENV=development)", () => {
  it("emits console.warn when TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are missing", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    loadEnvModule({
      NODE_ENV: "development",
      TWITCH_CLIENT_ID: undefined,
      TWITCH_CLIENT_SECRET: undefined,
      APP_JWT_SECRET: "dev-jwt",
      VIEWER_TOKEN_ENCRYPTION_KEY: "dev-enc-key",
    });

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("TWITCH_CLIENT_ID"));
    warnSpy.mockRestore();
  });

  it("does not emit console.warn when Twitch credentials are present", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    loadEnvModule({
      NODE_ENV: "development",
      TWITCH_CLIENT_ID: "cid",
      TWITCH_CLIENT_SECRET: "csecret",
      APP_JWT_SECRET: "dev-jwt",
      VIEWER_TOKEN_ENCRYPTION_KEY: "dev-enc-key",
      // env.ts also warns in non-production when the admin allowlist is empty.
      ADMIN_TWITCH_USER_IDS: "12345",
    });

    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("throws when VIEWER_TOKEN_ENCRYPTION_KEY is missing in development", () => {
    jest.spyOn(console, "warn").mockImplementation(() => {});

    expect(() => {
      loadEnvModule({
        NODE_ENV: "development",
        APP_JWT_SECRET: "dev-jwt",
        VIEWER_TOKEN_ENCRYPTION_KEY: undefined,
        TWITCH_CLIENT_ID: "cid",
        TWITCH_CLIENT_SECRET: "csecret",
      });
    }).toThrow("VIEWER_TOKEN_ENCRYPTION_KEY");

    // 缺金鑰錯誤訊息改提示 openssl，不附具體金鑰
    expect(() => {
      loadEnvModule({ NODE_ENV: "development", VIEWER_TOKEN_ENCRYPTION_KEY: undefined });
    }).toThrow("openssl rand -base64 32");

    jest.restoreAllMocks();
  });

  it("throws when APP_JWT_SECRET is missing in development", () => {
    jest.spyOn(console, "warn").mockImplementation(() => {});

    expect(() => {
      loadEnvModule({
        NODE_ENV: "development",
        APP_JWT_SECRET: undefined,
        VIEWER_TOKEN_ENCRYPTION_KEY: "dev-enc-key",
        TWITCH_CLIENT_ID: "cid",
        TWITCH_CLIENT_SECRET: "csecret",
      });
    }).toThrow("APP_JWT_SECRET");

    jest.restoreAllMocks();
  });

  it("returns empty string for env var with no value and no default in development", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    // Explicitly delete keys that may be set by setupTests.ts before loading module.
    delete process.env.TWITCH_CLIENT_ID;
    delete process.env.TWITCH_CLIENT_SECRET;

    const { env } = loadEnvModule({
      NODE_ENV: "development",
      APP_JWT_SECRET: "dev-jwt",
      VIEWER_TOKEN_ENCRYPTION_KEY: "dev-enc-key",
    });

    // twitchClientId has no default value in getRequiredEnv call → returns ""
    expect(env.twitchClientId).toBe("");
    warnSpy.mockRestore();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tests: production environment (NODE_ENV=production)
// ─────────────────────────────────────────────────────────────────────────────
describe("env - production environment (NODE_ENV=production)", () => {
  // production 需 >=32 字元且非佔位值
  const STRONG_JWT_SECRET = "k3Jv9qR2xT8mW4nZ7bL1cF6hP0sD5gY2";
  it("throws when FRONTEND_URL is missing in production (L4)", () => {
    expect(() => {
      loadEnvModule({
        NODE_ENV: "production",
        TWITCH_CLIENT_ID: "cid",
        TWITCH_CLIENT_SECRET: "csecret",
        APP_JWT_SECRET: STRONG_JWT_SECRET,
        VIEWER_TOKEN_ENCRYPTION_KEY: STRONG_ENC_KEY,
        FRONTEND_URL: undefined,
      });
    }).toThrow("FRONTEND_URL");
  });

  it("uses provided FRONTEND_URL in production", () => {
    const { env } = loadEnvModule({
      NODE_ENV: "production",
      TWITCH_CLIENT_ID: "cid",
      TWITCH_CLIENT_SECRET: "csecret",
      APP_JWT_SECRET: STRONG_JWT_SECRET,
      VIEWER_TOKEN_ENCRYPTION_KEY: STRONG_ENC_KEY,
      FRONTEND_URL: "https://dashboard.example.com",
    });

    expect(env.frontendUrl).toBe("https://dashboard.example.com");
    expect(env.frontendOrigin).toBe("https://dashboard.example.com");
  });

  // 尾斜線/路徑正規化成 origin，供 CORS 與 redirect 共用。
  it("normalizes FRONTEND_URL with trailing slash into frontendOrigin (DI)", () => {
    const { env } = loadEnvModule({
      NODE_ENV: "production",
      TWITCH_CLIENT_ID: "cid",
      TWITCH_CLIENT_SECRET: "csecret",
      APP_JWT_SECRET: STRONG_JWT_SECRET,
      VIEWER_TOKEN_ENCRYPTION_KEY: STRONG_ENC_KEY,
      FRONTEND_URL: "https://dashboard.example.com/",
    });

    expect(env.frontendOrigin).toBe("https://dashboard.example.com");
  });

  it("throws at startup when FRONTEND_URL is not a valid URL (DI)", () => {
    expect(() => {
      loadEnvModule({
        NODE_ENV: "production",
        TWITCH_CLIENT_ID: "cid",
        TWITCH_CLIENT_SECRET: "csecret",
        APP_JWT_SECRET: STRONG_JWT_SECRET,
        VIEWER_TOKEN_ENCRYPTION_KEY: STRONG_ENC_KEY,
        FRONTEND_URL: "dashboard.example.com",
      });
    }).toThrow();
  });

  // APP_JWT_SECRET 強度檢查
  const prodBase = {
    NODE_ENV: "production",
    TWITCH_CLIENT_ID: "cid",
    TWITCH_CLIENT_SECRET: "csecret",
    VIEWER_TOKEN_ENCRYPTION_KEY: STRONG_ENC_KEY,
    FRONTEND_URL: "https://dashboard.example.com",
  };

  it("throws at startup when APP_JWT_SECRET is shorter than 32 chars (EH)", () => {
    expect(() => loadEnvModule({ ...prodBase, APP_JWT_SECRET: "short-secret" })).toThrow(
      "APP_JWT_SECRET 長度不足"
    );
  });

  it.each([
    "your_jwt_secret_your_jwt_secret_xx",
    "dev-secret-change-in-production-0001",
    "test-secret-key-do-not-use-in-production",
    // 正式範本的 replace-with- 佔位慣例；長度過關，只靠樣式擋。
    "replace-with-random-secret-000000000",
  ])("throws at startup when APP_JWT_SECRET is a placeholder (%s) (EH)", (secret) => {
    expect(() => loadEnvModule({ ...prodBase, APP_JWT_SECRET: secret })).toThrow("佔位值");
  });

  it("accepts a strong APP_JWT_SECRET in production (EH)", () => {
    const { env } = loadEnvModule({ ...prodBase, APP_JWT_SECRET: STRONG_JWT_SECRET });
    expect(env.jwtSecret).toBe(STRONG_JWT_SECRET);
  });

  it("does not enforce APP_JWT_SECRET strength outside production (EH)", () => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    expect(() =>
      loadEnvModule({ ...prodBase, NODE_ENV: "development", APP_JWT_SECRET: "dev-jwt" })
    ).not.toThrow();
    jest.restoreAllMocks();
  });

  // VIEWER_TOKEN_ENCRYPTION_KEY 長度與已知金鑰檢查
  const prodWithJwt = { ...prodBase, APP_JWT_SECRET: STRONG_JWT_SECRET };

  it("accepts a random 32-byte base64 encryption key in production (EN)", () => {
    const { env } = loadEnvModule(prodWithJwt);
    expect(env.viewerTokenEncryptionKey).toBe(STRONG_ENC_KEY);
  });

  it.each([
    ["non-base64 short", "enc-key"],
    ["16 bytes", Buffer.alloc(16, 1).toString("base64")],
    ["33 bytes", Buffer.alloc(33, 1).toString("base64")],
  ])("throws when encryption key is not 32 bytes (%s) (EN)", (_label, key) => {
    let error: Error | undefined;
    try {
      loadEnvModule({ ...prodWithJwt, VIEWER_TOKEN_ENCRYPTION_KEY: key });
    } catch (e) {
      error = e as Error;
    }
    expect(error?.message).toContain("32 bytes");
    expect(error?.message).toContain("openssl rand -base64 32");
  });

  it("known public keys are valid 32-byte keys (sanity check for EN tests)", () => {
    expect(Buffer.from(SETUP_TESTS_ENC_KEY, "base64")).toHaveLength(32);
    expect(Buffer.from(ENV_TEST_EXAMPLE_ENC_KEY, "base64")).toHaveLength(32);
  });

  it.each([
    ["setupTests.ts", SETUP_TESTS_ENC_KEY],
    [".env.test.example", ENV_TEST_EXAMPLE_ENC_KEY],
  ])("rejects the known public encryption key from %s (EN)", (_source, key) => {
    let error: Error | undefined;
    try {
      loadEnvModule({ ...prodWithJwt, VIEWER_TOKEN_ENCRYPTION_KEY: key });
    } catch (e) {
      error = e as Error;
    }
    expect(error?.message).toContain("公開的範例/測試金鑰");
    expect(error?.message).toContain("openssl rand -base64 32");
    // 錯誤訊息不得夾帶任何具體金鑰
    expect(error?.message).not.toContain(SETUP_TESTS_ENC_KEY);
    expect(error?.message).not.toContain(ENV_TEST_EXAMPLE_ENC_KEY);
  });

  // EVENTSUB_SECRET 有設時需 >=32 字元且非範本佔位值
  const STRONG_EVENTSUB_SECRET = "a7f3c9e1b5d2048f6e9a1c3b7d5f2e08";

  it("allows EVENTSUB_SECRET to be unset or empty in production (EQ)", () => {
    expect(() => loadEnvModule({ ...prodWithJwt, EVENTSUB_SECRET: undefined })).not.toThrow();
    expect(() => loadEnvModule({ ...prodWithJwt, EVENTSUB_SECRET: "" })).not.toThrow();
  });

  it("accepts a strong EVENTSUB_SECRET in production (EQ)", () => {
    expect(() =>
      loadEnvModule({ ...prodWithJwt, EVENTSUB_SECRET: STRONG_EVENTSUB_SECRET })
    ).not.toThrow();
  });

  it("throws when EVENTSUB_SECRET is shorter than 32 chars in production (EQ)", () => {
    expect(() => loadEnvModule({ ...prodWithJwt, EVENTSUB_SECRET: "a7f3c9e1b5d2048f" })).toThrow(
      "EVENTSUB_SECRET 長度不足"
    );
  });

  it.each([
    "your_eventsub_secret_at_least_10_chars",
    "your_random_secret_string_padding_to_32",
    "change-me-change-me-change-me-change-me",
    "placeholder-eventsub-secret-0000000000",
    "replace-with-random-secret-000000000",
  ])("throws when EVENTSUB_SECRET is a placeholder (%s) (EQ)", (secret) => {
    expect(() => loadEnvModule({ ...prodWithJwt, EVENTSUB_SECRET: secret })).toThrow("佔位值");
  });

  it("rejects the EVENTSUB_SECRET template value from .env.example (EQ)", () => {
    const templateSecret = (
      fs
        .readFileSync(path.resolve(__dirname, "..", "..", "..", ".env.example"), "utf8")
        .match(/^EVENTSUB_SECRET=(.+)$/m) as RegExpMatchArray
    )[1]!.trim();
    expect(() => loadEnvModule({ ...prodWithJwt, EVENTSUB_SECRET: templateSecret })).toThrow(
      "EVENTSUB_SECRET"
    );
  });

  it("does not enforce EVENTSUB_SECRET strength outside production (EQ)", () => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    expect(() =>
      loadEnvModule({ ...prodWithJwt, NODE_ENV: "development", EVENTSUB_SECRET: "test_secret" })
    ).not.toThrow();
    jest.restoreAllMocks();
  });

  // exchange 共用密鑰未設只 warn 不擋啟動，
  // 有設時比照 EVENTSUB_SECRET 檢查長度與佔位值。
  const STRONG_EXCHANGE_SECRET = "Zq8nR2vL6tW0xC4bM9hJ3kP7sD5fG1aB2";

  it.each([undefined, ""])(
    "warns but does not throw when EXCHANGE_CLIENT_IP_SECRET is unset/empty in production (VR)",
    (secret) => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      expect(() =>
        loadEnvModule({ ...prodWithJwt, EXCHANGE_CLIENT_IP_SECRET: secret })
      ).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("EXCHANGE_CLIENT_IP_SECRET 尚未設定")
      );
      warnSpy.mockRestore();
    }
  );

  it("accepts a strong EXCHANGE_CLIENT_IP_SECRET in production without warning (VR)", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    expect(() =>
      loadEnvModule({ ...prodWithJwt, EXCHANGE_CLIENT_IP_SECRET: STRONG_EXCHANGE_SECRET })
    ).not.toThrow();
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("EXCHANGE_CLIENT_IP_SECRET"));
    warnSpy.mockRestore();
  });

  it("throws when EXCHANGE_CLIENT_IP_SECRET is shorter than 32 chars in production (VR)", () => {
    expect(() =>
      loadEnvModule({ ...prodWithJwt, EXCHANGE_CLIENT_IP_SECRET: "a7f3c9e1b5d2048f" })
    ).toThrow("EXCHANGE_CLIENT_IP_SECRET 長度不足");
  });

  it.each([
    "your_exchange_secret_at_least_10_chars",
    "your_random_secret_string_padding_to_32",
    "change-me-change-me-change-me-change-me",
    "placeholder-exchange-secret-00000000000",
    "replace-with-random-secret-000000000",
  ])("throws when EXCHANGE_CLIENT_IP_SECRET is a placeholder (%s) (VR)", (secret) => {
    expect(() => loadEnvModule({ ...prodWithJwt, EXCHANGE_CLIENT_IP_SECRET: secret })).toThrow(
      "佔位值"
    );
  });

  it("rejects the EXCHANGE_CLIENT_IP_SECRET template value from frontend/.env.example (VR)", () => {
    const templateSecret = (
      fs
        .readFileSync(
          path.resolve(__dirname, "..", "..", "..", "..", "frontend", ".env.example"),
          "utf8"
        )
        .match(/^#\s*EXCHANGE_CLIENT_IP_SECRET=(.+)$/m) as RegExpMatchArray
    )[1]!.trim();
    expect(() =>
      loadEnvModule({ ...prodWithJwt, EXCHANGE_CLIENT_IP_SECRET: templateSecret })
    ).toThrow("EXCHANGE_CLIENT_IP_SECRET");
  });

  it("does not warn or enforce EXCHANGE_CLIENT_IP_SECRET outside production (VR)", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    expect(() =>
      loadEnvModule({
        ...prodWithJwt,
        NODE_ENV: "development",
        ADMIN_TWITCH_USER_IDS: "12345",
        EXCHANGE_CLIENT_IP_SECRET: undefined,
      })
    ).not.toThrow();
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("EXCHANGE_CLIENT_IP_SECRET"));
    warnSpy.mockRestore();
  });

  // 範本值直接從範例檔讀取（容許註解行）：範本日後改值，
  // 「照抄範本必被擋」仍自動涵蓋，不靠測試內寫死字串。
  // 只驗 throw 且訊息含變數名，長度或樣式哪道擋下都算通過。
  const DEPLOY_EXAMPLE = path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "..",
    "deploy",
    "vps",
    ".env.example"
  );
  const BACKEND_EXAMPLE = path.resolve(__dirname, "..", "..", "..", ".env.example");
  function templateValue(examplePath: string, key: string): string {
    const match = fs
      .readFileSync(examplePath, "utf8")
      .match(new RegExp(`^#?\\s*${key}=(.+)$`, "m"));
    if (!match) {
      throw new Error(`${examplePath} 缺少 ${key} 範本行`);
    }
    return match[1]!.trim();
  }

  it.each([
    { label: "deploy/vps/.env.example", examplePath: DEPLOY_EXAMPLE, key: "APP_JWT_SECRET" },
    {
      label: "deploy/vps/.env.example",
      examplePath: DEPLOY_EXAMPLE,
      key: "VIEWER_TOKEN_ENCRYPTION_KEY",
    },
    { label: "deploy/vps/.env.example", examplePath: DEPLOY_EXAMPLE, key: "EVENTSUB_SECRET" },
    {
      label: "deploy/vps/.env.example",
      examplePath: DEPLOY_EXAMPLE,
      key: "EXCHANGE_CLIENT_IP_SECRET",
    },
    { label: "backend/.env.example", examplePath: BACKEND_EXAMPLE, key: "APP_JWT_SECRET" },
  ])("rejects the $label template value of $key in production", ({ examplePath, key }) => {
    expect(() => loadEnvModule({ ...prodWithJwt, [key]: templateValue(examplePath, key) })).toThrow(
      key
    );
  });

  it("does not enforce encryption key format outside production (EN)", () => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    expect(() =>
      loadEnvModule({ ...prodWithJwt, NODE_ENV: "development", VIEWER_TOKEN_ENCRYPTION_KEY: "x" })
    ).not.toThrow();
    jest.restoreAllMocks();
  });
});

// env.ts 載入時驗證 env-schema 宣告的變數。
describe("env - env-schema validation at load (WA)", () => {
  it("throws at startup when a strict var is invalid", () => {
    expect(() =>
      loadEnvModule({
        NODE_ENV: "test",
        APP_JWT_SECRET: "any",
        VIEWER_TOKEN_ENCRYPTION_KEY: "any",
        PORT: "not-a-port",
      })
    ).toThrow("PORT");
  });

  it("warns but loads when a lenient var is invalid", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const { env } = loadEnvModule({
      NODE_ENV: "test",
      APP_JWT_SECRET: "any",
      VIEWER_TOKEN_ENCRYPTION_KEY: "any",
      JOB_WRITE_GAP_MS: "abc",
    });
    expect(env.port).toBe(4000);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("JOB_WRITE_GAP_MS"));
    warnSpy.mockRestore();
  });
});

// NODE_ENV 只寫在 .env 時，production 守衛也必須生效：
// isProduction 須在 dotenv 載入後才計算，否則佔位 secret 照樣啟動。
describe("env - NODE_ENV 只在 .env 內", () => {
  const BACKEND_ENV_PATH = path.resolve(__dirname, "..", "..", "..", ".env");
  const ROOT_ENV_PATH = path.resolve(__dirname, "..", "..", "..", "..", ".env");
  const STRONG_JWT = "Zq8nR2vL6tW0xC4bM9hJ3kP7sD5fG1aB";
  const PLACEHOLDER_JWT = "replace-with-random-secret-000000000";
  const baseWithoutNodeEnv = {
    NODE_ENV: undefined,
    TWITCH_CLIENT_ID: "cid",
    TWITCH_CLIENT_SECRET: "csecret",
    VIEWER_TOKEN_ENCRYPTION_KEY: STRONG_ENC_KEY,
    FRONTEND_URL: "https://dashboard.example.com",
    EVENTSUB_SECRET: undefined,
    EXCHANGE_CLIENT_IP_SECRET: undefined,
  };

  it.each([
    ["backend/.env", BACKEND_ENV_PATH],
    ["根目錄 .env", ROOT_ENV_PATH],
  ])("%s 設 NODE_ENV=production 時佔位 APP_JWT_SECRET 啟動失敗", (_label, envPath) => {
    mockDotenvFiles[envPath] = { NODE_ENV: "production" };
    expect(() => loadEnvModule({ ...baseWithoutNodeEnv, APP_JWT_SECRET: PLACEHOLDER_JWT })).toThrow(
      "APP_JWT_SECRET 仍是範本佔位值"
    );
  });

  it(".env 設 NODE_ENV=production 且 secret 合法時以 production 啟動", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    mockDotenvFiles[BACKEND_ENV_PATH] = { NODE_ENV: "production" };
    const { env } = loadEnvModule({ ...baseWithoutNodeEnv, APP_JWT_SECRET: STRONG_JWT });
    expect(env.nodeEnv).toBe("production");
    // exchange 未設的警告只在 isProduction 為真時出現，證明守衛有生效。
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("EXCHANGE_CLIENT_IP_SECRET 尚未設定")
    );
    warnSpy.mockRestore();
  });

  it("process.env 已設 NODE_ENV 時 .env 的值不覆寫", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    mockDotenvFiles[BACKEND_ENV_PATH] = { NODE_ENV: "production" };
    const { env } = loadEnvModule({
      ...baseWithoutNodeEnv,
      NODE_ENV: "development",
      APP_JWT_SECRET: PLACEHOLDER_JWT,
      ADMIN_TWITCH_USER_IDS: "12345",
    });
    expect(env.nodeEnv).toBe("development");
    warnSpy.mockRestore();
  });

  it("NODE_ENV 為空字串時警告視為非 production", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    loadEnvModule({
      ...baseWithoutNodeEnv,
      NODE_ENV: "",
      APP_JWT_SECRET: "dev-jwt-secret",
      ADMIN_TWITCH_USER_IDS: "12345",
    });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("NODE_ENV 不是"));
    warnSpy.mockRestore();
  });
});
