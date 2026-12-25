// 第 6 輪審查 YC：locale callback 導向 canonical callback，query 須原樣保留，
// 且回應帶 no-store（字面量斷言鎖 wire 值，不 import 共用常數）。
jest.mock("next/server", () => ({
  NextResponse: {
    redirect: jest.fn((url: URL | string) => ({
      location: url.toString(),
      headers: new Map<string, string>(),
    })),
  },
}));

import { GET } from "../route";

describe("GET /[locale]/auth/callback", () => {
  it("redirects to canonical callback preserving query with no-store", async () => {
    const url = new URL("https://app.example/zh-TW/auth/callback?code=abc&state=s1");
    const request = { url: url.toString(), nextUrl: url } as never;

    const response = (await GET(request)) as unknown as {
      location: string;
      headers: Map<string, string>;
    };

    expect(response.location).toBe("https://app.example/auth/twitch/callback?code=abc&state=s1");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0");
  });
});
