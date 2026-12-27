#!/usr/bin/env node
/**
 * 註解票號守衛：審查票號與階段代號寫在 commit/PR，不寫進註解。
 * 註解只說明現行行為與理由（必須如何、否則會怎樣），不寫沿革。
 *
 * 掃描範圍：backend/frontend/extension/scripts/tools/.github/deploy
 * 與根目錄設定檔。明確票號型態（第 N 輪審查、review-rN、rescore、
 * Round N review、SEC-n 類、Story/Epic 編號）掃全文，含字串與
 * 測試名稱；裸代號只掃
 * 註解段（行首 //、#、區塊 *、JSX、SQL --、行尾註解）；多行
 * 區塊註解的首行與內部行、SQL 行尾註解（不限語言）都掃。
 * 排除：已套用的 migration.sql（改了 checksum 不符）、
 * 產生的 openapi-types.ts。deploy_entry.sh 納入檢查（改註解
 * 會改 sha256，需人工重裝才與 repo 版一致，見 deploy README
 * 的版本比對段）。
 * openapi.yaml 是合約文件，整檔掃描（description 也不得帶票號）。
 *
 * 裸代號規則：階段代號已用盡幾乎所有兩字母組合與 A 開頭三字母，
 * 因此兩字母大寫 token 一律禁止、正當縮寫逐個列入 allowlist；
 * A 開頭三字母同理。新增正當縮寫時加進 allowlist 並確認它沒有
 * 被當票號用過。字母+數字子代號（H2、M6 類）同樣禁止，
 * 快取層級等正當用法列 allowlist。
 *
 * 殘片規則另擋刪代號留下的殘句：連續標點、標點貼右括號、
 * 段首標點/編號標籤、少主詞的「起…」、半截代號、空泛括號、
 * 「、+」與「(的」缺主詞、括號內只剩 invariant、過期批次敘述、
 * 空括號、半形「(:」、標題殘片（-：/──：/空標題）、孤立數字
 * （與4 的、9 指出、段尾 (1)）、commit hash、註解標記黏字，
 * 以及代號被刪留下的多餘空格（中文間、全形標點後、括號內側）。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// 明確票號型態：全文掃描（含字串、測試名稱、JSON/SQL 內容）。
const EXPLICIT_PATTERNS = [
  /第 ?\d ?輪(?:審查|辯論|代號)/,
  /第 ?\d ?輪(?=[：加已])/,
  /review-r\d/,
  /rescore/,
  /Round \d+ review/i,
  /\b(?:SEC|TYP|DOC|ERR|ARC|PERF|TEST|QUAL|QUA|MEM)-\d+\b/,
  /\b(?:Story|Epic) \d/,
];

// 兩字母正當縮寫（其餘兩字母大寫 token 視為階段代號）。
const ALLOW_TWO_LETTER = new Set([
  "DB",
  "CI",
  "GA",
  "ID",
  "IP",
  "IO",
  "JS",
  "TS",
  "UI",
  "TZ",
  "TW",
  "MM",
  "DD",
  "OK",
  "OR",
  "IN",
  "PR",
  "OS",
  "VM",
  "FK",
  "PG",
  "GC",
  "MB",
  "AA",
  "IS",
  "CR",
  "LF",
  "AT",
]);

// A 開頭三字母正當縮寫（其餘 A 開頭三字母視為階段代號）。
const ALLOW_A_THREE = new Set([
  "API",
  "ALS",
  "ADD",
  "AST",
  "ASC",
  "AND",
  "ALL",
  "ANY",
  "AVG",
  "AES",
  "APP",
  "AWS",
]);

// 字母+數字正當用法：快取層級、JS 引擎、控制字元、重新整理鍵。
const ALLOW_LETTER_DIGIT = new Set(["L1", "L2", "V8", "C0", "C1", "F5"]);

// CODE-數字正當技術名詞。
const ALLOW_CODE_DASH = new Set([
  "UTF-16",
  "UTF-8",
  "SHA-256",
  "SHA-1",
  "AES-256",
  "UTC-5",
  "UTC-3",
  "ISO-8601",
]);

// SQL 片語先剝除，避免 DO/IS/BY/ON 等關鍵字被當裸代號。
const SQL_PHRASES =
  /\b(?:DO UPDATE|DO NOTHING|IS NOT NULL|IS NOT|IS NULL|ORDER BY|GROUP BY|ON CONFLICT|ON DELETE|ON UPDATE|DISTINCT ON|FOR NO KEY UPDATE|FOR SHARE|FOR UPDATE|LEFT JOIN|INNER JOIN|FULL OUTER JOIN)\b/g;

const RESIDUE_PATTERNS = [
  /（）/, // 空全形括號
  /[（(][，。：；、]/, // 開括號後直接標點（括號內只剩標點）
  /[，。：；、][，。：；、]/, // 連續全形標點（代號被刪後標點相撞）
  /[，：；、]\/?[）)]/, // 標點（或標點加斜線）緊貼右括號；「。）」與路徑「dist/）」不擋
  /（\d+）：/, // （4）：式殘留標籤
  /[（(]\d[：；]/, // （2：/(1：式殘留標籤
  /（\d）。/, // （5）。式殘留標籤
  /[，。；、]\d{1,2}：/, // 。9：/；1：式編號標籤（代號被刪只剩編號）
  /（(?:原則|語意|慣例|先例|理由|比例|定案|行為|辯論|順序|拆分|新增|交接|查證)）/, // 空泛括號（原本是「（代號 原則）」類註記）
  /[、，]\+\s/, // 、+ 殘句（原本是「、代號 + …」）
  /[（(]的(?!確)/, // 括號開頭缺主詞的「的」（（的確…）放行）
  /[（(]invariant[，）)]/, // 括號內只剩 invariant（原本是「（代號 invariant）」）
  // 過期批次敘述（執行期語意的本批合併/本批頻道/後續批次有…放行）
  /平行批次|待合併後|正被平行|非本批目標|留後續批次/,
  /本批(?:逐字|已集中|只測|測現行|平行)/,
  /[由若]協調者/, // 流程角色敘述（接線/加依賴的責任歸屬不是現行行為）
  /辯論/, // 流程敘述（理由寫現行行為，不寫討論過程）
  /^\s*(?:\/\/)?\s*\.{3}\s*[（(]/, // 佔位殘行（// ... (保留 … methods)）
  /\bL[12]：/, // L1：/L2：式殘留標籤（快取層級寫法不帶全形冒號）
  /[（(]:\d+/, // （:633 式行號引用
  /\b[\w.-]+\.(?:ts|tsx|js|mjs|cjs):\d+\b/, // 檔名.ts:123 行號引用
  /\br\d-(?![A-Za-z0-9])/, // r5- 式半截代號（r1 這種 token 名稱不擋）
  // 少主詞的「起…」（原為「代號起」）：標點或破折號後直接接起，
  // 或「自起」；起點/起始/起算/起訖/起日等正當詞與「自…起」
  // 「從…起」「日期起」不擋。
  /[（；。：，、]起(?![點始算訖日迄初動因碼])/,
  /——\s*起(?![點始算訖日迄初動因碼])/,
  /自起(?![點始算訖日迄初動因碼])/,
];

// 空格與段首殘片跑原始 segment，不跑剝除後的 text：剝除會把
// SQL 片語、37KB、locale 換成空格，（gzip KB）會變（ ）誤報。
const RAW_RESIDUE_PATTERNS = [
  /[\u4e00-\u9fff] [\u4e00-\u9fff]/, // 中文間單空格（代號被刪留下的空格）
  /[，。、：；／] [A-Za-z]/, // 全形標點後空格接英文
  /／ [\u4e00-\u9fff]/, // 全形斜線後空格接中文
  /（ | ）/, // 全形括號內側空格
  /—— [\u4e00-\u9fffA-Za-z]/, // 破折號後空格
  /（\s*$/, // 行尾開括號（括號內容被折到下一行，代號刪除後常留此形）
  // 以下新形狀跑原始 segment：剝除會把 (ORDER BY)/(37KB)/(de-DE)
  // 變成 ( )，跑剝除後文字會誤報空括號。
  /(?<![\w$>)\]?.])\(\s*\)(?!\s*=>)/, // 空括號（() => 與 identifier() 放行）
  /[（(]\s*:(?=\s|$)/, // (: 式殘片（(:id)/(::text) 放行）
  /(?:^|[\s*])[-─=]+：/, // -：/──：/==========：式標題殘片（- 說明：放行）
  /──\s+──/, // ──  ── 空標題
  /[與和及同見依由從或的]\d{1,2}\s/, // 與4 的式孤立數字（第3 章/圖3 說明放行）
  /(?<![\d.])\d{1,2}\s+(?:指出|順手修|invariant)/, // 9 指出/1 順手修/6 invariant 無主詞歸因
  /\s\(\d{1,2}\)[。.]?\s*$/, // 段尾 (1). 式孤立數字（優先級（10）加入/exit(1) 放行）
  // commit hash 殘留（migration 時間戳純數字、色碼 # 開頭、digest/uuid
  // 前後有 :@- 都放行）
  /(?<![#:@\w-])(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}(?![\w-])/,
  /^\s*(?:\*|\/\/)[\u4e00-\u9fff]/, // 註解標記黏中文（*說明、//說明）
  /\+\s{2,}\S/, // lock +  refresh 式雙空格（代號被刪留下）
  /\S\s{2,}──/, // guard  ── 式雙空格標題
];

const EXCLUDED = /migration\.sql$|openapi-types\.ts$|package-lock\.json$/;
const SCANNED_EXT = /\.(ts|tsx|js|mjs|cjs|yml|yaml|sh|prisma|css|sql|json)$/;
// 有 /* */ 區塊註解與 SQL -- 註解的檔案類型；其餘（shell/YAML/
// Dockerfile/ignore/env 範本）的 /* 與 -- 是 glob/選項，不是註解。
const BLOCK_COMMENT_EXT = /\.(?:ts|tsx|js|mjs|cjs|css|prisma|sql)$/;

// /* 是否為區塊註解開頭：前一字元須為行首/空白/括號等分隔符。
// 路徑 glob（/me/*、lists/*）與 regex 跳脫（\/\*）的 /* 前是
// 英數、. 或 \，不算註解開頭，避免字串內容翻轉區塊狀態。
function isBlockOpen(line, index) {
  // 引號內（字串/模板字面量）的 /* 是內容不是註解，如 `${origin}/*`。
  // 前方引號奇數且後方還有同引號收尾才算在字串內；落單引號
  // （模板收尾、regex 內的引號）不擋，否則真註解會漏抓。
  const unescaped = (i) => {
    let backslashes = 0;
    for (let j = i - 1; j >= 0 && line[j] === "\\"; j--) backslashes++;
    return backslashes % 2 === 0;
  };
  for (const quote of ['"', "`"]) {
    let count = 0;
    for (let i = 0; i < index; i++) {
      if (line[i] === quote && unescaped(i)) count++;
    }
    if (count % 2 === 1) {
      for (let i = index + 2; i < line.length; i++) {
        if (line[i] === quote && unescaped(i)) return false;
      }
    }
  }
  if (index === 0) return true;
  return /[\s{([;,=:})\]]/.test(line[index - 1]);
}

// 行註解 // 的起點（CSS 無此形式）；其後的 /* 是註解內容，
// 不是區塊開頭，不可翻轉多行狀態（如 // pathname 維持 /**）。
function lineCommentIndex(line, file) {
  if (file.endsWith(".css")) return -1;
  const match = line.match(/(?:^|[\s;,)}])\/\/(?!\/)/);
  return match ? match.index + match[0].length - 2 : -1;
}

/** 取出一行的註解段（可能多段）；回傳字串陣列。 */
export function commentSegments(line, file) {
  const trimmed = line.trimStart();
  const segments = [];
  // CSS 只有 /* */ 註解；行首 -- 是自訂屬性、# 是 id 選擇器，不是註解。
  const isCss = file.endsWith(".css");
  if (
    trimmed.startsWith("*") ||
    (!isCss && (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")))
  ) {
    segments.push(trimmed);
    return segments;
  }
  // 區塊/JSX 註解段：同行關閉取內文；未關閉（多行註解首行）
  // 取 /* 之後到行尾，後續行由 findViolations 的狀態追蹤續掃。
  const lineComment = lineCommentIndex(line, file);
  let cursor = 0;
  while (BLOCK_COMMENT_EXT.test(file)) {
    let open = line.indexOf("/*", cursor);
    while (
      open !== -1 &&
      (!isBlockOpen(line, open) || (lineComment !== -1 && lineComment < open))
    ) {
      open = line.indexOf("/*", open + 2);
    }
    if (open === -1) break;
    const close = line.indexOf("*/", open + 2);
    if (close === -1) {
      segments.push(line.slice(open + 2));
      break;
    }
    segments.push(line.slice(open + 2, close));
    cursor = close + 2;
  }
  // 行尾 // 註解：前面須有空白或 ;,)} 且不是 URL（CSS 無此註解形式）
  const slash = isCss ? null : line.match(/(?:^|[\s;,)}])\/\/(?!\/)\s?(.*)$/);
  if (slash && !line.slice(0, slash.index).includes("://")) {
    segments.push(slash[1]);
  }
  // 行尾 # 註解（shell/YAML/env 範本）
  if (/\.(sh|yml|yaml)$/.test(file) || file.endsWith(".example")) {
    const hash = line.match(/\s#\s(.*)$/);
    if (hash) segments.push(hash[1]);
  }
  // SQL 模板內的 -- 註解段（不限語言、空白可有可無；只掃有
  // SQL 的檔案類型，shell 的 set -- 與遞減 i-- 不命中）
  // CSS 的 -- 是自訂屬性不是註解，排除。
  const dash = !isCss && BLOCK_COMMENT_EXT.test(file) ? line.match(/(?:^|\s)--\s?(.*)$/) : null;
  if (dash) {
    segments.push(dash[1]);
  }
  return segments;
}

/** 檢查單一註解段，回傳違規理由陣列。file 供排除 shell 的 case 樣式。 */
export function checkCommentSegment(segment, file = "") {
  const reasons = [];
  // 日期時間格式字串（HH:mm:ss）不是代號，先剝除。
  // KB 只在大小單位片語（gzip KB、數字+KB）放行，裸 KB 仍視為代號。
  const text = segment
    .replace(SQL_PHRASES, " ")
    .replace(/\bHH:(?:mm|MM):(?:ss|SS)\b/g, " ")
    .replace(/\bgzip KB\b/g, " ")
    .replace(/\d+(?:\.\d+)?\s?KB\b/g, " ")
    .replace(/\b[a-z]{2}-[A-Z]{2}\b/g, " "); // locale 代碼（de-DE）
  for (const match of text.matchAll(/(?<![A-Za-z0-9_%])([A-Z]{2})(?![A-Za-z0-9_])/g)) {
    if (!ALLOW_TWO_LETTER.has(match[1])) reasons.push(`階段代號 ${match[1]}`);
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_])(A[A-Z]{2})(?![A-Za-z0-9_])/g)) {
    if (!ALLOW_A_THREE.has(match[1])) reasons.push(`階段代號 ${match[1]}`);
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_])([A-Z]\d+)(?![A-Za-z0-9_])/g)) {
    if (!ALLOW_LETTER_DIGIT.has(match[1]) && !/^P\d{4}$/.test(match[1]))
      reasons.push(`子代號 ${match[1]}`);
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_])([A-Z]{2,}-\d+)\b/g)) {
    if (!ALLOW_CODE_DASH.has(match[1]) && !/^CVE-\d+$/.test(match[1]))
      reasons.push(`票號 ${match[1]}`);
  }
  // 單字母-數字子代號（C-1 類）；左邊界擋 UTF-8/SHA-256 的尾段，
  // N 是數學變數（往回 N-1 天）放行。
  for (const match of text.matchAll(/(?<![A-Za-z0-9_-])([A-Z])-\d+\b/g)) {
    if (match[1] !== "N") reasons.push(`子代號 ${match[0]}`);
  }
  for (const match of text.matchAll(/(?<![\w#])#(\d{1,3})\b/g)) {
    reasons.push(`票號 #${match[1]}`);
  }
  if (/\bStage [A-Z]\b/.test(text) || /\bstage [A-Z]\b/.test(text)) {
    reasons.push("Stage 代號");
  }
  for (const pattern of RESIDUE_PATTERNS) {
    if (pattern.test(text)) reasons.push(`殘片 ${pattern.source}`);
  }
  for (const pattern of RAW_RESIDUE_PATTERNS) {
    if (pattern.test(segment)) reasons.push(`殘片 ${pattern.source}`);
  }
  // 區塊註解標記黏英文（*raw SQL）；shell case 樣式 *foo) 與
  // .gitignore glob *backup*.json 不是註解，只查有區塊註解的檔案類型
  if (BLOCK_COMMENT_EXT.test(file) && /^\s*\*[A-Za-z]/.test(segment)) {
    reasons.push("殘片 註解標記黏字");
  }
  // 註解開頭的 /代號 殘片（如 /SO：），排除 /api/ 路徑
  if (/^\s*(?:\/\/|#|\*|--)?\s*\/[A-Z]{1,3}[/：]/.test(segment)) {
    reasons.push("殘片 /代號");
  }
  // 段首殘片：剝除註解標記後以標點/右括號/編號標籤/少主詞的
  // 「起」開頭。半形 ) 不擋（shell 的 *) 與註解掉的 ); 是正當寫法）。
  const head = segment.replace(/^\s*(?:\/\*+|\/\/|#|--|\*+)?\s*/, "");
  if (/^[，。：；、）]/.test(head)) reasons.push("殘片 段首標點");
  if (/^\d{1,2}(?: \+)?：/.test(head)) reasons.push("殘片 段首編號標籤");
  if (/^起(?![點始算訖日迄初動因碼])/.test(head)) reasons.push("殘片 段首起");
  return reasons;
}

/** 檢查單一檔案內容，回傳 {line, text, reasons} 陣列。 */
export function findViolations(file, content) {
  const violations = [];
  const isOpenApi = file.endsWith("openapi.yaml");
  const isJson = file.endsWith(".json");
  const trackBlock = BLOCK_COMMENT_EXT.test(file);
  let inBlock = false;
  const opensUnclosedBlock = (text) => {
    const lineComment = lineCommentIndex(text, file);
    let open = text.lastIndexOf("/*");
    while (
      open !== -1 &&
      (!isBlockOpen(text, open) || (lineComment !== -1 && lineComment < open))
    ) {
      open = text.lastIndexOf("/*", open - 1);
    }
    return open !== -1 && text.indexOf("*/", open + 2) === -1;
  };
  content.split("\n").forEach((line, index) => {
    const reasons = [];
    if (EXPLICIT_PATTERNS.some((pattern) => pattern.test(line))) {
      reasons.push("明確票號型態");
    }
    if (!isJson) {
      let segments;
      if (isOpenApi) {
        segments = [line];
      } else if (inBlock) {
        // 多行區塊註解內部行整行都是註解；關閉後餘段照常擷取，
        // 餘段若再開未關閉區塊，狀態續留。
        const close = line.indexOf("*/");
        if (close === -1) {
          segments = [line];
        } else {
          const rest = line.slice(close + 2);
          segments = [line.slice(0, close), ...commentSegments(rest, file)];
          inBlock = trackBlock && opensUnclosedBlock(rest);
        }
      } else {
        segments = commentSegments(line, file);
        if (trackBlock && opensUnclosedBlock(line)) inBlock = true;
      }
      for (const segment of segments) {
        reasons.push(...checkCommentSegment(segment, file));
      }
    }
    if (reasons.length > 0) {
      violations.push({
        line: index + 1,
        text: line.trim().slice(0, 100),
        reasons: [...new Set(reasons)],
      });
    }
  });
  return violations;
}

function main() {
  const files = execFileSync("git", ["ls-files"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .filter((f) => !EXCLUDED.test(f))
    .filter(
      (f) =>
        SCANNED_EXT.test(f) ||
        f === "Dockerfile" ||
        /(^|\/)\.(dockerignore|gitignore|git-blame-ignore-revs|prettierignore)$/.test(f) ||
        f.endsWith(".example")
    );

  const violations = [];
  for (const file of files) {
    // 守衛與其測試含型態範例，不掃自己
    if (file === "scripts/check-comment-tickets.mjs") continue;
    if (file === "scripts/check-comment-tickets.test.mjs") continue;
    for (const v of findViolations(file, readFileSync(file, "utf8"))) {
      violations.push(`${file}:${v.line}: [${v.reasons.join(", ")}] ${v.text}`);
    }
  }

  if (violations.length > 0) {
    console.error("註解含審查票號/階段代號，請改寫為現行行為與理由（票號寫 commit/PR）：");
    for (const violation of violations) console.error(`  ${violation}`);
    process.exit(1);
  }
  console.log(`comment ticket check ok (${files.length} files)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
