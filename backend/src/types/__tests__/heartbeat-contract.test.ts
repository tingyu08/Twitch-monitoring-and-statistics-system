/**
 * AER（rescore-2 #62）：心跳契約在 backend/extension 各一份鏡像，
 * 全文逐字相同；OpenAPI 第三份文件以欄位名/必填比對鎖定，
 * 任一邊漂移（改欄位、加必填）都要紅。
 */
import fs from "fs";
import path from "path";
import { loadOpenApi, type YamlValue } from "../../../test-helpers/openapi-schema";
import { HEARTBEAT_PATH } from "../heartbeat-contract";

const BACKEND_CONTRACT = path.resolve(__dirname, "../heartbeat-contract.ts");
const EXTENSION_CONTRACT = path.resolve(
  __dirname,
  "../../../../extension/src/heartbeat-contract.ts"
);

function asRecord(value: YamlValue | undefined): Record<string, YamlValue> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("openapi.yaml 結構不如預期");
  }
  return value;
}

describe("heartbeat 契約鏡像 (AER #62)", () => {
  it("backend 與 extension 兩份契約檔逐字相同", () => {
    const backend = fs.readFileSync(BACKEND_CONTRACT, "utf8");
    const extension = fs.readFileSync(EXTENSION_CONTRACT, "utf8");
    expect(extension).toBe(backend);
  });

  it("OpenAPI request 欄位名/必填與契約一致", () => {
    const doc = loadOpenApi();
    const op = asRecord(asRecord(doc.paths[HEARTBEAT_PATH]).post);
    const requestBody = asRecord(op.requestBody);
    const content = asRecord(requestBody.content);
    const json = asRecord(content["application/json"]);
    const schema = asRecord(json.schema);
    expect(Object.keys(asRecord(schema.properties)).sort()).toEqual([
      "channelName",
      "duration",
      "sentAt",
      "timestamp",
    ]);
    expect([...(schema.required as string[])].sort()).toEqual([
      "channelName",
      "duration",
      "timestamp",
    ]);
  });

  it("OpenAPI HeartbeatResponse 欄位與契約 union 一致", () => {
    const doc = loadOpenApi();
    const schema = asRecord(doc.schemas.HeartbeatResponse);
    expect(Object.keys(asRecord(schema.properties)).sort()).toEqual([
      "deduped",
      "ignored",
      "message",
      "success",
    ]);
    expect(schema.required).toEqual(["success"]);
  });
});
