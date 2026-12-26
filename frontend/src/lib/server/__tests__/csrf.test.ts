import { isCrossSiteRequest, shouldClearAuthCookiesOnLogin } from "../csrf";

function makeRequest(headers: Record<string, string> = {}) {
  return {
    nextUrl: new URL("https://app.example/api/auth/logout"),
    headers: new Headers(headers),
  } as never;
}

describe("isCrossSiteRequest (AEL #36)", () => {
  it("flags foreign Origin, including the string null", () => {
    expect(isCrossSiteRequest(makeRequest({ origin: "https://evil.example" }))).toBe(true);
    expect(isCrossSiteRequest(makeRequest({ origin: "null" }))).toBe(true);
  });

  it("allows own origin and Host-header match (127.0.0.1 vs localhost)", () => {
    expect(isCrossSiteRequest(makeRequest({ origin: "https://app.example" }))).toBe(false);
    expect(
      isCrossSiteRequest(makeRequest({ origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" }))
    ).toBe(false);
  });

  it("falls back to Sec-Fetch-Site only when Origin is absent", () => {
    expect(isCrossSiteRequest(makeRequest({ "sec-fetch-site": "cross-site" }))).toBe(true);
    expect(isCrossSiteRequest(makeRequest({ "sec-fetch-site": "same-origin" }))).toBe(false);
    expect(isCrossSiteRequest(makeRequest())).toBe(false);
    // Origin 在 allowlist 時不被 Sec-Fetch-Site 推翻
    expect(
      isCrossSiteRequest(
        makeRequest({ origin: "https://app.example", "sec-fetch-site": "cross-site" })
      )
    ).toBe(false);
  });
});

describe("shouldClearAuthCookiesOnLogin (AEL #36)", () => {
  it("clears only for same-origin / none fetch site", () => {
    expect(shouldClearAuthCookiesOnLogin(makeRequest({ "sec-fetch-site": "same-origin" }))).toBe(
      true
    );
    expect(shouldClearAuthCookiesOnLogin(makeRequest({ "sec-fetch-site": "none" }))).toBe(true);
    expect(shouldClearAuthCookiesOnLogin(makeRequest({ "sec-fetch-site": "cross-site" }))).toBe(
      false
    );
    expect(shouldClearAuthCookiesOnLogin(makeRequest({ "sec-fetch-site": "same-site" }))).toBe(
      false
    );
  });

  it("falls back to Referer when Sec-Fetch-Site is absent", () => {
    expect(
      shouldClearAuthCookiesOnLogin(makeRequest({ referer: "https://app.example/login" }))
    ).toBe(true);
    expect(shouldClearAuthCookiesOnLogin(makeRequest({ referer: "https://evil.example/" }))).toBe(
      false
    );
    expect(shouldClearAuthCookiesOnLogin(makeRequest())).toBe(false);
  });
});
