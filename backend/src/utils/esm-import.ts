/**
 * ESM dynamic import helper for CommonJS builds.
 * 第 6 輪審查 VW（QUA-7）：唯一 ESM loader（舊 dynamic-import.ts 已刪，
 * 其裸 import() 在 CommonJS 編譯下會變 require、且內部路徑白名單是死碼）。
 * This file intentionally keeps imports limited to Twurple modules and p-limit.
 */

const allowedEsmModules = new Set([
  "@twurple/api",
  "@twurple/auth",
  "@twurple/chat",
  "@twurple/eventsub-http",
  "p-limit",
]);

type NativeImport = (modulePath: string) => Promise<unknown>;

const defaultNativeImport = new Function(
  "modulePath",
  "return import(modulePath);"
) as NativeImport;
let nativeImport: NativeImport = defaultNativeImport;
const moduleCache = new Map<string, Promise<unknown>>();

export type LimitRunner = <T>(task: () => Promise<T>) => Promise<T>;
type PLimitModule = {
  default: (concurrency: number) => LimitRunner;
};

async function importEsm<T = unknown>(moduleName: string): Promise<T> {
  if (!allowedEsmModules.has(moduleName)) {
    throw new Error(`[esm-import] Module not allowed: ${moduleName}`);
  }

  if (!moduleCache.has(moduleName)) {
    const loading = nativeImport(moduleName);
    moduleCache.set(moduleName, loading);
    // VW：載入失敗不可快取 rejected promise，否則靠背景重試自癒的
    // 呼叫端（如 chat service）一次失敗就卡到重啟才恢復。
    loading.catch(() => {
      if (moduleCache.get(moduleName) === loading) {
        moduleCache.delete(moduleName);
      }
    });
  }

  return moduleCache.get(moduleName) as Promise<T>;
}

export async function importTwurpleApi() {
  return importEsm<typeof import("@twurple/api")>("@twurple/api");
}

export async function importTwurpleAuth() {
  return importEsm<typeof import("@twurple/auth")>("@twurple/auth");
}

export async function importTwurpleChat() {
  return importEsm<typeof import("@twurple/chat")>("@twurple/chat");
}

export async function importTwurpleEventSub() {
  return importEsm<typeof import("@twurple/eventsub-http")>("@twurple/eventsub-http");
}

export async function importPLimit(): Promise<PLimitModule> {
  if (process.env.JEST_WORKER_ID) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("./p-limit-shim") as PLimitModule;
  }

  return importEsm<PLimitModule>("p-limit");
}

export const __esmImportTestables = {
  importEsm,
  /**
   * 測試用：換掉原生 import()（不帶參數則還原），並清掉快取。
   * jest --experimental-vm-modules 下真的 import() 會受同一 process 先前載入的 ESM 影響，
   * 結果取決於測試執行順序
   */
  setNativeImport(fn?: NativeImport): void {
    nativeImport = fn ?? defaultNativeImport;
    moduleCache.clear();
  },
};
