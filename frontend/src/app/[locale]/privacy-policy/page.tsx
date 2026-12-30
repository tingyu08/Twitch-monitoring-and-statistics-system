import React from "react";

export const metadata = {
  title: "隱私政策 - Twitch Analytics",
  description: "了解我們如何收集、使用和保護您的個人資料",
};

// 隱私請求聯絡信箱（與 README 公開的作者信箱相同）；日後換
// 專用別名只改這一處。
const PRIVACY_CONTACT_EMAIL = "terryapp0815@gmail.com";

// 純靜態文案 JSX，非邏輯債；只豁免行數，complexity 照管。
// 對比：寫死深色漸層（slate-900→purple-900→slate-900）不分主題；
// to-br 的 50% 色線必經每條水平線一點，內文必壓到純 purple-900，
// 故以最差站實算：gray-400 小字疊卡 white/5 僅 3.33–3.75、編號徽章
// purple-400 疊 purple-500/20/卡僅 2.92，提亮至 gray-300（≥5.88）/
// purple-300（4.58）；副標 4.66、h1 大字 3.92、漸層鈕粉端 4.54 已過保留。
// eslint-disable-next-line max-lines-per-function -- 純靜態文案
export default function PrivacyPolicyPage() {
  return (
    <main className="min-h-screen bg-gradient-to-br from-slate-900 via-purple-900 to-slate-900 font-sans">
      <div className="max-w-4xl mx-auto px-4 py-16">
        <header className="mb-12 text-center">
          <h1 className="text-4xl md:text-5xl font-extrabold text-transparent bg-clip-text bg-gradient-to-r from-purple-400 to-pink-400 mb-6 drop-shadow-lg">
            隱私權政策
          </h1>
          <p className="text-purple-200/70 text-lg">承諾保護您的數據安全與透明度</p>
          <div className="mt-4 inline-block px-4 py-1 rounded-full bg-purple-500/10 border border-purple-500/20 text-purple-300 text-sm">
            最後更新：2026 年 12 月
          </div>
        </header>

        <div className="bg-white/5 backdrop-blur-xl rounded-2xl border border-white/10 p-8 md:p-12 shadow-2xl space-y-12 text-gray-300 leading-relaxed">
          {/* 1. 收集的資料 */}
          <section>
            <h2 className="text-2xl font-bold text-white mb-6 flex items-center gap-3">
              <span className="flex items-center justify-center w-8 h-8 rounded-full bg-purple-500/20 text-purple-300 text-sm border border-purple-500/30">
                1
              </span>
              我們收集哪些資料
            </h2>
            <div className="pl-11 space-y-4">
              <p className="text-gray-300">
                當您使用我們的服務時，我們可能收集以下類型的資料，以提供完整的分析功能：
              </p>
              <div className="grid md:grid-cols-2 gap-4 mt-4">
                <div className="bg-white/5 p-4 rounded-xl border border-white/5 hover:border-purple-500/30 transition-colors">
                  <h3 className="font-semibold text-purple-300 mb-2">帳號資訊</h3>
                  <p className="text-sm text-gray-300">
                    Twitch 使用者名稱、顯示名稱、頭像與唯一識別碼 (ID)。
                  </p>
                </div>
                <div className="bg-white/5 p-4 rounded-xl border border-white/5 hover:border-purple-500/30 transition-colors">
                  <h3 className="font-semibold text-purple-300 mb-2">觀看統計</h3>
                  <p className="text-sm text-gray-300">
                    觀看時間、逐日觀看趨勢、以及長期的月度聚合數據。
                  </p>
                </div>
                <div className="bg-white/5 p-4 rounded-xl border border-white/5 hover:border-purple-500/30 transition-colors">
                  <h3 className="font-semibold text-purple-300 mb-2">互動記錄</h3>
                  <p className="text-sm text-gray-300">
                    聊天訊息數量、訂閱狀態、Cheer 與 Raid 等互動行為統計。Cheer
                    明細中的贊助者身分保留 365 天，逾期後清除身分並以匿名方式保留 Bits 統計。
                  </p>
                </div>
                <div className="bg-white/5 p-4 rounded-xl border border-white/5 hover:border-purple-500/30 transition-colors">
                  <h3 className="font-semibold text-purple-300 mb-2">成就進度</h3>
                  <p className="text-sm text-gray-300">平台專屬的成就徽章解鎖狀態與進度追蹤。</p>
                </div>
                {/* 這些資料的寫入端都不檢查收集同意與暫停收集；哪一項
                    改為受同意控制，須同步改這段與下方「控制權」列，
                    否則政策與實際收集不符 */}
                <div className="bg-white/5 p-4 rounded-xl border border-white/5 hover:border-purple-500/30 transition-colors">
                  <h3 className="font-semibold text-purple-300 mb-2">實況主頻道資料</h3>
                  <p className="text-sm text-gray-300">
                    您登入後，我們會記錄您自己頻道的開台場次（起訖時間、標題、分類與觀眾數）及公開影片與剪輯資訊；以實況主登入授權後，另記錄每日訂閱快照（各層級訂閱人數與預估收益）與頻道收到的
                    Bits。這些資料不受收集同意控制，尚未同意或暫停收集期間仍會記錄。
                  </p>
                </div>
                {/* 揭露審計記錄的 IP/User-Agent 收集：只有同意與隱私設定變更
                    會寫入這兩項，匯出與刪除帳號的紀錄不含；寫入端有增減
                    須同步改這段文案，否則政策與實際收集不符 */}
                <div className="bg-white/5 p-4 rounded-xl border border-white/5 hover:border-purple-500/30 transition-colors">
                  <h3 className="font-semibold text-purple-300 mb-2">隱私操作審計記錄</h3>
                  <p className="text-sm text-gray-300">
                    當您同意或變更隱私設定（含暫停與恢復收集）、匯出資料、申請或撤銷刪除帳號時，我們會記錄操作類型與時間，用於稽核與帳號安全；其中只有同意或變更隱私設定時會另外記錄
                    IP 位址與瀏覽器 User-Agent。這些記錄會包含在資料匯出中；IP 位址與 User-Agent
                    保留 90 天，逾期後清除，操作類型與時間的稽核記錄本身保留。
                  </p>
                </div>
                <div className="bg-white/5 p-4 rounded-xl border border-white/5 hover:border-purple-500/30 transition-colors">
                  <h3 className="font-semibold text-purple-300 mb-2">刪除帳號後的頻道</h3>
                  <p className="text-sm text-gray-300">
                    刪除帳號後，若仍有活躍追蹤者，您的公開頻道名稱會比照一般外部頻道繼續顯示與監控；待無活躍追蹤者（追蹤者失聯逾
                    90 天不計）後，系統會移除頻道識別欄位（名稱、Twitch
                    ID、網址、場次標題與觀眾側影片/剪輯），統計數字以匿名形式保留。此移除不可逆，之後重新登入不會接回舊統計。
                  </p>
                </div>
                {/* 揭露瀏覽器擴充功能的收集（先前政策未提及） */}
                <div className="bg-white/5 p-4 rounded-xl border border-white/5 hover:border-purple-500/30 transition-colors">
                  <h3 className="font-semibold text-purple-300 mb-2">瀏覽器擴充功能</h3>
                  <p className="text-sm text-gray-300">
                    若您安裝本服務的瀏覽器擴充功能，它僅在 twitch.tv
                    與本服務網站運作，會回報您在前台分頁觀看的頻道、播放狀態、觀看時間點與時長，用於計算觀看統計。逐段的去重紀錄保留
                    14
                    天後刪除；彙整後的觀看時數併入觀看統計長期保存。您可在隱私設定暫停收集（暫停後伺服器不再記錄），或移除擴充功能完全停止。
                  </p>
                </div>
              </div>
            </div>
          </section>

          {/* 2. 資料用途 */}
          <section>
            <h2 className="text-2xl font-bold text-white mb-6 flex items-center gap-3">
              <span className="flex items-center justify-center w-8 h-8 rounded-full bg-purple-500/20 text-purple-300 text-sm border border-purple-500/30">
                2
              </span>
              資料用途
            </h2>
            <div className="pl-11">
              <ul className="space-y-3 relative before:absolute before:left-[-22px] before:top-4 before:bottom-4 before:w-px before:bg-gradient-to-b before:from-purple-500/50 before:to-transparent">
                {[
                  "展示個人化的觀看統計儀表板與互動分析報告",
                  "計算您在各頻道的觀眾排名與百分位",
                  "生成觀眾足跡總覽與多維度雷達圖",
                  "持續優化服務品質與個性化體驗",
                ].map((item, i) => (
                  <li key={i} className="flex items-start gap-3">
                    <span className="w-1.5 h-1.5 rounded-full bg-purple-400 mt-2.5 flex-shrink-0" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          {/* 3. 資料儲存 */}
          <section>
            <h2 className="text-2xl font-bold text-white mb-6 flex items-center gap-3">
              <span className="flex items-center justify-center w-8 h-8 rounded-full bg-purple-500/20 text-purple-300 text-sm border border-purple-500/30">
                3
              </span>
              資料安全
            </h2>
            <div className="pl-11 bg-gradient-to-r from-blue-500/10 to-purple-500/10 p-6 rounded-xl border border-blue-500/20">
              <p className="text-blue-200">
                您的資料儲存在具備嚴格安全措施的伺服器上。我們採用業界標準的加密與保護技術，確保您的個人資訊不會輕易外洩或遭未經授權的存取。
              </p>
            </div>
          </section>

          {/* 4. 第三方分享 */}
          <section>
            <h2 className="text-2xl font-bold text-white mb-6 flex items-center gap-3">
              <span className="flex items-center justify-center w-8 h-8 rounded-full bg-purple-500/20 text-purple-300 text-sm border border-purple-500/30">
                4
              </span>
              第三方分享
            </h2>
            <div className="pl-11">
              <div className="flex items-start gap-4 p-4 bg-green-500/10 rounded-xl border border-green-500/20 mb-4">
                <div className="text-green-400 text-xl">✓</div>
                <div>
                  <h4 className="font-bold text-green-400 mb-1">我們承諾不販售您的資料</h4>
                  <p className="text-sm text-green-300/80">
                    我們絕不會將您的個人資料出售給第三方用於廣告或行銷目的。
                  </p>
                </div>
              </div>
              <p className="text-sm text-gray-300 mt-2">
                我們僅在以下情況分享資料：獲得您明確同意、遵守法律要求、或為了保護我們的合法權利與使用者安全。
              </p>
            </div>
          </section>

          {/* 5. 權利 */}
          <section>
            <h2 className="text-2xl font-bold text-white mb-6 flex items-center gap-3">
              <span className="flex items-center justify-center w-8 h-8 rounded-full bg-purple-500/20 text-purple-300 text-sm border border-purple-500/30">
                5
              </span>
              您的權利對照表
            </h2>
            <div className="pl-11 overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-white/10">
                    <th className="py-3 px-4 text-purple-300 font-medium">權利類型</th>
                    <th className="py-3 px-4 text-purple-300 font-medium">說明</th>
                    <th className="py-3 px-4 text-purple-300 font-medium text-right">操作方式</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {[
                    {
                      name: "存取權",
                      desc: "查看我們收集的所有關於您的資料",
                      action: "儀表板",
                    },
                    {
                      name: "匯出權",
                      desc: "下載 JSON 格式的資料副本（每日統計另附 CSV），包含基本資料、觀看與互動統計、互動事件紀錄（不含聊天內文）、追蹤清單、隱私設定與審計記錄等；登入憑證、系統內部識別碼與他人個資不包含在內",
                      action: "資料管理 -> 匯出",
                    },
                    {
                      name: "刪除權",
                      desc: "請求永久刪除帳號（含 7 天冷靜期）",
                      action: "資料管理 -> 刪除",
                    },
                    {
                      name: "控制權",
                      desc: "隨時開啟或關閉特定資料的收集與顯示；暫停收集等同撤回收集同意。未完成明確同意前與暫停收集期間，我們不收集您的觀看時數、聊天互動與追蹤清單，您送出的 Cheer 改以匿名記錄；您自己頻道的開台場次、公開影片與剪輯、訂閱快照與收到的 Bits 不在此限，仍會記錄（見「實況主頻道資料」）",
                      action: "隱私設定",
                    },
                  ].map((row, i) => (
                    <tr key={i} className="hover:bg-white/5 transition-colors group">
                      <td className="py-4 px-4 font-semibold text-white">{row.name}</td>
                      <td className="py-4 px-4 text-gray-300">{row.desc}</td>
                      <td className="py-4 px-4 text-right">
                        <span className="inline-block px-3 py-1 rounded-full bg-white/5 text-xs text-gray-300 border border-white/10 group-hover:border-purple-500/30 transition-colors">
                          {row.action}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-6 text-center text-gray-300">
              前往{" "}
              <a
                href="/dashboard/viewer/settings"
                className="text-purple-300 hover:text-purple-200 underline underline-offset-4 decoration-purple-400 hover:decoration-purple-200"
              >
                隱私設定頁面
              </a>{" "}
              行使您的權利。
            </p>
          </section>

          {/* 6. Cookie & 7. Kids & 8. Contact */}
          <div className="grid md:grid-cols-2 gap-8 pt-8 border-t border-white/10">
            <section>
              <h3 className="text-xl font-bold text-white mb-4">Cookie 與追蹤</h3>
              <p className="text-sm text-gray-300 leading-relaxed">
                我們使用必要的 Cookie 來維持您的登入狀態與偏好設定。Google Analytics 分析 Cookie
                僅在您同意後才載入（同意橫幅接受全部或隱私設定中的 GA
                開關），未同意與匿名瀏覽都不載入；您可隨時在隱私設定關閉並刪除其
                Cookie。除您主動安裝的瀏覽器擴充功能會依上文回報 twitch.tv
                的觀看行為外，我們不會進行其他跨網站追蹤。
              </p>
            </section>
            <section>
              <h3 className="text-xl font-bold text-white mb-4">未成年人保護</h3>
              <p className="text-sm text-gray-300 leading-relaxed">
                本服務不面向 13 歲以下的兒童。若發現無意間收集了 13
                歲以下兒童的資料，系統將立即執行刪除程序。
              </p>
            </section>
          </div>
        </div>

        {/* Footer Action */}
        <div className="mt-16 text-center space-y-4">
          <p className="text-gray-300 mb-6">對隱私政策有疑問？</p>
          <div className="flex justify-center gap-4">
            <a
              href="/dashboard/viewer/settings"
              className="px-8 py-3 bg-gradient-to-r from-purple-600 to-pink-600 text-white font-semibold rounded-full shadow-lg shadow-purple-500/20 hover:shadow-purple-500/40 hover:-translate-y-0.5 transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-300"
            >
              前往隱私設定
            </a>
            <a
              href="/"
              className="px-8 py-3 bg-white/5 border border-white/10 text-white font-medium rounded-full hover:bg-white/10 transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-300"
            >
              回首頁
            </a>
          </div>
          <p className="text-sm text-gray-300 mt-8">
            資料匯出與刪除請優先使用站內隱私設定；無法登入或從未
            使用本服務（例如贊助紀錄中的名稱）而需提出隱私請求時，請寄信至{" "}
            <a
              href={`mailto:${PRIVACY_CONTACT_EMAIL}?subject=${encodeURIComponent("隱私請求")}`}
              className="text-purple-300 underline"
            >
              {PRIVACY_CONTACT_EMAIL}
            </a>
            ，並附上您的 Twitch 帳號名稱以便核對身分；請勿在信中附上密碼。
          </p>
        </div>
      </div>
    </main>
  );
}
