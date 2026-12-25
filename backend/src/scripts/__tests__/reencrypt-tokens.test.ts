/**
 * 第 6 輪審查 WF（SEC-6）：重加密腳本核心邏輯測試（in-memory client）。
 */
import { decryptToken, encryptToken, isEncryptedWithCurrentKey } from "../../utils/crypto.utils";
import {
  reencryptTokens,
  type ReencryptClient,
  type TokenCiphertextRow,
} from "../reencrypt-tokens";

const OLD_KEY = Buffer.alloc(32, 1).toString("base64");
const NEW_KEY = Buffer.alloc(32, 2).toString("base64");

function makeClient(rows: TokenCiphertextRow[]): ReencryptClient & {
  rows: TokenCiphertextRow[];
} {
  const store = rows.map((row) => ({ ...row }));
  return {
    rows: store,
    async findBatch(afterId, limit) {
      return store
        .filter((row) => row.id > afterId)
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, limit)
        .map((row) => ({ ...row }));
    },
    async updateRow(row, newAccessToken, newRefreshToken) {
      const target = store.find((entry) => entry.id === row.id);
      if (
        !target ||
        target.accessToken !== row.accessToken ||
        target.refreshToken !== row.refreshToken
      ) {
        return 0;
      }
      target.accessToken = newAccessToken;
      target.refreshToken = newRefreshToken;
      return 1;
    },
  };
}

describe("reencryptTokens", () => {
  let savedKey: string | undefined;
  let savedPrevious: string | undefined;

  beforeEach(() => {
    savedKey = process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    savedPrevious = process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY;
    else process.env.VIEWER_TOKEN_ENCRYPTION_KEY = savedKey;
    if (savedPrevious === undefined) delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
    else process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS = savedPrevious;
  });

  function seedRows(): TokenCiphertextRow[] {
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = OLD_KEY;
    delete process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
    const rows = [
      { id: "a", accessToken: encryptToken("access-a"), refreshToken: encryptToken("refresh-a") },
      { id: "b", accessToken: encryptToken("access-b"), refreshToken: null },
    ];
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY = NEW_KEY;
    process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS = OLD_KEY;
    rows.push({
      id: "c",
      accessToken: encryptToken("access-c"),
      refreshToken: encryptToken("refresh-c"),
    });
    return rows;
  }

  it("dry-run 只報計數不寫入", async () => {
    const client = makeClient(seedRows());
    const before = client.rows.map((row) => row.accessToken);
    const summary = await reencryptTokens(client, { apply: false });
    expect(summary).toMatchObject({
      scanned: 3,
      alreadyCurrent: 1,
      reencrypted: 2,
      failed: 0,
    });
    expect(client.rows.map((row) => row.accessToken)).toEqual(before);
  });

  it("apply 重加密舊列、保留明文，重跑冪等", async () => {
    const client = makeClient(seedRows());
    const summary = await reencryptTokens(client, { apply: true });
    expect(summary).toMatchObject({ scanned: 3, alreadyCurrent: 1, reencrypted: 2, failed: 0 });
    for (const row of client.rows) {
      expect(isEncryptedWithCurrentKey(row.accessToken)).toBe(true);
      if (row.refreshToken) {
        expect(isEncryptedWithCurrentKey(row.refreshToken)).toBe(true);
      }
    }
    expect(decryptToken(client.rows[0].accessToken)).toBe("access-a");
    expect(decryptToken(client.rows[0].refreshToken as string)).toBe("refresh-a");

    // 中斷後重跑：全部已是現行金鑰
    const rerun = await reencryptTokens(client, { apply: true });
    expect(rerun).toMatchObject({ scanned: 3, alreadyCurrent: 3, reencrypted: 0, failed: 0 });
  });

  it("解不開的列整列跳過並計失敗", async () => {
    const rows = seedRows();
    rows[0].refreshToken = "v1:deadbeef:not-valid-ciphertext";
    const client = makeClient(rows);
    const summary = await reencryptTokens(client, { apply: true });
    expect(summary.failed).toBe(1);
    // 整列跳過：access 也沒被換掉
    expect(isEncryptedWithCurrentKey(client.rows[0].accessToken)).toBe(false);
  });

  it("併發改動的列不被覆蓋", async () => {
    const client = makeClient(seedRows());
    const originalUpdate = client.updateRow.bind(client);
    client.updateRow = async (row, newAccessToken, newRefreshToken) => {
      if (row.id === "a") {
        client.rows[0].accessToken = encryptToken("concurrent-access");
      }
      return originalUpdate(row, newAccessToken, newRefreshToken);
    };
    const summary = await reencryptTokens(client, { apply: true });
    expect(summary.concurrentSkipped).toBe(1);
    expect(decryptToken(client.rows[0].accessToken)).toBe("concurrent-access");
  });
});
