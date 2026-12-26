"use client";

import { useState } from "react";
import type { SettingsMessage } from "../types";

interface SettingsMessageBannerProps {
  message: SettingsMessage | null;
  /** 橫幅本體的額外 class（版面間距）；無訊息時不產生任何間距。 */
  className?: string;
}

/**
 * ACU：常駐雙 live region 取代 ACP 的 key={message.type} 橫幅。
 * 舊做法首則訊息（或清除後再送）是整顆 role=status 節點插入，
 * 部分 SR/瀏覽器組合不播；同 type 同文案連發（3 秒清除窗內連續
 * toggle 都 settingsSaved）DOM 文字不變、無 mutation，一樣不播。
 * 改成 status/alert 兩個無樣式外框常駐（user 就緒後不卸載），
 * 可見橫幅只進對應外框，文字永遠只有一份（sr-only 鏡像會讓
 * getByText 多重命中、SR 瀏覽讀兩份，辯論後否決）。
 * 新訊息物件以 seq 換橫幅節點：同文案連發也產生 childList
 * mutation 觸發重播；同一物件重 render 不換節點，不會無故重播。
 * role=alert 不加 aria-live="assertive"：alert 已隱含 assertive，
 * 兩者並存會讓 iOS VoiceOver 雙播（MDN）；status 保留 polite。
 * aria-atomic 兩者皆隱含 true，不另寫。清除與 type 翻轉時舊
 * 外框只是移除子節點，aria-relevant 預設 additions text 不播移除。
 * 注意：外框必須放在 space-y 容器外，空外框才不會撐出間距；
 * 間距由橫幅本體的 className 帶（無訊息即無間距）。
 */
export function SettingsMessageBanner({ message, className }: SettingsMessageBannerProps) {
  // render 期與前值比較調整 state（react.dev 合法模式）：commit 前
  // 就換好 seq，不用 effect，避免同文案先文字 mutation 再換節點雙播。
  const [shown, setShown] = useState<{ message: SettingsMessage | null; seq: number }>({
    message,
    seq: 0,
  });
  if (shown.message !== message) {
    setShown({ message, seq: shown.seq + 1 });
  }

  const banner = message ? (
    <div
      key={shown.seq}
      className={`p-4 rounded-xl backdrop-blur-sm border ${
        message.type === "success"
          ? "bg-green-50 text-green-800 border-green-300 dark:bg-green-500/20 dark:text-green-300 dark:border-green-500/30"
          : "bg-red-50 text-red-800 border-red-300 dark:bg-red-500/20 dark:text-red-300 dark:border-red-500/30"
      }${className ? ` ${className}` : ""}`}
    >
      {message.text}
    </div>
  ) : null;

  return (
    <>
      <div role="status" aria-live="polite">
        {message?.type === "success" ? banner : null}
      </div>
      <div role="alert">{message?.type === "error" ? banner : null}</div>
    </>
  );
}
