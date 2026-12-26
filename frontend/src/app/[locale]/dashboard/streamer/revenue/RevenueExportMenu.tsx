"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Download, Loader2, ChevronDown } from "lucide-react";

// 第 6 輪審查 AAQ：自 revenue/page.tsx 抽出（函式行數降至基準 150
// 以下、移出凍結上限表）。選單開合 state 內移：選格式先關選單再呼叫
// onExport，可觀察行為與原 page 持有 state 相同；差異僅 pending 的
// disabled 經 mutation 非同步通知、晚約一個 macrotask（真人無感）。
export function RevenueExportMenu({
  exporting,
  onExport,
}: {
  exporting: boolean;
  onExport: (format: "csv" | "pdf") => void;
}) {
  const t = useTranslations("streamer.revenue");
  const [showExportMenu, setShowExportMenu] = useState(false);

  const handleExport = (format: "csv" | "pdf") => {
    setShowExportMenu(false);
    onExport(format);
  };

  // ACX 對比：白字小字疊 green-600 僅 3.22、hover green-500 僅 2.22，
  // 改 700/800 階（4.94/7.09），與同頁作用中分頁 green-700 一致。
  return (
    <div className="relative">
      <button
        onClick={() => setShowExportMenu(!showExportMenu)}
        aria-expanded={showExportMenu}
        disabled={exporting}
        className="flex items-center gap-2 px-4 py-2 bg-green-700 hover:bg-green-800
                   text-white rounded-lg text-sm font-medium transition-colors
                   disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {exporting ? (
          <Loader2 className="w-4 h-4 animate-spin" />
        ) : (
          <Download className="w-4 h-4" />
        )}
        {t("export")}
        <ChevronDown className="w-4 h-4" />
      </button>
      {showExportMenu && (
        <div className="absolute right-0 mt-2 w-40 bg-gray-800 border border-gray-700 rounded-lg shadow-lg z-10">
          <button
            onClick={() => handleExport("csv")}
            className="w-full px-4 py-2 text-left text-sm text-white hover:bg-gray-700 rounded-t-lg"
          >
            📊 CSV {t("exportFormat")}
          </button>
          <button
            onClick={() => handleExport("pdf")}
            className="w-full px-4 py-2 text-left text-sm text-white hover:bg-gray-700 rounded-b-lg"
          >
            📄 PDF {t("exportFormat")}
          </button>
        </div>
      )}
    </div>
  );
}
