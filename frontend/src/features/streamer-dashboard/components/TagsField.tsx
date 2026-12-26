"use client";

import { useId } from "react";
import { useTranslations } from "next-intl";
import { Tag, X } from "lucide-react";

interface TagsFieldProps {
  tags: string[];
  tagInput: string;
  isTagPending: boolean;
  onTagInputChange: (value: string) => void;
  onTagKeyDown: (e: React.KeyboardEvent) => void;
  onRemoveTag: (tag: string) => void;
}

/** 標籤欄位（VX 自 StreamSettingsEditor 拆出，畫面不變）。 */
export function TagsField({
  tags,
  tagInput,
  isTagPending,
  onTagInputChange,
  onTagKeyDown,
  onRemoveTag,
}: TagsFieldProps) {
  const t = useTranslations("streamer.settingsEditor");
  const tTemplates = useTranslations("streamer.templates");
  const inputId = useId();
  const setTagInput = onTagInputChange;
  const handleTagKeyDown = onTagKeyDown;
  const removeTag = onRemoveTag;
  return (
    <div>
      <label htmlFor={inputId} className="block text-sm font-medium text-gray-300 mb-2">
        {t("tags")}
      </label>
      <div className="flex flex-wrap gap-2 mb-2">
        {tags.map((tag) => (
          <span
            key={tag}
            className="inline-flex items-center gap-1 px-3 py-1 bg-purple-500/20
                       text-purple-300 rounded-full text-sm border border-purple-500/30"
          >
            <Tag className="w-3 h-3" />
            {tag}
            <button
              onClick={() => removeTag(tag)}
              aria-label={`${tTemplates("delete")} ${tag}`}
              className="ml-1 hover:text-red-400 transition-colors"
            >
              <X className="w-3 h-3" />
            </button>
          </span>
        ))}
      </div>
      <input
        id={inputId}
        type="text"
        value={tagInput}
        onChange={(e) => setTagInput(e.target.value)}
        onKeyDown={handleTagKeyDown}
        placeholder={t("tagsPlaceholder")}
        disabled={tags.length >= 10}
        className="w-full px-4 py-3 bg-gray-800 border border-gray-600 rounded-lg
                   text-white placeholder-gray-400 focus:border-purple-500 focus:ring-1
                   focus:ring-purple-500 transition-colors disabled:opacity-50"
      />
      <p className="mt-1 text-xs text-gray-400">
        {tags.length}/10 {t("tagsHint")}
      </p>
      {isTagPending && (
        <p role="alert" className="mt-1 text-sm text-red-400">
          {t("pressEnterToAddTag")}
        </p>
      )}
    </div>
  );
}
