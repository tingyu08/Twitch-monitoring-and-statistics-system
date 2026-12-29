/**
 * Data Export README 與 ZIP 打包（自 data-export.service 拆出）。
 */
import * as fs from "fs";
import * as path from "path";
import archiver from "archiver";
import { EXPORT_FILE_MANIFEST } from "./data-export.shared";

/**
 * 生成 README 說明檔。檔案清單由 EXPORT_FILE_MANIFEST 生成，
 * 與實際產出由測試鎖定一致；不宣稱「完整副本」，排除項逐項明記。
 */
export async function generateReadme(exportDir: string): Promise<void> {
  const fileList = EXPORT_FILE_MANIFEST.map((f) => `- ${f.path} - ${f.description}`).join("\n");
  const readme = `# Twitch Analytics 個人資料匯出

本壓縮包包含您在 Twitch Analytics 平台上的個人資料匯出，涵蓋觀眾與實況主
兩種身分。檔案清單如下；未包含的資料與理由列在「未包含的資料」一節。

## 檔案說明

${fileList}

## 未包含的資料

- 聊天內文、徽章與表情明細：本平台不儲存聊天原文，只保留逐則事件的
  頻道、類型與時間（message-events.json）。
- 登入憑證與會話識別碼：Twitch access/refresh token、refresh token
  family 識別碼與代次、token 失效計數等安全資料不匯出；授權狀態與
  登入工作階段時間見 account-records.json。
- 系統內部識別碼與路徑：訊息/心跳去重 key、匯出檔案的伺服器路徑與
  錯誤訊息、觀看時數重算待辦佇列（內容已涵蓋於每日統計）。
- 他人個人資料：您收到的 Cheer 明細（送出者名稱與留言）、他人在您
  頻道建立的 clip 剪輯者資訊；每日 Cheer 聚合見 streamer.json。
- 分鐘/小時級頻道聚合（stream metrics、hourly stats）與已移除的
  每日頻道聚合表：streamer.json 的 dailyStats 為空陣列（形狀
  相容保留），訂閱歷史見 streamer.json 的 subscriptionSnapshots。

## 隱私顯示開關

隱私設定中的顯示開關只控制儀表板顯示，不影響匯出內容：資料庫
有保存的資料都會匯出。排名開關關閉者不納入排名計算，其百分位
在下次重算後為空值，匯出亦為空值。頻道排名母體不足兩人時
百分位同樣為空值。

## 資料使用說明

這些資料是根據 GDPR 及相關隱私法規的存取權與「資料可攜權」條款提供給您的。
您可以自由使用這些資料，或將其匯入其他服務。

## 問題回報

如有任何問題，請聯繫我們的支援團隊。

匯出時間: ${new Date().toISOString()}
`;
  await fs.promises.writeFile(path.join(exportDir, "README.txt"), readme);
}

/**
 * 建立 ZIP 壓縮檔
 */
export function createZipArchive(sourceDir: string, zipPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver("zip", { zlib: { level: 9 } });

    output.on("close", () => resolve());
    // pipe 不會轉送錯誤，output（WriteStream）本來沒有
    // error 監聽器；磁碟滿（ENOSPC）或權限錯誤時會變成 uncaught exception，
    // 或讓 Promise 永遠不結束。
    output.on("error", (err) => reject(err));
    archive.on("error", (err) => {
      // 先關掉還開著的檔案描述子，再 reject，避免 unlink 時檔案還被佔用。
      output.destroy();
      reject(err);
    });

    archive.pipe(output);
    archive.directory(sourceDir, false);
    // finalize 回 Promise，reject 若不接只剩 unhandledRejection、
    // 本 Promise 靠 error 事件才結束；直接轉 reject（error 事件先到
    // 也只 settle 一次，destroy 仍由 error handler 負責）。
    archive.finalize().catch(reject);
  });
}
