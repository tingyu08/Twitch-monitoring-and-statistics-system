"use client";

/**
 * Client-side Providers
 * 包含所有需要在 client 端運行的 Context Providers
 */

import type { ReactNode } from "react";
import { AuthProvider } from "@/features/auth/AuthContext";
import { ThemeProvider } from "@/features/theme";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";

// nonce 由 layout 讀 proxy 產生的 x-nonce 傳入，轉給
// next-themes 的 inline script；無 nonce（測試/非 proxy 路徑）時不傳。
export function Providers({
  children,
  nonce,
}: {
  children: ReactNode;
  nonce?: string | undefined;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider {...(nonce ? { nonce } : {})}>
        <AuthProvider>{children}</AuthProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
