import { resolveBackendOrigin } from "../backend-url";

describe("resolveBackendOrigin (round 5 AI-2)", () => {
  it("prefers BACKEND_URL over public fallbacks", () => {
    expect(
      resolveBackendOrigin({
        BACKEND_URL: "https://backend.example.com/",
        NEXT_PUBLIC_BACKEND_URL: "https://public.example.com",
        NODE_ENV: "production",
      })
    ).toBe("https://backend.example.com");
  });

  it("falls back to NEXT_PUBLIC_BACKEND_URL when BACKEND_URL is unset", () => {
    expect(
      resolveBackendOrigin({
        NEXT_PUBLIC_BACKEND_URL: "https://backend.example.com",
        NODE_ENV: "production",
      })
    ).toBe("https://backend.example.com");
  });

  it("normalizes values that include an /api path", () => {
    expect(
      resolveBackendOrigin({
        NEXT_PUBLIC_API_URL: "http://localhost:4000/api",
        NODE_ENV: "development",
      })
    ).toBe("http://localhost:4000");
  });

  it("skips invalid values and uses the next candidate", () => {
    expect(
      resolveBackendOrigin({
        BACKEND_URL: "not a url",
        NEXT_PUBLIC_BACKEND_URL: "https://backend.example.com",
        NODE_ENV: "production",
      })
    ).toBe("https://backend.example.com");
  });

  it("returns null in production when nothing is configured", () => {
    expect(resolveBackendOrigin({ NODE_ENV: "production" })).toBeNull();
  });

  it("defaults to localhost outside production", () => {
    expect(resolveBackendOrigin({ NODE_ENV: "development" })).toBe(
      "http://localhost:4000"
    );
  });
});
