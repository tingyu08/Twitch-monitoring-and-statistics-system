import type { Request, Response } from "express";

import { fake } from "../../../test-helpers/private-access";
import { staticDataCache, dynamicCache, noCache } from "../cache-control.middleware";

const makeReqResNext = () => {
  const req = fake<Request>({});
  const headers: Record<string, string> = {};
  const res = fake<Response>({
    statusCode: 200,
    setHeader: jest.fn((k: string, v: string) => {
      headers[k] = v;
    }),
    json: jest.fn((body: unknown) => body),
  });
  const next = jest.fn();
  return { req, res, next, headers };
};

describe("Cache-Control Middleware", () => {
  describe("staticDataCache", () => {
    it("should set public max-age=300 and call next", () => {
      const { req, res, next, headers } = makeReqResNext();
      staticDataCache(req, res, next);
      expect(headers["Cache-Control"]).toBe("public, max-age=300, stale-while-revalidate=600");
      expect(next).toHaveBeenCalled();
    });
  });

  describe("dynamicCache", () => {
    it("should set public max-age=10 and call next", () => {
      const { req, res, next, headers } = makeReqResNext();
      dynamicCache(req, res, next);
      expect(headers["Cache-Control"]).toBe("public, max-age=10, must-revalidate");
      expect(next).toHaveBeenCalled();
    });
  });

  // 錯誤回應改 no-store，不被瀏覽器/CDN 快取
  describe("error response cache guard (IK)", () => {
    it.each([
      ["staticDataCache", staticDataCache],
      ["dynamicCache", dynamicCache],
    ])("%s sets no-store on 500", (_name, mw) => {
      const { req, res, next, headers } = makeReqResNext();
      mw(req, res, next);
      res.statusCode = 500;
      res.json({ error: "boom", code: "INTERNAL_ERROR" });
      expect(headers["Cache-Control"]).toBe("no-store");
    });

    it("keeps public header on 200", () => {
      const { req, res, next, headers } = makeReqResNext();
      staticDataCache(req, res, next);
      res.statusCode = 200;
      res.json({ ok: true });
      expect(headers["Cache-Control"]).toBe("public, max-age=300, stale-while-revalidate=600");
    });
  });

  describe("noCache", () => {
    it("should set no-store headers and call next", () => {
      const { req, res, next, headers } = makeReqResNext();
      noCache(req, res, next);
      expect(headers["Cache-Control"]).toBe(
        "no-store, no-cache, must-revalidate, proxy-revalidate"
      );
      expect(headers["Pragma"]).toBe("no-cache");
      expect(headers["Expires"]).toBe("0");
      expect(next).toHaveBeenCalled();
    });
  });
});
