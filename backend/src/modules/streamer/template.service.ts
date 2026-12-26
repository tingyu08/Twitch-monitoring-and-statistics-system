import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { BadRequestError } from "../../utils/errors";
import { omitUndefined } from "../../utils/omit-undefined";
import { lockFollowOwnerEligible } from "../../utils/viewer-eligibility";
import type { CreateTemplateDto, UpdateTemplateDto } from "./streamer-settings.schema";

// DTO 由 streamer-settings.schema 的 z.infer 推導，此處轉出供既有 import 使用。
export type { CreateTemplateDto, UpdateTemplateDto };

export interface TemplateResponse {
  id: string;
  templateName: string;
  title: string | null;
  gameId: string | null;
  gameName: string | null;
  tags: string[];
  language: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// 每位實況主模板數量上限；列表同步以此為 take 上限，避免無界查詢。
export const MAX_TEMPLATES_PER_STREAMER = 50;
export const TEMPLATE_LIMIT_REACHED_CODE = "TEMPLATE_LIMIT_REACHED";

// DB 內 tags JSON 以 unknown 窄化，只留字串元素；壞 JSON 回空陣列
// （舊寫法 JSON.parse 直接回 any，壞資料會 throw 讓列表整支 500）。
function parseTemplateTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((tag): tag is string => typeof tag === "string")
      : [];
  } catch {
    return [];
  }
}

export class TemplateService {
  /**
   * 建立新模板
   */
  async create(streamerId: string, data: CreateTemplateDto): Promise<TemplateResponse> {
    // count + create 必須串行化，否則並行 create 都讀到
    // count=49 突破上限，超出的模板在 findAll take:50 之外看不到也刪不到。
    // advisory lock 比照 data-export 先例；同 tx 內再鎖 streamer 資格，
    // 刪帳 commit 後寫入的模板（含直播標題等個資）不會殘留在匿名列上。
    const template = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`tpl:${streamerId}`}))`;

        const eligible = await lockFollowOwnerEligible(tx, streamerId, "streamer");
        if (!eligible) {
          throw new BadRequestError(
            "Streamer account is no longer active",
            "STREAMER_NOT_ELIGIBLE"
          );
        }

        // 先 count，已達上限即拒絕（controller 回 400 + 穩定 code）。
        const existingCount = await tx.streamerSettingTemplate.count({
          where: { streamerId },
        });
        if (existingCount >= MAX_TEMPLATES_PER_STREAMER) {
          throw new BadRequestError(
            `Template limit reached (max ${MAX_TEMPLATES_PER_STREAMER})`,
            TEMPLATE_LIMIT_REACHED_CODE
          );
        }

        return tx.streamerSettingTemplate.create({
          data: omitUndefined<Prisma.StreamerSettingTemplateUncheckedCreateInput>({
            streamerId,
            templateName: data.templateName,
            title: data.title,
            gameId: data.gameId,
            gameName: data.gameName,
            tags: data.tags ? JSON.stringify(data.tags) : null,
            language: data.language,
          }),
        });
      },
      { maxWait: 6000, timeout: 15000 }
    );

    return this.toResponse(template);
  }

  /**
   * 列出實況主的所有模板
   */
  async findAll(streamerId: string): Promise<TemplateResponse[]> {
    const templates = await prisma.streamerSettingTemplate.findMany({
      where: { streamerId },
      orderBy: { createdAt: "desc" },
      // 列表不分頁，以建立上限為 take 上限。
      take: MAX_TEMPLATES_PER_STREAMER,
    });

    return templates.map(this.toResponse);
  }

  /**
   * 取得單一模板
   */
  async findById(id: string, streamerId: string): Promise<TemplateResponse | null> {
    const template = await prisma.streamerSettingTemplate.findFirst({
      where: { id, streamerId },
    });

    return template ? this.toResponse(template) : null;
  }

  /**
   * 更新模板
   */
  async update(
    id: string,
    streamerId: string,
    data: UpdateTemplateDto
  ): Promise<TemplateResponse | null> {
    // where 同時帶 id + streamerId 一條語句完成歸屬檢查
    // 與更新，不先 findFirst（先查再寫有競態）；不存在/不屬於本人/已被
    // 並行刪除都回 null（上層轉 404），不再丟 P2025 變 500。
    try {
      const template = await prisma.streamerSettingTemplate.update({
        where: { id, streamerId },
        data: omitUndefined<Prisma.StreamerSettingTemplateUpdateInput>({
          templateName: data.templateName,
          title: data.title,
          gameId: data.gameId,
          gameName: data.gameName,
          tags: data.tags ? JSON.stringify(data.tags) : undefined,
          language: data.language,
        }),
      });

      return this.toResponse(template);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        return null;
      }
      throw error;
    }
  }

  /**
   * 刪除模板
   */
  async delete(id: string, streamerId: string): Promise<boolean> {
    // 同 update，一條語句帶歸屬條件；並行刪除同一個
    // 模板時第二個請求回 false（404）而非 P2025 變 500。
    try {
      await prisma.streamerSettingTemplate.delete({
        where: { id, streamerId },
      });
      return true;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
        return false;
      }
      throw error;
    }
  }

  private toResponse(template: {
    id: string;
    templateName: string;
    title: string | null;
    gameId: string | null;
    gameName: string | null;
    tags: string | null;
    language: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): TemplateResponse {
    return {
      id: template.id,
      templateName: template.templateName,
      title: template.title,
      gameId: template.gameId,
      gameName: template.gameName,
      tags: parseTemplateTags(template.tags),
      language: template.language,
      createdAt: template.createdAt,
      updatedAt: template.updatedAt,
    };
  }
}

export const templateService = new TemplateService();
