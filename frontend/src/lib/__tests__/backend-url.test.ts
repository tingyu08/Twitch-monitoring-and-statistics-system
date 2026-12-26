/**
 * AER（rescore-2 #61）：後端位址統一解析順序與 production 缺設定語意。
 */
import { resolvePublicBackendUrl, resolveServerBackendUrl } from "../backend-url";
import { resolveBackendOrigin } from "../server/backend-url";

const KEYS = [
  "BACKEND_URL",
  "NEXT_PUBLIC_BACKEND_URL",
  "NEXT_PUBLIC_API_BASE_URL",
  "NEXT_PUBLIC_API_URL",
] as const;

describe("backend-url 統一解析 (AER #61)", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of [...KEYS, "NODE_ENV"]) saved[key] = process.env[key];
    for (const key of KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of [...KEYS, "NODE_ENV"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("公開順序 BACKEND_URL 不參與，NEXT_PUBLIC_BACKEND_URL 優先", () => {
    process.env.BACKEND_URL = "https://server-only.example.com";
    process.env.NEXT_PUBLIC_API_URL = "https://api.example.com";
    process.env.NEXT_PUBLIC_API_BASE_URL = "https://api-base.example.com";
    expect(resolvePublicBackendUrl()).toBe("https://api-base.example.com");
    process.env.NEXT_PUBLIC_BACKEND_URL = "https://backend.example.com/path";
    expect(resolvePublicBackendUrl()).toBe("https://backend.example.com");
  });

  it("server 順序 BACKEND_URL 優先", () => {
    process.env.BACKEND_URL = "https://server-only.example.com";
    process.env.NEXT_PUBLIC_BACKEND_URL = "https://backend.example.com";
    expect(resolveServerBackendUrl()).toBe("https://server-only.example.com");
    expect(resolveBackendOrigin()).toBe("https://server-only.example.com");
  });

  it("無效值跳過看下一個，空白視同未設", () => {
    process.env.NEXT_PUBLIC_BACKEND_URL = "not a url";
    process.env.NEXT_PUBLIC_API_BASE_URL = "   ";
    process.env.NEXT_PUBLIC_API_URL = "https://api.example.com";
    expect(resolvePublicBackendUrl()).toBe("https://api.example.com");
  });

  it("production 缺設定回 null，dev 回 localhost", () => {
    process.env = { ...process.env, NODE_ENV: "production" };
    expect(resolvePublicBackendUrl()).toBeNull();
    expect(resolveServerBackendUrl()).toBeNull();
    expect(resolveBackendOrigin()).toBeNull();
    process.env = { ...process.env, NODE_ENV: "development" };
    expect(resolvePublicBackendUrl()).toBe("http://localhost:4000");
  });
});
