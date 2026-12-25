/**
 * 第 6 輪審查 YJ：OpenAPI 錯誤回應靜態稽核（純函式，吃 OpenApiDoc）。
 *
 * YE 後仍有 71 個已文件化 4xx/5xx 無 body schema（產生型別
 * content?: never，宣稱無 body 與實際不符）。YJ 根治：錯誤回應一律
 * $ref 到 components/responses 共用元件（狀態碼對應表如下），只有
 * 形狀非單一 Error 的明列特殊 inline（health 503、perf health 503、
 * reset 403、revenue export 400 的 Error/suggestion anyOf（ZO）；
 * YV 再加 token 管理
 * 404 AdminErrorResponse（400 兩形狀 anyOf 已於 ZI 隨不可達 handler
 * 備援分支刪除而改 $ref BadRequest），inline 共 6 處，
 * 並補 BadGateway 502 元件供 games/search）。500 不建
 * InternalError 元件：admin {success,error,code}、health/detailed
 * {status,timestamp,...}、revenue PDF suggestion 形狀不一致，硬套
 * Error 會寫錯合約；日後有人文件化 500，本稽核會因對照表無 500 紅，
 * 逼他先決定形狀。專屬錯誤說明（code/條件）寫在 operation
 * description 的「錯誤回應：」段，本稽核鎖段內狀態碼與文件化一致。
 *
 * 純函式設計供合成文件變異測試：數量下限與元件集合恰 13 只在真文件
 * 測試斷言，不進本函式，否則小型合成文件永遠紅、變異失去意義。
 */
import type { OpenApiDoc, YamlValue } from "./openapi-schema";

/** 狀態碼 -> 共用 response 元件名。新增狀態碼先建元件再加此表。 */
export const ERROR_RESPONSE_COMPONENTS: Record<string, string> = {
  "400": "BadRequest",
  "401": "Unauthorized",
  "403": "Forbidden",
  "404": "NotFound",
  "409": "Conflict",
  "410": "Gone",
  "413": "PayloadTooLarge",
  "415": "UnsupportedMediaType",
  "429": "RateLimited",
  "502": "BadGateway",
  "503": "ServiceUnavailable",
  "504": "GatewayTimeout",
  "507": "InsufficientStorage",
};

const METHODS = ["get", "post", "put", "patch", "delete"];
/** 真無 body 的成功/轉址狀態碼，其餘回應必須有 content。 */
const NO_CONTENT_STATUSES = new Set(["204", "302", "307"]);

export interface ErrorResponseEntry {
  method: string;
  pathName: string;
  status: string;
  /** $ref 指向的元件名；inline 或無 $ref 時為 null。 */
  component: string | null;
}

type RecordValue = Record<string, YamlValue>;

function asRecord(value: YamlValue | undefined): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

function operations(doc: OpenApiDoc): Array<{ method: string; pathName: string; op: RecordValue }> {
  const result: Array<{ method: string; pathName: string; op: RecordValue }> = [];
  for (const [pathName, ops] of Object.entries(doc.paths)) {
    for (const method of METHODS) {
      const op = asRecord(ops[method]);
      if (op) result.push({ method, pathName, op });
    }
  }
  return result;
}

function responseEntries(
  op: RecordValue
): Array<{ status: string; response: RecordValue | undefined }> {
  const responses = asRecord(op.responses) ?? {};
  return Object.entries(responses).map(([status, response]) => ({
    status,
    response: asRecord(response),
  }));
}

function refComponent(response: RecordValue | undefined): string | null {
  const ref = response?.$ref;
  if (typeof ref !== "string") return null;
  const match = ref.match(/^#\/components\/responses\/(\w+)$/);
  return match ? match[1] : null;
}

/** 列出全部已文件化 4xx/5xx（供真文件測試斷言數量下限）。 */
export function listErrorResponses(doc: OpenApiDoc): ErrorResponseEntry[] {
  const entries: ErrorResponseEntry[] = [];
  for (const { method, pathName, op } of operations(doc)) {
    for (const { status, response } of responseEntries(op)) {
      if (/^[45]\d\d$/.test(status)) {
        entries.push({ method, pathName, status, component: refComponent(response) });
      }
    }
  }
  return entries;
}

/** inline 特殊清單：鍵 `${method} ${path} ${status}` -> 期望 schema（深比對）。 */
export type InlineExceptions = Record<string, YamlValue>;

function canonical(value: YamlValue | undefined): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

function inlineSchema(response: RecordValue | undefined): YamlValue | undefined {
  const content = asRecord(response?.content);
  const json = asRecord(content?.["application/json"]);
  return json?.schema;
}

function auditComponentContents(doc: OpenApiDoc, errors: string[]): void {
  for (const [name, raw] of Object.entries(doc.responses)) {
    const component = asRecord(raw);
    const at = `components/responses/${name}`;
    if (!component) {
      errors.push(`${at}: 不是物件`);
      continue;
    }
    if (typeof component.description !== "string" || component.description === "") {
      errors.push(`${at}: 缺 description`);
    }
    const schema = inlineSchema(component);
    if (canonical(schema) !== canonical({ $ref: "#/components/schemas/Error" })) {
      errors.push(`${at}: content 必須恰為 application/json Error schema`);
    }
    const extra = Object.keys(component).filter((k) => k !== "description" && k !== "content");
    if (extra.length > 0) errors.push(`${at}: 多餘欄位 ${extra.join(",")}`);
  }
}

function auditErrorEntry(
  doc: OpenApiDoc,
  entry: { method: string; pathName: string; status: string; response: RecordValue | undefined },
  exceptions: InlineExceptions,
  errors: string[]
): void {
  const { method, pathName, status, response } = entry;
  const at = `${method.toUpperCase()} ${pathName} ${status}`;
  const exceptionKey = `${method} ${pathName} ${status}`;
  if (exceptionKey in exceptions) {
    if (response && "$ref" in response) {
      errors.push(`${at}: 列為 inline 特殊卻用 $ref（特殊清單雙向鎖）`);
      return;
    }
    if (canonical(inlineSchema(response)) !== canonical(exceptions[exceptionKey])) {
      errors.push(`${at}: inline 特殊 schema 與期望不符`);
    }
    return;
  }
  const expected = ERROR_RESPONSE_COMPONENTS[status];
  if (!expected) {
    errors.push(`${at}: 狀態碼無共用元件（先決定形狀、建元件再文件化）`);
    return;
  }
  if (!response || !("$ref" in response)) {
    errors.push(`${at}: 錯誤回應必須 $ref 共用元件 ${expected}（inline 一律紅）`);
    return;
  }
  const siblings = Object.keys(response).filter((k) => k !== "$ref");
  if (siblings.length > 0) errors.push(`${at}: $ref 有 sibling 欄位 ${siblings.join(",")}`);
  const component = refComponent(response);
  if (component !== expected) {
    errors.push(`${at}: $ref 應為 responses/${expected}，實際 ${String(response.$ref)}`);
  } else if (!(component in doc.responses)) {
    errors.push(`${at}: $ref 指向不存在的 responses/${component}`);
  }
}

function auditOperationShape(
  method: string,
  pathName: string,
  op: RecordValue,
  errors: string[]
): void {
  const at = `${method.toUpperCase()} ${pathName}`;
  const entries = responseEntries(op);
  const statuses = new Set(entries.map((e) => e.status));
  for (const { status, response } of entries) {
    if (!/^\d{3}$/.test(status)) {
      errors.push(`${at}: 狀態鍵 "${status}" 不是三位數字（不准 4XX/default）`);
      continue;
    }
    const hasContent = Boolean(response && ("content" in response || "$ref" in response));
    if (!hasContent && !NO_CONTENT_STATUSES.has(status)) {
      errors.push(`${at} ${status}: 無 content 且非 204/302/307（宣稱無 body 須屬實）`);
    }
  }
  const hasSecurity = Array.isArray(op.security) && op.security.length > 0;
  if (hasSecurity !== statuses.has("401")) {
    errors.push(`${at}: security 與 401 必須雙向一致（有 security=${hasSecurity}）`);
  }
}

function auditDescriptionSegment(
  method: string,
  pathName: string,
  op: RecordValue,
  errors: string[]
): void {
  const entries = responseEntries(op).filter((e) => /^[45]\d\d$/.test(e.status));
  const refStatuses = entries
    .filter((e) => e.status !== "401" && e.response && "$ref" in e.response)
    .map((e) => e.status);
  const description = typeof op.description === "string" ? op.description : "";
  const marker = "錯誤回應：";
  const segmentAt = description.lastIndexOf(marker);
  const segment = segmentAt >= 0 ? description.slice(segmentAt + marker.length) : "";
  const mentioned = new Set(segment.match(/\b[45]\d\d\b/g) ?? []);
  const at = `${method.toUpperCase()} ${pathName}`;
  for (const status of refStatuses) {
    if (!mentioned.has(status)) {
      errors.push(`${at} ${status}: operation description 缺「錯誤回應：」段說明此狀態碼`);
    }
  }
  const documented = new Set(entries.map((e) => e.status));
  for (const status of mentioned) {
    if (!documented.has(status)) {
      errors.push(`${at}: 「錯誤回應：」段提到未文件化的 ${status}`);
    }
  }
}

function auditComponentUsage(doc: OpenApiDoc, errors: string[]): void {
  const used = new Set(
    listErrorResponses(doc)
      .map((e) => e.component)
      .filter((c): c is string => c !== null)
  );
  for (const name of Object.keys(doc.responses)) {
    if (!used.has(name)) errors.push(`components/responses/${name}: 無任何操作引用（死元件）`);
  }
  const expectedNames = new Set(Object.values(ERROR_RESPONSE_COMPONENTS));
  for (const name of Object.keys(doc.responses)) {
    if (!expectedNames.has(name)) {
      errors.push(`components/responses/${name}: 不在狀態碼對照表（先加表再建元件）`);
    }
  }
}

/**
 * 稽核全部錯誤回應，回錯誤清單（空陣列 = 通過）。
 * exceptions 為形狀非 Error 的 inline 特殊清單（雙向鎖）。
 */
export function auditErrorResponses(
  doc: OpenApiDoc,
  options: { inlineExceptions: InlineExceptions }
): string[] {
  const errors: string[] = [];
  auditComponentContents(doc, errors);
  for (const { method, pathName, op } of operations(doc)) {
    auditOperationShape(method, pathName, op, errors);
    auditDescriptionSegment(method, pathName, op, errors);
    for (const { status, response } of responseEntries(op)) {
      if (/^[45]\d\d$/.test(status)) {
        auditErrorEntry(
          doc,
          { method, pathName, status, response },
          options.inlineExceptions,
          errors
        );
      }
    }
  }
  auditComponentUsage(doc, errors);
  // 特殊清單列了不存在的操作也紅（清單腐爛防線）
  const documented = new Set(
    listErrorResponses(doc).map((e) => `${e.method} ${e.pathName} ${e.status}`)
  );
  for (const key of Object.keys(options.inlineExceptions)) {
    if (!documented.has(key)) errors.push(`inline 特殊清單 ${key}: 操作不存在或未文件化`);
  }
  return errors;
}
