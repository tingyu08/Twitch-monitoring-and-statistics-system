/**
 * Twurple 私有成員契約測試。
 *
 * twurple-eventsub.service 的存活判斷依賴 Twurple 私有成員：
 * - EventSubSubscription._twitchSubscriptionData（有值 = Twitch 端訂閱存在）
 * - EventSubSubscription.verified
 * - EventSubBase._dropTwitchSubscription（清本機訂閱索引）
 * - EventSubBase._twitchSubscriptions（adopt 健康列填入 resume 快取）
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

// npm 可能把 @twurple 裝在 backend/node_modules、它的相依套件留在
// repo 根的 node_modules。依 Node 的解析順序從使用端套件往上找，讀到的
// 才是執行時真正載入的那一份；不能假設兩者在同一層。
function findDependencyNodeModules(
  nodeModules: string,
  consumer: string,
  dependency: string
): string {
  let dir = path.join(nodeModules, consumer);
  for (;;) {
    const candidate = path.join(dir, "node_modules");
    if (fs.existsSync(path.join(candidate, dependency, "package.json"))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`找不到 ${consumer} 使用的 ${dependency}`);
    dir = parent;
  }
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

  // 共享聊天轉送的 USERNOTICE 副本 msg-id 為 sharedchatnotice、
  // 原值在 source-msg-id；Twurple 未分派此值，副本不會觸發
  // onSub/onSubGift/onRaid，所以事件處理不需再擋 USERNOTICE。
  // 升級後若 Twurple 開始分派，本測試先紅、需重新評估。
  // 一般訊息則靠 ChatMessage.channelId 與公開 tags 讀
  // source-room-id 判斷轉送，兩者消失也要先紅。
  it("ChatClient 未分派 sharedchatnotice 且 ChatMessage 仍有 channelId/tags", () => {
    const chatClientJs = readPackageFile(nodeModules, "@twurple/chat/lib/ChatClient.js");
    expect(chatClientJs).not.toContain("sharedchatnotice");

    const chatMessageDts = readPackageFile(
      nodeModules,
      "@twurple/chat/lib/commands/ChatMessage.d.ts"
    );
    expect(chatMessageDts).toContain("get channelId()");

    const ircNodeModules = findDependencyNodeModules(nodeModules, "@twurple/chat", "ircv3");
    const ircMessageDts = readPackageFile(ircNodeModules, "ircv3/lib/Message/Message.d.ts");
    expect(ircMessageDts).toContain("get tags()");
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
