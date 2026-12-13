/**
 * Cache-Control Middleware
 * P2 優化：為不同類型的 API 回應設置適當的快取策略
 */

import type { Request, Response, NextFunction } from "express";

/**
 * 為靜態資料設置長時間快取（5 分鐘）
 * 適用於：game-stats, viewer-trends 等變化較慢的資料
 */
/**
 * 第 6 輪審查 IK：錯誤回應不可帶 public 快取標頭，否則瀏覽器/CDN
 * 會把 404/500 存下來，前端重試數分鐘內無效。包一層 res.json，
 * statusCode >= 400 時改設 no-store。
 */
function guardErrorCacheControl(res: Response): void {
  const originalJson = res.json.bind(res);
  res.json = ((body?: unknown) => {
    if (res.statusCode >= 400) {
      res.setHeader("Cache-Control", "no-store");
    }
    return originalJson(body);
  }) as Response["json"];
}

export function staticDataCache(_req: Request, res: Response, next: NextFunction) {
  // 設置快取 header
  res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
  guardErrorCacheControl(res);
  next();
}

/**
 * 為動態資料設置短時間快取（10 秒）
 * 適用於：公開的即時統計（例如 stream-hourly）。
 * 注意：public 允許共享快取保存，絕不可用在需要登入的個人資料端點（第 4 輪審查 W）。
 */
export function dynamicCache(_req: Request, res: Response, next: NextFunction) {
  res.setHeader("Cache-Control", "public, max-age=10, must-revalidate");
  guardErrorCacheControl(res);
  next();
}

/**
 * 禁用快取
 * 適用於：認證相關、個人敏感資料
 */
export function noCache(_req: Request, res: Response, next: NextFunction) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
}
