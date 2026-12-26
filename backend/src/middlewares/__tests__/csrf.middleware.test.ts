import { createCsrfOriginGuard } from "../csrf.middleware";

function run(
  guard: ReturnType<typeof createCsrfOriginGuard>,
  req: Record<string, unknown>
): { nextCalled: boolean; status?: number; body?: unknown } {
  const result: { nextCalled: boolean; status?: number; body?: unknown } = { nextCalled: false };
  const res = {
    status(code: number) {
      result.status = code;
      return this;
    },
    json(body: unknown) {
      result.body = body;
      return this;
    },
  };
  guard(req as never, res as never, () => {
    result.nextCalled = true;
  });
  return result;
}

const base = {
  method: "POST",
  path: "/api/viewer/consent",
  cookies: { auth_token: "token" },
  headers: {},
};

describe("createCsrfOriginGuard (AEL #36)", () => {
  const guard = createCsrfOriginGuard(["https://app.example"]);

  it("allows mutating request from the frontend origin with auth cookie", () => {
    const r = run(guard, { ...base, headers: { origin: "https://app.example" } });
    expect(r.nextCalled).toBe(true);
  });

  it("rejects foreign Origin and the string null with 403 CSRF_ORIGIN_REJECTED", () => {
    for (const origin of ["https://evil.example", "null", "https://sub.app.example"]) {
      const r = run(guard, { ...base, headers: { origin } });
      expect(r.nextCalled).toBe(false);
      expect(r.status).toBe(403);
      expect(r.body).toEqual({
        error: "Cross-origin request rejected",
        code: "CSRF_ORIGIN_REJECTED",
      });
    }
  });

  it("allows requests without auth cookie (extension Bearer, EventSub, BFF)", () => {
    const r = run(guard, {
      ...base,
      cookies: {},
      headers: { origin: "chrome-extension://abc" },
    });
    expect(r.nextCalled).toBe(true);
  });

  it("allows safe methods regardless of Origin", () => {
    const r = run(guard, {
      ...base,
      method: "GET",
      headers: { origin: "https://evil.example" },
    });
    expect(r.nextCalled).toBe(true);
  });

  it("without Origin, blocks only Sec-Fetch-Site cross-site", () => {
    expect(run(guard, { ...base, headers: { "sec-fetch-site": "cross-site" } }).status).toBe(403);
    expect(run(guard, { ...base, headers: { "sec-fetch-site": "same-origin" } }).nextCalled).toBe(
      true
    );
    // BFF server 端轉送無 Origin 也無 Sec-Fetch-Site
    expect(run(guard, { ...base }).nextCalled).toBe(true);
  });

  it("refresh_token cookie alone also triggers the guard", () => {
    const r = run(guard, {
      ...base,
      cookies: { refresh_token: "token" },
      headers: { origin: "https://evil.example" },
    });
    expect(r.status).toBe(403);
  });

  it("includes TWITCH_ALLOWED_REDIRECT_URIS origins in the allowlist", () => {
    const prev = process.env.TWITCH_ALLOWED_REDIRECT_URIS;
    process.env.TWITCH_ALLOWED_REDIRECT_URIS = "https://alt.example/auth/callback,not-a-url";
    try {
      const g = createCsrfOriginGuard(["https://app.example"]);
      expect(run(g, { ...base, headers: { origin: "https://alt.example" } }).nextCalled).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.TWITCH_ALLOWED_REDIRECT_URIS;
      else process.env.TWITCH_ALLOWED_REDIRECT_URIS = prev;
    }
  });
});
