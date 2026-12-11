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
