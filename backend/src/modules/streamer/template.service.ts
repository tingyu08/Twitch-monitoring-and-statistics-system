import { prisma } from "../../db/prisma";
import { BadRequestError } from "../../utils/errors";

export interface CreateTemplateDto {
  templateName: string;
  title?: string;
  gameId?: string;
  gameName?: string;
  tags?: string[];
  // 第 6 輪審查 CG N2：schema 已收 language，接進 DTO 才會存進 DB。
  language?: string;
}

export interface UpdateTemplateDto {
  templateName?: string;
  title?: string;
  gameId?: string;
  gameName?: string;
  tags?: string[];
  // 第 6 輪審查 CG N2：schema 已收 language，接進 DTO 才會存進 DB。
  language?: string;
}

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

// 第 6 輪審查 DL N1：每位實況主模板數量上限；列表同步以此為 take 上限，避免無界查詢。
export const MAX_TEMPLATES_PER_STREAMER = 50;
export const TEMPLATE_LIMIT_REACHED_CODE = "TEMPLATE_LIMIT_REACHED";

export class TemplateService {
  /**
   * 建立新模板
   */
  async create(streamerId: string, data: CreateTemplateDto): Promise<TemplateResponse> {
    // 第 6 輪審查 DL N1：先 count，已達上限即拒絕（controller 回 400 + 穩定 code）。
    const existingCount = await prisma.streamerSettingTemplate.count({
      where: { streamerId },
    });
    if (existingCount >= MAX_TEMPLATES_PER_STREAMER) {
      throw new BadRequestError(
        `Template limit reached (max ${MAX_TEMPLATES_PER_STREAMER})`,
        TEMPLATE_LIMIT_REACHED_CODE
      );
    }

    const template = await prisma.streamerSettingTemplate.create({
      data: {
        streamerId,
        templateName: data.templateName,
        title: data.title,
        gameId: data.gameId,
        gameName: data.gameName,
        tags: data.tags ? JSON.stringify(data.tags) : null,
        language: data.language,
      },
    });

    return this.toResponse(template);
  }

  /**
   * 列出實況主的所有模板
   */
  async findAll(streamerId: string): Promise<TemplateResponse[]> {
    const templates = await prisma.streamerSettingTemplate.findMany({
      where: { streamerId },
      orderBy: { createdAt: "desc" },
      // 第 6 輪審查 DL N1：列表不分頁，以建立上限為 take 上限。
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
    // 先確認模板存在且屬於該實況主
    const existing = await prisma.streamerSettingTemplate.findFirst({
      where: { id, streamerId },
    });

    if (!existing) {
      return null;
    }

    const template = await prisma.streamerSettingTemplate.update({
      where: { id },
      data: {
        templateName: data.templateName,
        title: data.title,
        gameId: data.gameId,
        gameName: data.gameName,
        tags: data.tags ? JSON.stringify(data.tags) : undefined,
        language: data.language,
      },
    });

    return this.toResponse(template);
  }

  /**
   * 刪除模板
   */
  async delete(id: string, streamerId: string): Promise<boolean> {
    const existing = await prisma.streamerSettingTemplate.findFirst({
      where: { id, streamerId },
    });

    if (!existing) {
      return false;
    }

    await prisma.streamerSettingTemplate.delete({
      where: { id },
    });

    return true;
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
      tags: template.tags ? JSON.parse(template.tags) : [],
      language: template.language,
      createdAt: template.createdAt,
      updatedAt: template.updatedAt,
    };
  }
}

export const templateService = new TemplateService();
