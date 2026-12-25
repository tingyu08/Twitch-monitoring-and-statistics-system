/**
 * Twurple 私有成員契約測試。
 *
 * twurple-eventsub.service 的存活判斷依賴 Twurple 私有成員：
 * - EventSubSubscription._twitchSubscriptionData（有值 = Twitch 端訂閱存在）
 * - EventSubSubscription.verified
 * - EventSubBase._dropTwitchSubscription（清本機訂閱索引）
 * - EventSubBase._twitchSubscriptions（YM adopt 健康列填入 resume 快取）
 * - HelixEventSubSubscription._transport（callback 後綴比對）
 * 小版更名會讓存活判斷誤判全部失效，所以 backend/package.json
 * 鎖定確切版本，升級時本測試先對真實安裝的套件驗證成員還在。
 */
import * as fs from "fs";
import * as path from "path";

const TWURPLE_PACKAGES = [
  "@twurple/api",
  "@twurple/auth",
  "@twurple/chat",
  "@twurple/eventsub-http",
] as const;

function findNodeModules(): string {
  // backend/src/services/__tests__ -> repo root / backend 兩處都可能有
  const candidates = [
    path.join(__dirname, "../../../../node_modules"),
    path.join(__dirname, "../../../node_modules"),
  ];
  const found = candidates.find((dir) =>
    fs.existsSync(path.join(dir, "@twurple/api/package.json"))
  );
  if (!found) {
    throw new Error(`找不到 @twurple 安裝目錄（找過 ${candidates.join(", ")}）`);
  }
  return found;
}

function readPackageFile(nodeModules: string, relative: string): string {
  return fs.readFileSync(path.join(nodeModules, relative), "utf8");
}

describe("Twurple 私有成員契約", () => {
  const nodeModules = findNodeModules();
  const backendPackageJson = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../../../package.json"), "utf8")
  ) as { dependencies: Record<string, string> };

  it("backend/package.json 鎖定確切版本（無 ^ / ~）且四套件一致", () => {
    const versions = TWURPLE_PACKAGES.map((name) => backendPackageJson.dependencies[name]);
    for (const version of versions) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    }
    expect(new Set(versions).size).toBe(1);
  });

  it("實際安裝版本與鎖定版本一致", () => {
    for (const name of TWURPLE_PACKAGES) {
      const installed = JSON.parse(readPackageFile(nodeModules, `${name}/package.json`)) as {
        version: string;
      };
      expect(installed.version).toBe(backendPackageJson.dependencies[name]);
    }
  });

  it("EventSubSubscription 仍有 _twitchSubscriptionData 與 verified", () => {
    const dts = readPackageFile(
      nodeModules,
      "@twurple/eventsub-base/lib/subscriptions/EventSubSubscription.d.ts"
    );
    expect(dts).toContain("_twitchSubscriptionData");
    expect(dts).toContain("get verified()");

    const js = readPackageFile(
      nodeModules,
      "@twurple/eventsub-base/lib/subscriptions/EventSubSubscription.js"
    );
    expect(js).toContain("_twitchSubscriptionData");
  });

  it("EventSubBase 仍有 _dropTwitchSubscription", () => {
    const dts = readPackageFile(nodeModules, "@twurple/eventsub-base/lib/EventSubBase.d.ts");
    expect(dts).toContain("_dropTwitchSubscription");

    const js = readPackageFile(nodeModules, "@twurple/eventsub-http/lib/EventSubHttpBase.js");
    expect(js).toContain("_dropTwitchSubscription");
  });

  it("EventSubBase 仍有 _twitchSubscriptions Map（adopt resume 快取）", () => {
    const dts = readPackageFile(nodeModules, "@twurple/eventsub-base/lib/EventSubBase.d.ts");
    expect(dts).toContain("_twitchSubscriptions: Map<");

    const js = readPackageFile(nodeModules, "@twurple/eventsub-http/lib/EventSubHttpBase.js");
    // _findTwitchSubscriptionToContinue 以此快取 resume
    expect(js).toContain("this._twitchSubscriptions.get(subscription.id)");
  });

  it("HelixEventSubSubscription 仍有 _transport getter", () => {
    const dts = readPackageFile(
      nodeModules,
      "@twurple/api/lib/endpoints/eventSub/HelixEventSubSubscription.d.ts"
    );
    expect(dts).toContain("get _transport()");

    const js = readPackageFile(
      nodeModules,
      "@twurple/api/lib/endpoints/eventSub/HelixEventSubSubscription.js"
    );
    expect(js).toContain("_transport");
  });
});
