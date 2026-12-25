import { notFound } from "next/navigation";

// 第 6 輪審查 VV（ERR-4）：未匹配網址原本落到 Next 預設英文 404，
// [locale]/not-found.tsx 從未被渲染（唯一的 notFound() 在同層 layout，
// 接不到自己丟的錯）。catch-all 頁把未知路徑導進在地化 not-found；
// rewrites 在動態路由之前執行，不會吃掉 /api。
export default function CatchAllPage() {
  notFound();
}
