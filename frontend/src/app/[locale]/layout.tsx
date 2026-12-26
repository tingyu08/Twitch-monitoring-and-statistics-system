import { NextIntlClientProvider } from "next-intl";
import { getMessages, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import { locales, type Locale } from "@/i18n";

import { ExtensionStaleNotice } from "@/features/auth/ExtensionStaleNotice";
import { ConsentBannerClient } from "@/components/ConsentBannerClient";
import { LoggingOutGate } from "@/features/auth/LoggingOutGate";
import { SocketProvider } from "@/features/socket/SocketProvider";

interface LocaleLayoutProps {
  children: React.ReactNode;
  params: Promise<{ locale: string }>;
}

export function generateStaticParams() {
  return locales.map((locale) => ({ locale }));
}

export default async function LocaleLayout({ children, params }: LocaleLayoutProps) {
  const { locale } = await params;

  // 驗證 locale
  if (!locales.includes(locale as Locale)) {
    notFound();
  }

  // ADW（rescore-2 #18）：宣告 request locale，getMessages 不再靠
  // header 讀 locale（next-intl 靜態渲染必要步驟）；全站目前仍因
  // root layout 讀 CSP nonce 而動態，見 root layout 註解。
  setRequestLocale(locale);
  const messages = await getMessages();

  return (
    <NextIntlClientProvider messages={messages}>
      <SocketProvider>
        {/* ADD：登出期間整頁顯示登出中文案，擋各頁空白/錯誤/登入鈕競態 */}
        <LoggingOutGate>{children}</LoggingOutGate>
      </SocketProvider>
      {/* 第 6 輪審查 DH：extension 失效時提示重新整理 */}
      <ExtensionStaleNotice />
      {/* AET（#72）：在 provider 內、LoggingOutGate 外，登出中不被 gate 擋 */}
      <ConsentBannerClient />
    </NextIntlClientProvider>
  );
}
