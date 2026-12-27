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
