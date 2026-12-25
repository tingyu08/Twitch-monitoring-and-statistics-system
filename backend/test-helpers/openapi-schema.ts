import fs from "fs";
import path from "path";

/**
 * 第 6 輪審查 WD（TEST-7）：用 docs/technical/api/openapi.yaml 的同一份
 * schema 驗證後端實際回應，後端改欄位名/刪欄位/改型別時測試要紅。
 *
 * backend 沒有 yaml/ajv 直接依賴（package.json 由協調者管、本批不動），
 * 且 transitive 的 js-yaml 不保證 CI 後端 workspace 存在，所以這裡手寫
 * YAML 子集 parser + JSON Schema 子集 validator。紀律：遇到不認得的
 * 語法、重複 key、未知 schema 關鍵字一律 throw，不默默跳過——openapi.yaml
 * 曾有 7 處重複 `parameters:` key 讓它根本不是合法 YAML（WD 已修），
 * parser 的重複 key 檢查就是防線。日後若協調者加 `yaml` devDependency，
 * 可把 parseYaml 換掉、validator 不變。
 */

export type YamlValue =
  string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

interface Line {
  indent: number;
  text: string;
  no: number;
}

function toLines(src: string): Line[] {
  const lines: Line[] = [];
  src.split("\n").forEach((raw, idx) => {
    if (raw.includes("\t")) throw new Error(`openapi.yaml:${idx + 1} 含 tab，不支援`);
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    const indent = raw.length - raw.trimStart().length;
    lines.push({ indent, text: raw.slice(indent), no: idx + 1 });
  });
  return lines;
}

/** 去掉行尾註解（` #` 之後），引號內的 # 不算。 */
function stripComment(text: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || text[i - 1] === " ")) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text;
}

function parseScalar(raw: string, no: number): YamlValue {
  const text = stripComment(raw).trim();
  if (text === "" || text === "~" || text === "null") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (/^-?\d+\.\d+$/.test(text)) return Number(text);
  if (text.startsWith('"')) {
    if (!text.endsWith('"') || text.length < 2)
      throw new Error(`openapi.yaml:${no} 雙引號字串未閉合: ${raw}`);
    return JSON.parse(text) as string;
  }
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2)
      throw new Error(`openapi.yaml:${no} 單引號字串未閉合: ${raw}`);
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.startsWith("{") || text.startsWith("[")) return parseFlow(text, no);
  if (/^[|>][+-]?$/.test(text)) throw new Error(`openapi.yaml:${no} block scalar 位置不支援`);
  return text;
}

/** flow mapping/sequence：{ type: integer, enum: [a, b] }、[a, b]、[]、{}。 */
function parseFlow(text: string, no: number): YamlValue {
  let pos = 0;
  const fail = (msg: string): never => {
    throw new Error(`openapi.yaml:${no} flow 語法錯誤 ${msg}: ${text}`);
  };
  const skipWs = () => {
    while (pos < text.length && text[pos] === " ") pos++;
  };
  function parseValue(): YamlValue {
    skipWs();
    const ch = text[pos];
    if (ch === "{") return parseMap();
    if (ch === "[") return parseSeq();
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let end = pos + 1;
      while (end < text.length && text[end] !== quote) {
        if (quote === '"' && text[end] === "\\") end++;
        end++;
      }
      if (end >= text.length) fail("引號未閉合");
      const raw = text.slice(pos, end + 1);
      pos = end + 1;
      return parseScalar(raw, no);
    }
    let end = pos;
    while (end < text.length && !",}]".includes(text[end])) end++;
    const raw = text.slice(pos, end).trim();
    pos = end;
    if (raw === "") fail("空值");
    return parseScalar(raw, no);
  }
  function parseMap(): { [key: string]: YamlValue } {
    const obj: { [key: string]: YamlValue } = {};
    pos++; // {
    skipWs();
    if (text[pos] === "}") {
      pos++;
      return obj;
    }
    for (;;) {
      skipWs();
      let end = pos;
      while (end < text.length && text[end] !== ":") end++;
      if (end >= text.length) fail("mapping 缺冒號");
      const key = text
        .slice(pos, end)
        .trim()
        .replace(/^["']|["']$/g, "");
      pos = end + 1;
      if (key in obj) fail(`重複 key ${key}`);
      obj[key] = parseValue();
      skipWs();
      if (text[pos] === ",") {
        pos++;
        continue;
      }
      if (text[pos] === "}") {
        pos++;
        return obj;
      }
      fail("mapping 未正確結束");
    }
  }
  function parseSeq(): YamlValue[] {
    const arr: YamlValue[] = [];
    pos++; // [
    skipWs();
    if (text[pos] === "]") {
      pos++;
      return arr;
    }
    for (;;) {
      arr.push(parseValue());
      skipWs();
      if (text[pos] === ",") {
        pos++;
        continue;
      }
      if (text[pos] === "]") {
        pos++;
        return arr;
      }
      fail("sequence 未正確結束");
    }
  }
  const value = parseValue();
  skipWs();
  if (pos !== text.length) fail("尾端多餘字元");
  return value;
}

/** 切 `key: value` / `key:`；key 可為引號字串。回 null 表示不是 mapping 行。 */
function splitKey(text: string): { key: string; rest: string } | null {
  const clean = stripComment(text);
  const quoted = clean.match(/^("(?:[^"\\]|\\.)*"|'[^']*')\s*:(?:\s+(.*))?$/);
  if (quoted) {
    return {
      key: String(parseScalar(quoted[1], 0)),
      rest: quoted[2] ?? "",
    };
  }
  const m = clean.match(/^([^:\s][^:]*?):(?:\s+(.*))?$/);
  if (!m) return null;
  return { key: m[1].trim(), rest: m[2] ?? "" };
}

class Parser {
  private pos = 0;
  constructor(private lines: Line[]) {}

  parse(): YamlValue {
    const value = this.parseBlock(this.lines[0]?.indent ?? 0);
    if (this.pos < this.lines.length) {
      throw new Error(`openapi.yaml:${this.lines[this.pos].no} 無法解析的行`);
    }
    return value;
  }

  private peek(): Line | undefined {
    return this.lines[this.pos];
  }

  private parseBlock(indent: number): YamlValue {
    const line = this.peek();
    if (!line || line.indent < indent) return null;
    if (line.text === "-" || line.text.startsWith("- ")) return this.parseSeq(indent);
    if (splitKey(line.text)) return this.parseMap(indent);
    // 純量單行
    this.pos++;
    return parseScalar(line.text, line.no);
  }

  private parseSeq(indent: number): YamlValue[] {
    const arr: YamlValue[] = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent !== indent || !(line.text === "-" || line.text.startsWith("- ")))
        return arr;
      const itemText = line.text === "-" ? "" : line.text.slice(2);
      const itemIndent = indent + 2;
      if (itemText === "") {
        this.pos++;
        arr.push(this.parseBlock(itemIndent));
        continue;
      }
      // `- key: value`：把本行改寫成 itemIndent 的 mapping 首行續解析
      this.lines[this.pos] = { indent: itemIndent, text: itemText, no: line.no };
      arr.push(this.parseBlock(itemIndent));
    }
  }

  private parseMap(indent: number): { [key: string]: YamlValue } {
    const obj: { [key: string]: YamlValue } = {};
    for (;;) {
      const line = this.peek();
      if (!line || line.indent !== indent) return obj;
      const kv = splitKey(line.text);
      if (!kv) return obj;
      if (kv.key in obj) {
        throw new Error(`openapi.yaml:${line.no} 重複 key "${kv.key}"（不合法 YAML）`);
      }
      this.pos++;
      if (kv.rest === "|" || kv.rest === ">" || kv.rest === "|-" || kv.rest === ">-") {
        // block scalar：吃掉所有更深縮排的行當字串
        const parts: string[] = [];
        for (;;) {
          const blockLine = this.peek();
          if (!blockLine || blockLine.indent <= indent) break;
          parts.push(blockLine.text);
          this.pos++;
        }
        obj[kv.key] = parts.join("\n");
        continue;
      }
      if (kv.rest !== "") {
        obj[kv.key] = parseScalar(kv.rest, line.no);
        continue;
      }
      const next = this.peek();
      if (!next || next.indent < indent) {
        obj[kv.key] = null;
        continue;
      }
      if (next.indent === indent && (next.text === "-" || next.text.startsWith("- "))) {
        // YAML 允許 sequence 與 key 同縮排
        obj[kv.key] = this.parseSeq(indent);
        continue;
      }
      if (next.indent <= indent) {
        obj[kv.key] = null;
        continue;
      }
      obj[kv.key] = this.parseBlock(next.indent);
    }
  }
}

export function parseYaml(src: string): YamlValue {
  return new Parser(toLines(src)).parse();
}

// ---------------------------------------------------------------------------
// OpenAPI schema 驗證
// ---------------------------------------------------------------------------

export interface OpenApiDoc {
  paths: Record<string, Record<string, YamlValue>>;
  schemas: Record<string, YamlValue>;
  /** 第 6 輪審查 YJ：components/responses 共用錯誤回應。 */
  responses: Record<string, YamlValue>;
}

let cachedDoc: OpenApiDoc | null = null;

export function loadOpenApi(): OpenApiDoc {
  if (cachedDoc) return cachedDoc;
  const file = path.resolve(__dirname, "../../docs/technical/api/openapi.yaml");
  const doc = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, YamlValue>;
  const components = doc.components as Record<string, YamlValue>;
  // YJ：共用 responses 是錯誤回應的唯一合法形狀（特殊 inline 除外），
  // 缺席代表文件被改壞，直接 throw 不給 {} 假綠。
  if (!components.responses || typeof components.responses !== "object") {
    throw new Error("openapi.yaml 缺少 components/responses（YJ 共用錯誤回應）");
  }
  cachedDoc = {
    paths: doc.paths as OpenApiDoc["paths"],
    schemas: components.schemas as Record<string, YamlValue>,
    responses: components.responses as Record<string, YamlValue>,
  };
  return cachedDoc;
}

/**
 * YJ：解析 response 層 $ref（只允許 #/components/responses/<name>）。
 * OpenAPI 3.0 的 $ref sibling 會被工具忽略，寫了等於假文件化，一律
 * throw；元件本身再 $ref（鏈式）也 throw，形狀必須攤平在元件內。
 * 用 `in` 判斷而非 typeof：未加引號的 `$ref: #/...` 會被 YAML 註解
 * 吃成 null，typeof 判斷會漏掉。
 */
export function resolveResponseRef(
  doc: OpenApiDoc,
  response: Record<string, YamlValue>,
  at: string
): Record<string, YamlValue> {
  if (!("$ref" in response)) return response;
  const siblings = Object.keys(response).filter((key) => key !== "$ref");
  if (siblings.length > 0) {
    throw new Error(
      `openapi.yaml ${at} $ref 有 sibling 欄位 ${siblings.join(",")}（3.0 會被忽略，專屬說明改寫 operation description）`
    );
  }
  const ref = response.$ref;
  const match = typeof ref === "string" ? ref.match(/^#\/components\/responses\/(\w+)$/) : null;
  if (!match) throw new Error(`openapi.yaml ${at} 不支援的 response $ref "${String(ref)}"`);
  const target = doc.responses[match[1]] as Record<string, YamlValue> | undefined;
  if (!target) throw new Error(`openapi.yaml ${at} $ref 指向不存在的 responses/${match[1]}`);
  if ("$ref" in target) {
    throw new Error(`openapi.yaml components/responses/${match[1]} 不可再 $ref（形狀須攤平）`);
  }
  return target;
}

/** 取某 operation 某 status 的回應 schema；文件沒寫就 throw（不假綠）。 */
export function responseSchema(
  doc: OpenApiDoc,
  method: string,
  pathName: string,
  status: number
): Record<string, YamlValue> {
  const op = doc.paths[pathName]?.[method] as Record<string, YamlValue> | undefined;
  if (!op) throw new Error(`openapi.yaml 沒有 ${method.toUpperCase()} ${pathName}`);
  const responses = op.responses as Record<string, YamlValue> | undefined;
  const rawResponse = responses?.[String(status)] as Record<string, YamlValue> | undefined;
  if (!rawResponse) throw new Error(`openapi.yaml ${method} ${pathName} 沒有 ${status} 回應`);
  const response = resolveResponseRef(doc, rawResponse, `${method} ${pathName} ${status}`);
  const content = response.content as Record<string, YamlValue> | undefined;
  const json = content?.["application/json"] as Record<string, YamlValue> | undefined;
  const schema = json?.schema as Record<string, YamlValue> | undefined;
  if (!schema) {
    throw new Error(
      `openapi.yaml ${method} ${pathName} ${status} 沒有 application/json schema（先補文件再驗）`
    );
  }
  return schema;
}

const KNOWN_KEYWORDS = new Set([
  "$ref",
  "type",
  "properties",
  "required",
  "items",
  "enum",
  "nullable",
  "additionalProperties",
  "allOf",
  "oneOf",
  "anyOf",
  // 文件性/驗證範圍外關鍵字（不影響形狀判斷，明確列出才放行）
  "description",
  "example",
  "examples",
  "format",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "default",
  "deprecated",
  "title",
]);

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function checkType(expected: string, value: unknown): boolean {
  switch (expected) {
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    default:
      throw new Error(`openapi schema 未知 type "${expected}"`);
  }
}

/**
 * 驗證回應形狀。嚴格模式：有 properties 的 object 出現未文件化欄位即
 * 失敗（抓改名的新名）；刪欄位/改名後的舊名由 required 抓。受測 schema
 * 應逐層補 required，兩者一起才完整（WD 共識：required 為主、嚴格為輔）。
 * 回傳錯誤清單，空陣列 = 通過。
 */
export function validateAgainstSchema(
  doc: OpenApiDoc,
  schema: Record<string, YamlValue>,
  value: unknown,
  at = "$"
): string[] {
  const errors: string[] = [];
  assertKnownKeywords(schema, at);

  const ref = schema.$ref;
  if (typeof ref === "string") {
    const name = ref.replace("#/components/schemas/", "");
    if (name === ref) throw new Error(`openapi schema ${at} 不支援的 $ref "${ref}"`);
    const target = doc.schemas[name];
    if (!target) throw new Error(`openapi schema ${at} $ref 指向不存在的 ${name}`);
    return validateAgainstSchema(doc, target as Record<string, YamlValue>, value, at);
  }

  // WQ：nullable 必須先於 allOf/oneOf 判斷，否則 nullable+allOf
  // （ChannelDetailResponse 等）遇 null 會被子 schema 誤報。
  if (value === null || value === undefined) {
    return validateNullValue(schema, value, at);
  }

  errors.push(...validateComposite(doc, schema, value, at));

  if (Array.isArray(schema.enum) && !schema.enum.includes(value as YamlValue)) {
    errors.push(`${at}: 值 ${JSON.stringify(value)} 不在 enum ${JSON.stringify(schema.enum)}`);
  }

  const type = schema.type;
  if (typeof type === "string" && !checkType(type, value)) {
    errors.push(`${at}: 型別應為 ${type}，實際 ${typeOf(value)}（${JSON.stringify(value)}）`);
    return errors;
  }

  if (Array.isArray(value) && schema.items) {
    const items = schema.items as Record<string, YamlValue>;
    value.forEach((item, i) => {
      errors.push(...validateAgainstSchema(doc, items, item, `${at}[${i}]`));
    });
  }

  const properties = schema.properties as Record<string, YamlValue> | undefined;
  if (typeof value === "object" && !Array.isArray(value)) {
    if (properties) {
      errors.push(...validateObjectProperties(doc, schema, properties, value, at));
    } else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
      // WQ：只有 additionalProperties、沒有 properties 的物件先前完全
      // 不驗（ConsentSettings 的 consentVersion 漂移因此驗不出來）。
      errors.push(...validateObjectProperties(doc, schema, {}, value, at));
    }
  }

  return errors;
}

function validateNullValue(
  schema: Record<string, YamlValue>,
  value: null | undefined,
  at: string
): string[] {
  if (schema.nullable === true) return [];
  const constrained = ["type", "properties", "allOf", "oneOf", "anyOf"].some(
    (key) => schema[key] !== undefined
  );
  return constrained ? [`${at}: 值為 ${value === null ? "null" : "undefined"}，schema 不允許`] : [];
}

function assertKnownKeywords(schema: Record<string, YamlValue>, at: string): void {
  for (const key of Object.keys(schema)) {
    if (!KNOWN_KEYWORDS.has(key)) {
      throw new Error(`openapi schema ${at} 有未知關鍵字 "${key}"（先擴充 validator 再用）`);
    }
  }
}

function validateComposite(
  doc: OpenApiDoc,
  schema: Record<string, YamlValue>,
  value: unknown,
  at: string
): string[] {
  const errors: string[] = [];
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      errors.push(...validateAgainstSchema(doc, sub as Record<string, YamlValue>, value, at));
    }
  }
  const union = (schema.oneOf ?? schema.anyOf) as YamlValue[] | undefined;
  if (Array.isArray(union)) {
    const ok = union.some(
      (sub) => validateAgainstSchema(doc, sub as Record<string, YamlValue>, value, at).length === 0
    );
    if (!ok) errors.push(`${at}: 不符合 oneOf/anyOf 任一分支`);
  }
  return errors;
}

function validateObjectProperties(
  doc: OpenApiDoc,
  schema: Record<string, YamlValue>,
  properties: Record<string, YamlValue>,
  value: object,
  at: string
): string[] {
  const errors: string[] = [];
  const record = value as Record<string, unknown>;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  for (const field of required) {
    if (!(field in record) || record[field] === undefined) {
      errors.push(`${at}.${field}: required 欄位缺失`);
    }
  }
  const additional = schema.additionalProperties;
  for (const [field, fieldValue] of Object.entries(record)) {
    const fieldSchema = properties[field] as Record<string, YamlValue> | undefined;
    if (fieldSchema) {
      errors.push(...validateAgainstSchema(doc, fieldSchema, fieldValue, `${at}.${field}`));
    } else if (additional === true) {
      continue;
    } else if (additional && typeof additional === "object") {
      errors.push(
        ...validateAgainstSchema(
          doc,
          additional as Record<string, YamlValue>,
          fieldValue,
          `${at}.${field}`
        )
      );
    } else {
      errors.push(`${at}.${field}: 未文件化欄位（改名或文件漏寫，先決定文件化或停止回傳）`);
    }
  }
  return errors;
}

/** 便利包裝：驗某 operation 回應，不通過 throw 帶完整錯誤清單。 */
export function expectResponseMatchesSchema(
  doc: OpenApiDoc,
  method: string,
  pathName: string,
  status: number,
  body: unknown
): void {
  const schema = responseSchema(doc, method, pathName, status);
  const errors = validateAgainstSchema(doc, schema, body);
  if (errors.length > 0) {
    throw new Error(
      `${method.toUpperCase()} ${pathName} ${status} 回應不符合 openapi schema:\n  ${errors.join("\n  ")}`
    );
  }
}
