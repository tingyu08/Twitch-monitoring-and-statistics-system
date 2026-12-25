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
 * 備援分支刪除而改 $ref BadRequest），並補 BadGateway 502 元件供
 * games/search）。
 *
 * ZP（DOC-4）補 500：86 操作全文件化（全域 middleware/handler 使
 * 每個操作都可達 500，不留豁免清單）。一般操作 $ref InternalError
 * （Error 形狀）；admin 12 操作 handler 手寫 {success:false,...}
 * envelope、驗證/全域層仍 Error 形狀，$ref AdminInternalError
 * （anyOf 兩形狀，操作表如下雙向鎖）；health/detailed
 * {status,timestamp,...} 與 revenue export suggestion 形狀 inline
 * 特殊（inline 共 8 處）。專屬錯誤說明（code/條件）寫在 operation
 * description 的「錯誤回應：」段，本稽核鎖段內狀態碼與文件化一致；
 * 500 比照 401 豁免逐操作說明（info 共通規則），但專屬 code 三
 * 操作必須在段內寫出 500 與 code、表外操作不得提 500（雙向鎖，
 * 否則全操作都有 500 後「提到須文件化」對 500 失去作用）。
 *
 * 純函式設計供合成文件變異測試：數量下限與元件集合恰 15 只在真文件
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
  "500": "InternalError",
  "504": "GatewayTimeout",
  "507": "InsufficientStorage",
};

/**
 * ZP：500 用 AdminInternalError 變體元件的操作（handler 手寫
 * success envelope 的 admin 12 操作；last-validation 無 try/catch
 * 走全域 Error 形狀，不在此表）。表內操作 500 必須 $ref 變體、
 * 表外操作不得用變體，表列不存在的操作也紅（清單腐爛防線）。
 */
export const ADMIN_INTERNAL_ERROR_OPERATIONS: ReadonlySet<string> = new Set([
  "get /api/admin/performance/stats",
  "get /api/admin/performance/slow",
  "get /api/admin/performance/queues",
  "get /api/admin/performance/queues/failed",
  "get /api/admin/performance/health",
  "post /api/admin/performance/reset",
  "get /api/admin/tokens/stats",
  "get /api/admin/tokens/needs-refresh",
  "post /api/admin/tokens/validate-all",
  "post /api/admin/tokens/recover-invalid",
  "post /api/admin/tokens/{tokenId}/validate",
  "patch /api/admin/tokens/{tokenId}/status",
]);

/**
 * ZP：500 專屬 code 操作（其餘操作 500 code 為 INTERNAL_ERROR，
 * info 共通規則記載、description 不逐操作重複）。原始碼
 * sendError(res, 500, code) 集合由 openapi-routes.test.ts 掃描鎖定
 * 與此表一致，新增專屬 code 須同步兩處。
 */
export const SPECIAL_INTERNAL_ERROR_CODES: Record<string, string> = {
  "post /auth/twitch/exchange": "AUTH_EXCHANGE_FAILED",
  "post /api/auth/refresh": "AUTH_REFRESH_FAILED",
  "post /api/auth/socket-token": "AUTH_SOCKET_TOKEN_FAILED",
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
    // ZP：AdminInternalError 是唯一非純 Error 的共用元件（anyOf
    // admin envelope 與 Error），內容恰鎖此形狀。
    // AAB：標註 YamlValue，否則三元 union 推成含 undefined 欄位、
    // 不 assignable 給 canonical（tsconfig.test 型別錯誤）；語意不變
    const expectedSchema: YamlValue =
      name === "AdminInternalError"
        ? {
            anyOf: [
              { $ref: "#/components/schemas/AdminErrorResponse" },
              { $ref: "#/components/schemas/Error" },
            ],
          }
        : { $ref: "#/components/schemas/Error" };
    if (canonical(schema) !== canonical(expectedSchema)) {
      errors.push(
        `${at}: content 必須恰為 application/json Error schema（AdminInternalError 除外）`
      );
    }
    const extra = Object.keys(component).filter((k) => k !== "description" && k !== "content");
    if (extra.length > 0) errors.push(`${at}: 多餘欄位 ${extra.join(",")}`);
  }
}

function auditErrorEntry(
  doc: OpenApiDoc,
  entry: { method: string; pathName: string; status: string; response: RecordValue | undefined },
  exceptions: InlineExceptions,
  adminOperations: ReadonlySet<string>,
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
  const expected =
    status === "500" && adminOperations.has(`${method} ${pathName}`)
      ? "AdminInternalError"
      : ERROR_RESPONSE_COMPONENTS[status];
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
  specialCodes: Record<string, string>,
  errors: string[]
): void {
  const entries = responseEntries(op).filter((e) => /^[45]\d\d$/.test(e.status));
  // ZP：500 比照 401 豁免逐操作說明（info 共通規則）；專屬 code
  // 操作另由下方雙向鎖要求段內寫出 500 與 code。
  const refStatuses = entries
    .filter((e) => e.status !== "401" && e.status !== "500" && e.response && "$ref" in e.response)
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
  const specialCode = specialCodes[`${method} ${pathName}`];
  if (specialCode) {
    if (!mentioned.has("500") || !segment.includes(specialCode)) {
      errors.push(`${at}: 專屬 500 code ${specialCode} 必須寫在「錯誤回應：」段`);
    }
  } else if (mentioned.has("500")) {
    errors.push(`${at}: 「錯誤回應：」段提 500 但不在專屬 code 表（一般 500 走 info 共通規則）`);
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
  const expectedNames = new Set([
    ...Object.values(ERROR_RESPONSE_COMPONENTS),
    "AdminInternalError",
  ]);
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
  options: {
    inlineExceptions: InlineExceptions;
    /** 合成文件變異測試可注入小表；真文件用預設全表。 */
    adminInternalErrorOperations?: ReadonlySet<string>;
    specialInternalErrorCodes?: Record<string, string>;
  }
): string[] {
  const adminOperations = options.adminInternalErrorOperations ?? ADMIN_INTERNAL_ERROR_OPERATIONS;
  const specialCodes = options.specialInternalErrorCodes ?? SPECIAL_INTERNAL_ERROR_CODES;
  const errors: string[] = [];
  auditComponentContents(doc, errors);
  for (const { method, pathName, op } of operations(doc)) {
    auditOperationShape(method, pathName, op, errors);
    auditDescriptionSegment(method, pathName, op, specialCodes, errors);
    for (const { status, response } of responseEntries(op)) {
      if (/^[45]\d\d$/.test(status)) {
        auditErrorEntry(
          doc,
          { method, pathName, status, response },
          options.inlineExceptions,
          adminOperations,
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
  // ZP 完整性鎖：每個操作必須文件化 500（全域層使全部可達，
  // 不留豁免）；變體表與專屬 code 表列不存在的操作也紅。
  const operationKeys = new Set<string>();
  for (const { method, pathName, op } of operations(doc)) {
    operationKeys.add(`${method} ${pathName}`);
    const statuses = new Set(responseEntries(op).map((e) => e.status));
    if (!statuses.has("500")) {
      errors.push(`${method.toUpperCase()} ${pathName}: 未文件化 500（ZP 全操作必列）`);
    }
  }
  for (const key of adminOperations) {
    if (!operationKeys.has(key)) {
      errors.push(`AdminInternalError 操作表 ${key}: 操作不存在（清單腐爛）`);
    }
  }
  for (const key of Object.keys(specialCodes)) {
    if (!operationKeys.has(key)) {
      errors.push(`專屬 500 code 表 ${key}: 操作不存在（清單腐爛）`);
    }
  }
  return errors;
}
