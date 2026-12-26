"use client";

import { useEffect } from "react";

/**
 * hydration 後立即動態載入中文字型模組，把 variable class 加到
 * <html>。不用 next/dynamic：chunk 載入失敗會在 render 拋錯、
 * 沒包 boundary 會讓整站進 global-error；effect 內 import 失敗
 * 只 catch 後維持系統字型堆疊。也不等 idle：等越久系統字換
 * Noto 的閃爍越明顯。
 */
export function NotoSansTcFontLoader() {
  useEffect(() => {
    let cancelled = false;
    import("@/lib/noto-sans-tc-font")
      .then(({ notoSansTC }) => {
        if (!cancelled) {
          document.documentElement.classList.add(notoSansTC.variable);
        }
      })
      .catch(() => {
        // 字型 chunk 載入失敗維持系統字型，不影響功能
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}
