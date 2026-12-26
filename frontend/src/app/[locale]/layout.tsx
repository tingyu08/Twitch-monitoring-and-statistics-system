import { NextIntlClientProvider } from "next-intl";
import { getMessages } from "next-intl/server";
import { notFound } from "next/navigation";
import { locales, type Locale } from "@/i18n";

import { ExtensionStaleNotice } from "@/features/auth/ExtensionStaleNotice";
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

  // 取得翻譯訊息
  const messages = await getMessages();

  return (
    <NextIntlClientProvider messages={messages}>
      <SocketProvider>
        {/* ADD：登出期間整頁顯示登出中文案，擋各頁空白/錯誤/登入鈕競態 */}
        <LoggingOutGate>{children}</LoggingOutGate>
      </SocketProvider>
      {/* 第 6 輪審查 DH：extension 失效時提示重新整理 */}
      <ExtensionStaleNotice />
    </NextIntlClientProvider>
  );
}
