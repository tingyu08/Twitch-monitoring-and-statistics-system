/**
 * 測試存取 private 成員的型別化方式。
 *
 * 欄位/方法存取直接用 bracket：`service["chatClient"]`——TypeScript
 * 允許以字串鍵讀寫 private 成員且保留真型別，成員改名編譯期就紅，
 * 不需要 `(service as any)`，也不需要手寫與真成員脫鉤的 Privates
 * 介面。
 *
 * 只有 jest.spyOn 需要 helper：spyOn 的型別只接受 public 鍵。
 * spyOnPrivate 的簽名型別由呼叫端以 indexed access 從類別推導：
 * `spyOnPrivate<TwurpleChatService["checkChatHeat"]>(service, "checkChatHeat")`，
 * mockResolvedValue/mockImplementation 的參數與回傳都跟著真簽名走。
 */
export function spyOnPrivate<F extends (...args: never[]) => unknown>(
  obj: object,
  method: string
): jest.SpyInstance<ReturnType<F>, Parameters<F>> {
  const record = obj as Record<string, unknown>;
  if (typeof record[method] !== "function") {
    throw new Error(`spyOnPrivate: ${method} 不是函式成員`);
  }
  return jest.spyOn(record, method as never) as jest.SpyInstance<ReturnType<F>, Parameters<F>>;
}

/**
 * 部分 fake 物件收窄成目標型別：測試只實作被測路徑用到的成員，
 * cast 封裝在此一處，呼叫端以目標型別標註/上下文推導，
 * 取代散落的 `as unknown as X`。
 */
// 外層先分配 union（T | null 逐員處理），否則 conditional
// 對 union 整體判斷會退化回 T 本身
export type DeepPartial<T> = T extends unknown ? DeepPartialMember<T> : never;

type DeepPartialMember<T> = T extends (...args: never[]) => unknown
  ? // 方法只要求是函式：mock 的簽名/回傳不必與真方法一致
    (...args: never[]) => unknown
  : T extends Date
    ? Date
    : T extends readonly (infer U)[]
      ? readonly DeepPartial<U>[]
      : T extends object
        ? // `as K` 破壞同態 mapped type，private/protected 成員
          // 才會被丟掉（同態版會保留且仍必填，class 型別全紅）
          { [K in keyof T as K]?: DeepPartial<T[K]> }
        : T;

// 先分配 T 再逐員 NoInfer：NoInfer 讓 T 只從上下文推導（否則
// TS 同時從 value 反推、條件型別反推失敗時整批誤紅），但
// NoInfer 包住 union 會阻斷 DeepPartial 的分配而退化回 T 本身
export function fake<T>(value: T extends unknown ? DeepPartial<NoInfer<T>> | undefined : never): T {
  return value as T;
}

/**
 * 寫入 readonly/private 欄位（測試調整常數或注入 fake 用）：
 * bracket 賦值對 readonly 欄位編譯期會紅，集中在此一處處理。
 */
export function assignPrivate(obj: object, key: string, value: unknown): void {
  (obj as Record<string, unknown>)[key] = value;
}

/**
 * 型別化 mock 函式：把已 mock 的函式收窄成 jest.MockedFunction，
 * 取代 `(prisma.x as jest.Mock)` 這類無簽名 cast。
 */
export function mockedFn<F extends (...args: never[]) => unknown>(fn: F): jest.MockedFunction<F> {
  return fn as jest.MockedFunction<F>;
}

/**
 * 型別化 req/res mock 工廠：取代 `{...} as any`。
 * mockReq 回傳 AuthRequest 形狀（user 等欄位由 overrides 給），
 * mockRes 的 json/status/send/cookie 等皆 jest.Mock 且 status
 * 回傳自身可鏈式呼叫。cast 封裝在工廠內一處。
 */
import type { Response } from "express";

import type { AuthRequest } from "../src/modules/auth/auth.middleware";
import type { JWTPayload } from "../src/utils/jwt.utils";

export interface MockResponse {
  statusCode: number;
  body: unknown;
  status: jest.Mock<MockResponse, [number]>;
  json: jest.Mock<MockResponse, [unknown]>;
  send: jest.Mock<MockResponse, [unknown?]>;
  end: jest.Mock<MockResponse, []>;
  cookie: jest.Mock<MockResponse, [string, string, unknown?]>;
  clearCookie: jest.Mock<MockResponse, [string, unknown?]>;
  redirect: jest.Mock<MockResponse, [string]>;
  setHeader: jest.Mock<MockResponse, [string, string]>;
}

export function mockRes(): MockResponse & Response {
  const res: MockResponse = {
    statusCode: 200,
    body: undefined,
    status: jest.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    json: jest.fn((body: unknown) => {
      res.body = body;
      return res;
    }),
    send: jest.fn((body?: unknown) => {
      res.body = body;
      return res;
    }),
    end: jest.fn(() => res),
    cookie: jest.fn((_name: string, _value: string, _options?: unknown) => res),
    clearCookie: jest.fn((_name: string, _options?: unknown) => res),
    redirect: jest.fn((_url: string) => res),
    setHeader: jest.fn((_name: string, _value: string) => res),
  };
  return res as MockResponse & Response;
}

export type MockReqOverrides = Partial<Omit<AuthRequest, "user">> & {
  user?: Partial<JWTPayload>;
};

export function mockReq(overrides: MockReqOverrides = {}): AuthRequest {
  return {
    headers: {},
    cookies: {},
    query: {},
    params: {},
    body: {},
    ...overrides,
  } as AuthRequest;
}
