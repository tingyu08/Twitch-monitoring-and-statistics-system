import { z } from "zod";

const languageCodeRegex = /^[a-z]{2}(?:-[A-Z]{2})?$/;

// 第 6 輪審查 BK N5：Twitch tag 只允許字母與數字（含 CJK 等 Unicode 字母），
// 不可含空白或符號；先在 schema 擋下，不要等 Twitch 回 400。
const tagSchema = z
  .string()
  .trim()
  .min(1)
  .max(25)
  .regex(/^[\p{L}\p{N}]+$/u, "Tags may only contain letters and numbers");
const tagsSchema = z.array(tagSchema).max(10);

export const updateSettingsSchema = {
  body: z
    .object({
      title: z.string().trim().min(1).max(140).optional(),
      gameId: z.string().trim().min(1).max(64).optional(),
      tags: tagsSchema.optional(),
      language: z.string().trim().regex(languageCodeRegex, "Invalid language code").optional(),
    })
    .refine((payload) => Object.keys(payload).length > 0, {
      message: "At least one field is required",
    }),
};

export const createTemplateSchema = {
  body: z.object({
    templateName: z.string().trim().min(1).max(80),
    title: z.string().trim().min(1).max(140),
    gameId: z.string().trim().min(1).max(64).optional(),
    gameName: z.string().trim().min(1).max(120).optional(),
    tags: tagsSchema.optional(),
    language: z.string().trim().regex(languageCodeRegex, "Invalid language code").optional(),
  }),
};

export const updateTemplateSchema = {
  body: z
    .object({
      templateName: z.string().trim().min(1).max(80).optional(),
      title: z.string().trim().min(1).max(140).optional(),
      gameId: z.string().trim().min(1).max(64).optional(),
      gameName: z.string().trim().min(1).max(120).optional(),
      tags: tagsSchema.optional(),
      language: z.string().trim().regex(languageCodeRegex, "Invalid language code").optional(),
    })
    .refine((payload) => Object.keys(payload).length > 0, {
      message: "At least one field is required",
    }),
};
