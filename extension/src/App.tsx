import { useEffect, useState } from "react";
import "./App.css";
import type { NotRecordedReason } from "./messages";
import { subscribeStatus, type PopupStatus } from "./popup-status";

const NOT_RECORDED_TEXT: Record<NotRecordedReason, string> = {
  // 後端對三種停收原因回同一個 paused，文案必須全部列出
  paused: "上次上傳未記錄：資料收集已暫停、已關閉「每日觀看時數統計」，或尚未同意隱私條款",
  "channel-not-tracked": "上次上傳未記錄：系統尚未收錄此頻道",
};

/**
 * 畫面拆成 presentational PopupView，node 環境
 * 以 renderToStaticMarkup 測各狀態（extension 無 jsdom/RTL 依賴）；
 * chrome 訊息輪詢在 popup-status.ts 另測。React 掛載/卸載真的呼叫
 * subscribe/清理、以及真 Chrome 載入，仍未驗。
 */
export function PopupView({
  status,
  loading,
  version,
}: {
  status: PopupStatus | null | undefined;
  loading: boolean;
  version: string;
}) {
  if (loading) {
    return (
      <div className="popup">
        <div className="loading">載入中...</div>
      </div>
    );
  }

  return (
    <div className="popup">
      <div className="header">
        <h1>🎮 Twitch Tracker</h1>
      </div>

      <div className="status-section">
        <div className={`status-item ${status?.isAuthenticated ? "connected" : "disconnected"}`}>
          <span className="label">連線狀態</span>
          <span className="value">{status?.isAuthenticated ? "✅ 已連線" : "❌ 未登入"}</span>
        </div>

        {/* 頻道與次數是本機偵測結果，不代表後端已記錄，不可寫成「追蹤」 */}
        <div className="status-item">
          <span className="label">目前觀看</span>
          <span className="value">{status?.currentChannel || "無"}</span>
        </div>
        {status?.currentChannel && status.notRecordedReason && (
          <p className="not-recorded">{NOT_RECORDED_TEXT[status.notRecordedReason]}</p>
        )}

        <div className="status-item">
          <span className="label">
            本輪心跳
            <small className="label-note">約每分鐘上傳後重新計算</small>
          </span>
          <span className="value">{status?.heartbeatCount || 0} 次</span>
        </div>
      </div>

      {!status?.isAuthenticated && (
        <div className="hint">
          <p>請先登入儀表板以啟用追蹤功能</p>
          <a
            href="https://twitch-monitoring-and-statistics-sy.vercel.app"
            target="_blank"
            rel="noopener noreferrer"
            className="login-link"
          >
            前往登入
          </a>
        </div>
      )}

      <div className="footer">
        <span>v{version}</span>
      </div>
    </div>
  );
}

function App() {
  const [status, setStatus] = useState<PopupStatus | null | undefined>(null);
  const [loading, setLoading] = useState(true);

  useEffect(
    () =>
      subscribeStatus((response) => {
        setStatus(response);
        setLoading(false);
      }),
    []
  );

  return (
    <PopupView status={status} loading={loading} version={chrome.runtime.getManifest().version} />
  );
}

export default App;
