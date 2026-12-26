import { z } from "zod";

export const exchangeBodySchema = z.object({
  code: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[^\s]+$/, "code must not contain whitespace"),
  redirectUri: z.string().max(2048).optional(),
  state: z.string().max(512).optional(),
});

// DTO 由 Zod schema 推導單一來源。
export type ExchangeDto = z.infer<typeof exchangeBodySchema>;
