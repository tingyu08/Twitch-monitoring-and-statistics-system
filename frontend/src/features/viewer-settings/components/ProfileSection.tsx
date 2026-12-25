"use client";

import Image from "next/image";
import { useLocale, useTranslations } from "next-intl";
import type { ViewerInfo } from "@/lib/api/auth";

interface ProfileSectionProps {
  viewerUser: ViewerInfo | null;
}

export function ProfileSection({ viewerUser }: ProfileSectionProps) {
  const t = useTranslations();
  const locale = useLocale();
  return (
    <section className="theme-card p-4 sm:p-6">
      <h2 className="text-lg sm:text-xl font-semibold mb-4 theme-text-gradient">
        {t("settings.profile")}
      </h2>
      <div className="flex items-center gap-4 sm:gap-6">
        {viewerUser?.avatarUrl && (
          <Image
            src={viewerUser.avatarUrl}
            alt={viewerUser.displayName}
            width={80}
            height={80}
            className="w-16 h-16 sm:w-20 sm:h-20 rounded-full border-2 sm:border-4 border-purple-500/50 object-cover ring-2 sm:ring-4 ring-purple-500/20 flex-shrink-0"
            priority
          />
        )}
        <div className="min-w-0">
          <p className="text-lg sm:text-xl font-medium theme-text-primary truncate">
            {viewerUser?.displayName}
          </p>
          <p className="theme-text-secondary text-sm sm:text-base truncate">
            Twitch ID: {viewerUser?.twitchUserId}
          </p>
          {/* 同意日期文字與格式跟隨語系 */}
          {viewerUser?.consentedAt && (
            <p className="text-xs sm:text-sm theme-text-muted mt-1">
              {t("settings.consentedAt", {
                date: new Date(viewerUser.consentedAt).toLocaleDateString(locale),
              })}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
