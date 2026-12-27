import assert from "node:assert/strict";
import { test } from "node:test";

import { checkCommentSegment, commentSegments, findViolations } from "./check-comment-tickets.mjs";

test("裸階段代號在註解中被擋", () => {
  assert.ok(checkCommentSegment("// 拆分接線測試").length === 0);
  assert.ok(checkCommentSegment("// ABX 拆分接線").length > 0);
  assert.ok(checkCommentSegment("// ZQ 守衛").length > 0);
  assert.ok(checkCommentSegment("* H2：daily upsert").length > 0);
  assert.ok(checkCommentSegment("// 票號 #58 已清完").length > 0);
  assert.ok(checkCommentSegment("// AI-1 比照").length > 0);
  assert.ok(checkCommentSegment("// C-1 只升同步").length > 0);
  assert.ok(checkCommentSegment("// 比照 ON 包逾時").length > 0);
  assert.ok(checkCommentSegment("// ... (保留 foo methods)").length > 0);
  assert.ok(checkCommentSegment("// 與 Claude 辯論共識").length > 0);
});

test("正當縮寫與技術名詞放行", () => {
  assert.deepEqual(checkCommentSegment("// DB 與 API 走 CI，UTC 02:30 執行"), []);
  assert.deepEqual(checkCommentSegment("// ON CONFLICT DO UPDATE，ORDER BY id"), []);
  assert.deepEqual(checkCommentSegment("// FOR NO KEY UPDATE 與 FOR SHARE 互斥"), []);
  assert.deepEqual(checkCommentSegment("// 轉成 YYYY-MM-DD HH:mm:ss 字串"), []);
  assert.deepEqual(checkCommentSegment("// L1/L2 快取、V8、C0/C1 控制字元、F5 重整"), []);
  assert.deepEqual(checkCommentSegment("// UTF-16 長度、SHA-256、CVE-2026-144306"), []);
  assert.deepEqual(checkCommentSegment("// Prisma P2002 唯一約束違反"), []);
  assert.deepEqual(checkCommentSegment("// /api/eventsub 必須放行"), []);
  assert.deepEqual(checkCommentSegment("* CSS 檔聯集（gzip KB），約 37KB"), []);
  assert.ok(checkCommentSegment("// KB 守衛").length > 0);
  assert.ok(checkCommentSegment("// TC 守衛").length > 0);
  // 曾被列為正當縮寫的階段代號不得放行
  assert.ok(checkCommentSegment("// ACK 結論不做寬限").length > 0);
  assert.ok(checkCommentSegment("// ACL 快取清理").length > 0);
  assert.deepEqual(checkCommentSegment("// 日期帶 locale（de-DE）"), []);
  assert.deepEqual(checkCommentSegment("// DISTINCT ON 每配對最新列"), []);
  assert.deepEqual(checkCommentSegment("// ON DELETE CASCADE 與 ON UPDATE"), []);
  assert.deepEqual(checkCommentSegment("// 往回 N-1 天共 N 個日曆日"), []);
});

test("殘片被擋", () => {
  assert.ok(checkCommentSegment("// /SO：與 flush 序列化").length > 0);
  assert.ok(checkCommentSegment("* 關機排水（4）：由 shutdown 呼叫").length > 0);
  assert.ok(checkCommentSegment("// 失敗（:633 之前已移除）").length > 0);
  assert.ok(checkCommentSegment("// 見 viewer.controller.ts:21").length > 0);
  assert.ok(checkCommentSegment("// 密鑰（；須與前端相同").length > 0);
  assert.ok(checkCommentSegment("// 共用 helper（2：避免各寫一份").length > 0);
  assert.ok(checkCommentSegment("* 排背景重試（5）。只排一個").length > 0);
  assert.ok(checkCommentSegment("// L1：已加 auth").length > 0);
  assert.deepEqual(checkCommentSegment("// 本機 L1 快取、Redis L2"), []);
});

test("刪代號留下的殘句被擋", () => {
  // 連續標點、標點貼右括號、段首標點
  assert.ok(checkCommentSegment("// 解析查詢參數：，自訂範圍").length > 0);
  assert.ok(checkCommentSegment("// 預刪訊息，。原寫法一次刪光").length > 0);
  assert.ok(checkCommentSegment("/** 成功時必回，/） */").length > 0);
  assert.ok(checkCommentSegment("/**：errorCode 分佈 */").length > 0);
  assert.ok(checkCommentSegment("* 。mock 驗不到上限").length > 0);
  assert.ok(checkCommentSegment("//），不再被錯誤卡蓋掉").length > 0);
  // 少主詞的「起…」與半截代號
  assert.ok(checkCommentSegment("// 寫 null sentinel（起 10 分鐘）").length > 0);
  assert.ok(checkCommentSegment("// 形狀）。起 export 供共用").length > 0);
  assert.ok(checkCommentSegment("// 整批一句 UPDATE").length === 0);
  assert.ok(checkCommentSegment("// 起整批一句 UPDATE").length > 0);
  assert.ok(checkCommentSegment("// 移出記憶體—— 起待辦在 DB 表裡").length > 0);
  assert.ok(checkCommentSegment("// 真路徑自起已被守衛擋下").length > 0);
  assert.ok(checkCommentSegment("// 旗標 r5- 起已無人讀").length > 0);
  // 編號標籤與空泛括號
  assert.ok(checkCommentSegment("// 驗證輸入。1：欄位清單").length > 0);
  assert.ok(checkCommentSegment("// 2 +：來源白名單").length > 0);
  assert.ok(checkCommentSegment("// 視同未設（慣例）；必須先濾掉").length > 0);
  // 多餘空格與行尾開括號
  assert.ok(checkCommentSegment("// viewerCount=null 時 會改查").length > 0);
  assert.ok(checkCommentSegment("// 第一行， invariant 一眼可見").length > 0);
  assert.ok(checkCommentSegment("// 護欄。 DELETE 位置").length > 0);
  assert.ok(checkCommentSegment("// digest（ playwright image").length > 0);
  assert.ok(checkCommentSegment("// 鎖當日訊息的 viewers（").length > 0);
});

test("殘句規則不誤報正當寫法", () => {
  // 括號內完整句、路徑結尾斜線、起點/起始/自…起/日期起
  assert.deepEqual(checkCommentSegment("// 否則無法驗簽。）"), []);
  assert.deepEqual(checkCommentSegment("// 已 build（dist/）、已 migrate"), []);
  assert.deepEqual(checkCommentSegment("// 起點 clamp 到開台、起始日相同"), []);
  assert.deepEqual(checkCommentSegment("// 自 createdAt 起超過上限，12/09 起"), []);
  assert.deepEqual(checkCommentSegment("// Node 19 起 close() 行為不同"), []);
  // token 名稱 r1、shell 的 *)、註解掉的 );、剝除片語不造空格
  assert.deepEqual(checkCommentSegment("// 世代守衛讀列預設仍是 token-1 的 r1"), []);
  assert.deepEqual(checkCommentSegment("*)"), []);
  assert.deepEqual(checkCommentSegment("// );"), []);
  assert.deepEqual(checkCommentSegment("* CSS 檔聯集（gzip KB），約 37KB"), []);
  assert.deepEqual(checkCommentSegment("// ON CONFLICT DO UPDATE，ORDER BY id"), []);
});

test("空括號、半形括號冒號、標題殘片被擋", () => {
  assert.ok(checkCommentSegment("* Tests for pool config resolution ().").length > 0);
  assert.ok(checkCommentSegment("* `addUserForToken` (: obtainmentTimestamp pairs").length > 0);
  assert.ok(checkCommentSegment("* -：重算前先用 diff 比對").length > 0);
  assert.ok(checkCommentSegment("// ──：拆出的純函式 ───").length > 0);
  assert.ok(checkCommentSegment("// ==========：拆分殘餘缺口 ==========").length > 0);
  assert.ok(checkCommentSegment("    // ──  ──").length > 0);
  // 正當寫法放行：箭頭函式、identifier()、路徑參數、bullet 說明
  assert.deepEqual(checkCommentSegment("// dynamic loading 明寫 () => null"), []);
  assert.deepEqual(checkCommentSegment("// 呼叫 foo() 與 x?.() 都安全"), []);
  assert.deepEqual(checkCommentSegment("// 路徑 /channels/:id 與 ::text 轉型"), []);
  assert.deepEqual(checkCommentSegment("* - 已關閉的定義：該日結束後再經過緩衝"), []);
  assert.deepEqual(checkCommentSegment("// ── 第二批 ──"), []);
});

test("孤立數字與 commit hash 殘留被擋", () => {
  assert.ok(checkCommentSegment("// 持久 handler 與4 的重連狀態 log").length > 0);
  assert.ok(checkCommentSegment("// 路徑不在 transaction 之前讀取：9 指出，tx 外先讀").length > 0);
  assert.ok(checkCommentSegment("// 1 順手修：queryStartDate 已是 UTC 午夜").length > 0);
  assert.ok(checkCommentSegment("// 6 invariant：viewer 列的 UPDATE 必須是第一條").length > 0);
  assert.ok(checkCommentSegment("* Tests for the viewer Zod schemas (1).").length > 0);
  assert.ok(checkCommentSegment("// Since  (b37b92e) the check lives in initialize()").length > 0);
  assert.ok(checkCommentSegment("// initialize() registers via io.use (e4efefb).").length > 0);
  // 正當數量敘述放行
  assert.deepEqual(checkCommentSegment("// 86 操作全文件化，0 合法，5 attempt 全卡"), []);
  assert.deepEqual(checkCommentSegment("// 第3 章、圖3 說明、優先級（10）加入"), []);
  assert.deepEqual(checkCommentSegment("// exit(1) 與 slice(5)，migration 20261226020000"), []);
  assert.deepEqual(checkCommentSegment("// 色碼 #1f2937 與 digest sha256:abcdef123456"), []);
});

test("註解標記黏字與雙空格殘片被擋", () => {
  assert.ok(checkCommentSegment(" *前端經 rewrite 打後端").length > 0);
  assert.ok(checkCommentSegment("//只有 schema 未就緒才回退").length > 0);
  assert.ok(
    checkCommentSegment(" *raw SQL 寫入依賴 session 時區", "backend/src/db/prisma.ts").length > 0
  );
  assert.ok(checkCommentSegment("// advisory lock +  refresh family 2 次").length > 0);
  assert.ok(checkCommentSegment("  // ── DB connection guard  ──").length > 0);
  // shell case 樣式與 glob 不是註解；對齊用雙空格不擋
  assert.deepEqual(checkCommentSegment("*backup*.json", ".gitignore"), []);
  assert.deepEqual(checkCommentSegment("*)", "deploy/vps/backup.sh"), []);
  assert.deepEqual(checkCommentSegment("// getConsentSettings  GET /pref/status"), []);
});

test("明確票號型態掃全文含測試名稱", () => {
  const src = [
    'it("start() 時清暫存目錄", async () => {});',
    'it("清暫存目錄（review-r6-AB）", async () => {});',
    "// 第 6 輪審查 AB：清暫存",
    'describe("pool config (Round 6 review, AB)", () => {});',
  ].join("\n");
  const violations = findViolations("backend/src/x.test.ts", src);
  assert.deepEqual(
    violations.map((v) => v.line),
    [2, 3, 4]
  );
});

test("行尾與區塊註解段擷取", () => {
  assert.deepEqual(commentSegments("const x = 1; // ZQ 註解", "a.ts"), ["ZQ 註解"]);
  assert.deepEqual(commentSegments("const u = 'https://example.com';", "a.ts"), []);
  assert.deepEqual(commentSegments("{/* ZQ */}", "a.tsx"), [" ZQ "]);
  assert.deepEqual(commentSegments("run: echo hi # ZQ 註解", "a.yml"), ["ZQ 註解"]);
  // CSS 自訂屬性與字型名不是註解；/* */ 才是
  assert.deepEqual(
    commentSegments('--font-noto-sans-tc: "PingFang TC", "Noto Sans TC";', "globals.css"),
    []
  );
  assert.deepEqual(commentSegments("/* ZQ */", "globals.css"), [" ZQ "]);
});

test("JSON 只掃明確型態", () => {
  const violations = findViolations("scripts/x.json", '{"comment": "基準（ABX）"}');
  assert.deepEqual(violations, []);
  assert.ok(findViolations("scripts/x.json", '{"comment": "rescore-2 基準"}').length > 0);
});

test("多行區塊註解首行與內部行都掃", () => {
  // 首行未關閉也要擷取（CSS/JSX 同理）
  assert.deepEqual(commentSegments("/* ZQ 說明", "globals.css"), [" ZQ 說明"]);
  assert.deepEqual(commentSegments("{/* ZQ 說明", "a.tsx"), [" ZQ 說明"]);
  const src = ["/* ZQ 首行", "   ABX 內部行", "   結尾 */", "const ok = 1;"].join("\n");
  assert.deepEqual(
    findViolations("frontend/src/a.ts", src).map((v) => v.line),
    [1, 2]
  );
  // 乾淨多行註解與關閉後同行程式碼不誤報
  const clean = ["/* 說明", "   內部 */ const ZQ = 1;", "const y = 2;"].join("\n");
  assert.deepEqual(findViolations("frontend/src/a.ts", clean), []);
});

test("路徑 glob 與字串內的 /* 不翻轉區塊狀態", () => {
  const src = [
    'describe("routes /me/* private (ZK)", () => {});',
    "expect(matches).toContain(`${origin}/*`);",
    'it("next (ZK)", () => {});',
  ].join("\n");
  assert.deepEqual(findViolations("backend/src/a.test.ts", src), []);
  // Dockerfile 的 /* 是 glob 不是註解
  assert.deepEqual(
    findViolations("Dockerfile", "RUN rm -rf /var/lib/apt/lists/*\nFROM base AS build"),
    []
  );
});

test("SQL 行尾註解不限語言都掃", () => {
  assert.deepEqual(commentSegments('  c."isLive", -- TR', "a.ts"), ["TR"]);
  const src = 'const q = `SELECT 1 AS "x", -- TR\n  2`;';
  assert.deepEqual(
    findViolations("backend/src/a.ts", src).map((v) => v.line),
    [1]
  );
  // 遞減運算與 --flag 不是註解
  assert.deepEqual(commentSegments("let i = 3; i--;", "a.ts"), []);
  assert.deepEqual(findViolations("backend/src/a.ts", 'const cmd = "node --inspect";'), []);
});

test("空泛括號、缺主詞與過期批次敘述被擋", () => {
  assert.ok(checkCommentSegment("// 掛載重驗證（行為），預填鍵跳過").length > 0);
  assert.ok(checkCommentSegment("// 避開時區差（辯論）").length > 0);
  assert.ok(checkCommentSegment("* redis-client 核心（拆分）：連線生命週期").length > 0);
  assert.ok(checkCommentSegment("// 數量下限、+ 非 401 清單不被刪").length > 0);
  assert.ok(checkCommentSegment("* (的 channels_list 失效測試依賴這點).").length > 0);
  assert.ok(checkCommentSegment("// 鎖 viewers（invariant），只納入未匿名化者").length > 0);
  assert.ok(checkCommentSegment("// messages 本批平行批次在動，不加新 key").length > 0);
  assert.ok(checkCommentSegment("* 呼叫端切換待合併後補").length > 0);
  assert.ok(checkCommentSegment("// 清理步驟 mock 掉（非本批目標）").length > 0);
  assert.ok(checkCommentSegment("// 統一口徑留後續批次").length > 0);
  assert.ok(checkCommentSegment("// 接線由協調者加進 ci.yml").length > 0);
  // 執行期語意的本批/後續批次與（的確…）放行
  assert.deepEqual(checkCommentSegment("// 本批合併的小時區段數"), []);
  assert.deepEqual(checkCommentSegment("// 分類本批頻道：同步執行"), []);
  assert.deepEqual(checkCommentSegment("// 查出本批已接受區段"), []);
  assert.deepEqual(checkCommentSegment("// 後續批次有新變動會再設 dirty"), []);
  assert.deepEqual(checkCommentSegment("// （的確如此）"), []);
});

test("行註解內的 /* 不翻轉區塊狀態，根目錄設定檔也掃", () => {
  const src = ["// pathname 維持 /**（收緊會重演", "const hosts = { EU: 1 };"].join("\n");
  assert.deepEqual(findViolations("frontend/image-hosts.js", src), []);
  assert.ok(findViolations(".gitignore", "# 產物（AEN #43）").length > 0);
  assert.ok(findViolations(".git-blame-ignore-revs", "# UC 全 repo 格式化").length > 0);
  // shell 的 set -- 不是 SQL 註解
  assert.deepEqual(findViolations("deploy/x.sh", 'set -- "$S3"'), []);
  // 半形括號殘片與緊鄰右括號的區塊註解
  assert.ok(checkCommentSegment("/** (1：唯一開關) */").length > 0);
  assert.ok(findViolations("a.ts", "foo()/* ZQ */").length > 0);
  assert.ok(findViolations("a.ts", "const q = `SELECT 1 --TR`;").length > 0);
});
