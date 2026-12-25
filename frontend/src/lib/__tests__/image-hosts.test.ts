/**
 * 第 6 輪審查 AAV：next/image 白名單（image-hosts.js）與實際圖片來源對照。
 * 用 Next 自己的 hasRemoteMatch 驗（手寫 matcher 等於拿自己的理解驗自己；
 * Next 升版搬路徑時此測試直接紅，不會假綠）。
 * ABF：使用處偵測強化為處數層級（每檔每處 src 欄位逐一對照清單），
 * 見下方 scanNextImage。
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import * as ts from "typescript";

import { buildAvatarUrl } from "../../app/[locale]/dashboard/viewer/viewerDashboard.helpers";

type RemotePattern = {
  protocol?: string;
  hostname: string;
  pathname?: string;
  search?: string;
};

const { remotePatterns } = require("../../../image-hosts.js") as {
  remotePatterns: RemotePattern[];
};
const { hasRemoteMatch } = require("next/dist/shared/lib/match-remote-pattern") as {
  hasRemoteMatch: (domains: string[], patterns: RemotePattern[], url: URL) => boolean;
};

const matches = (url: string) => hasRemoteMatch([], remotePatterns, new URL(url));

// 正向樣本：每筆註明出處，形狀比照 Helix 實際回傳（id 段為示意值）。
const POSITIVE_SAMPLES: Array<{ source: string; url: string }> = [
  {
    // profile_image_url（repo e2e/seed fixture 同形狀）
    source: "avatar jtv_user_pictures",
    url: "https://static-cdn.jtvnw.net/jtv_user_pictures/abc-profile_image-300x300.png",
  },
  {
    // 無自訂頭像的預設圖（repo e2e fixture）
    source: "avatar user-default-pictures-uv",
    url: "https://static-cdn.jtvnw.net/user-default-pictures-uv/placeholder.png",
  },
  {
    // box_art_url（Twitch Get Games 文件範例，{width}x{height} 已代入）
    source: "box art ttv-boxart",
    url: "https://static-cdn.jtvnw.net/ttv-boxart/509658-52x72.jpg",
  },
  {
    // videos thumbnail_url 常態（cf_vods）
    source: "video thumbnail cf_vods",
    url: "https://static-cdn.jtvnw.net/cf_vods/abc/login_123_456//thumb/thumb0-320x180.jpg",
  },
  {
    // videos thumbnail_url 處理中占位圖（commit 28487de6 加入此 host 的原因）
    source: "video thumbnail vod-secure placeholder",
    url: "https://vod-secure.twitch.tv/_404/404_processing_320x180.png",
  },
  {
    // clips thumbnail_url 現行格式
    source: "clip thumbnail clips-media-assets2",
    url: "https://clips-media-assets2.twitch.tv/abc123/AT-cm%7Cabc123-preview-320x180.jpg",
  },
  {
    // clips thumbnail_url 舊格式（Twitch 官方 Get Clips 文件範例原文）
    source: "clip thumbnail clips-media-assets (official docs example)",
    url: "https://clips-media-assets.twitch.tv/157589949-preview-480x272.jpg",
  },
  {
    // 後端 viewer.service fallback 字面量（帶 size=150）
    source: "ui-avatars backend fallback",
    url: "https://ui-avatars.com/api/?name=Chan&background=6366f1&color=fff&size=150",
  },
];

const NEGATIVE_SAMPLES: Array<{ source: string; url: string }> = [
  { source: "ui-avatars 非 /api/ 路徑", url: "https://ui-avatars.com/other?name=Chan" },
  { source: "ui-avatars /api 無尾斜線", url: "https://ui-avatars.com/api?name=Chan" },
  { source: "http 非 https", url: "http://static-cdn.jtvnw.net/jtv_user_pictures/a.png" },
  {
    source: "hostname 後綴偽裝",
    url: "https://static-cdn.jtvnw.net.evil.com/jtv_user_pictures/a.png",
  },
  { source: "未知的 clips host 編號", url: "https://clips-media-assets3.twitch.tv/a.jpg" },
  { source: "twitch.tv 本體非圖片 host", url: "https://www.twitch.tv/videos/1" },
];

describe("image-hosts remotePatterns (AAV)", () => {
  it.each(POSITIVE_SAMPLES)("allows $source", ({ url }) => {
    expect(matches(url)).toBe(true);
  });

  it.each(NEGATIVE_SAMPLES)("rejects $source", ({ url }) => {
    expect(matches(url)).toBe(false);
  });

  it("frontend buildAvatarUrl fallback output is allowed (real output, CJK name)", () => {
    const url = buildAvatarUrl({ avatarUrl: "", displayName: "測試頻道" });
    expect(url).toContain("format=png");
    expect(matches(url)).toBe(true);
  });

  it("every pattern is hit by at least one positive sample (no stale hosts)", () => {
    const sampleUrls = [
      ...POSITIVE_SAMPLES.map((s) => s.url),
      buildAvatarUrl({ avatarUrl: "", displayName: "Chan" }),
    ];
    for (const pattern of remotePatterns) {
      const hit = sampleUrls.some((url) => hasRemoteMatch([], [pattern], new URL(url)));
      expect({ hostname: pattern.hostname, hit }).toEqual({
        hostname: pattern.hostname,
        hit: true,
      });
    }
  });

  it("no wildcard hostname, https only, no search constraint", () => {
    for (const pattern of remotePatterns) {
      expect(pattern.hostname).not.toContain("*");
      expect(pattern.protocol).toBe("https");
      // search: "" 會擋掉所有帶 query 的 ui-avatars fallback
      expect(pattern).not.toHaveProperty("search");
    }
    expect(new Set(remotePatterns.map((p) => p.hostname)).size).toBe(remotePatterns.length);
  });

  it("next.config.mjs wires image-hosts.js and does not inline patterns or domains", () => {
    const config = readFileSync(path.join(__dirname, "../../../next.config.mjs"), "utf8");
    expect(config).toContain('import imageHosts from "./image-hosts.js"');
    expect(config).toMatch(/images:\s*\{\s*remotePatterns:\s*imageHosts\.remotePatterns,?\s*\}/);
    expect(config).not.toMatch(/\bdomains\s*:/);
    // 內嵌清單的 hostname 字面量不得出現在 config（只准在 image-hosts.js）
    for (const pattern of remotePatterns) {
      expect(config).not.toContain(pattern.hostname);
    }
  });

  it("next/image usages are exactly the inventoried occurrences (new usage must re-inventory)", () => {
    const srcDir = path.join(__dirname, "../..");
    const found: Record<string, string[]> = {};
    const unsupported: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__" && entry.name !== "__mocks__") {
            walk(path.join(dir, entry.name));
          }
        } else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
          const file = path.join(dir, entry.name);
          const scan = scanNextImage(file, readFileSync(file, "utf8"));
          const rel = path.relative(srcDir, file);
          if (scan.srcs.length > 0) {
            found[rel] = scan.srcs;
          }
          for (const reason of scan.unsupported) {
            unsupported.push(`${rel}:${reason}`);
          }
        }
      }
    };
    walk(srcDir);
    // unsupported 不可登記：改回純 default import + JSX 直用，
    // 或明確擴充 scanNextImage 並補合成案例（登記一次就永久失明，ABF 辯論否決）
    expect(unsupported).toEqual([]);
    expect(found).toEqual(NEXT_IMAGE_INVENTORY);
  });
});

/**
 * ABF：next/image 使用處清單，逐檔逐處登記 src 表達式（移除全部空白後比對，
 * 陣列為 sorted multiset：同檔兩處互換不紅，新增/刪除/換欄位必紅）。
 * 新增一處或換來源欄位時，先盤點新來源 host 是否已在 image-hosts.js 白名單
 * （漏加是靜默壞圖），再更新本清單。不可登記 src / props.src 這類 wrapper
 * 轉手表達式：呼叫端換來源不會紅，要做 wrapper 先把呼叫端納入偵測。
 */
const NEXT_IMAGE_INVENTORY: Record<string, string[]> = {
  "app/[locale]/dashboard/streamer/StreamerProfileHeader.tsx": ["user.avatarUrl"],
  "app/[locale]/dashboard/streamer/videos/ClipCards.tsx": ["c.thumbnailUrl"],
  "app/[locale]/dashboard/streamer/videos/VideoCards.tsx": ["v.thumbnailUrl"],
  "app/[locale]/dashboard/viewer/ViewerChannelCard.tsx": ["buildAvatarUrl(channel)"],
  "app/[locale]/dashboard/viewer/ViewerUserHeader.tsx": ["viewerUser.avatarUrl"],
  "app/[locale]/dashboard/viewer/[channelId]/ChannelProfileHeader.tsx": ["buildAvatarUrl(channel)"],
  "features/streamer-dashboard/components/GameCategoryField.tsx": ["game.boxArtUrl"],
  "features/viewer-dashboard/components/ChannelVideosSection.tsx": [
    "clip.thumbnailUrl",
    'video.thumbnailUrl.replace("%{width}","320").replace("%{height}","180")',
  ],
  "features/viewer-settings/components/ProfileSection.tsx": ["viewerUser.avatarUrl"],
};

// next/image 與 legacy/future 等中間段變體；exact 尾段，不誤抓 next/images
const NEXT_IMAGE_SPECIFIER = /^next\/(?:[^/]+\/)*image$/;

type NextImageScan = { srcs: string[]; unsupported: string[] };

/**
 * ABF 偵測器（fail-closed，兩條守恆規則）：
 * 1. 模組引用（import/export-from/dynamic import/require/import-equals）的
 *    specifier 符合 next/.../image 時，只接受 import type 與
 *    `import X from "next/image"` 純 default import（X 可改名）；
 *    legacy/future、named（getImageProps）、namespace、re-export、
 *    dynamic import、require、side-effect import 一律 unsupported。
 * 2. binding X 在檔內的每個參照只能是該 import 或 JSX 標籤名；
 *    別名、createElement、export { X }、遮蔽宣告一律 unsupported。
 *    每個 <X> 須恰有一個有值的 src 且零 spread（spread 不論位置都可能
 *    帶入/覆寫 src，無法靜態證明內容，一律 unsupported）。
 * 用 TS AST 而非 regex：註解/字串裡的假 import 不誤判，src 表達式的
 * 巢狀括號與折行（移除全部空白正規化）都正確處理。
 */
function scanNextImage(fileName: string, text: string): NextImageScan {
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const srcs: string[] = [];
  const unsupported: string[] = [];
  const bindings = new Set<string>();
  const flag = (node: ts.Node, reason: string) => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    unsupported.push(`${line + 1}:${character + 1} ${reason}`);
  };
  const specifierText = (node: ts.Node | undefined): string | null =>
    node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      ? node.text
      : null;

  const collectReferences = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const specifier = specifierText(node.moduleSpecifier);
      if (specifier !== null && NEXT_IMAGE_SPECIFIER.test(specifier)) {
        const clause = node.importClause;
        const named = clause?.namedBindings;
        const inlineTypeOnly =
          named !== undefined &&
          ts.isNamedImports(named) &&
          named.elements.length > 0 &&
          named.elements.every((element) => element.isTypeOnly);
        if (clause?.isTypeOnly || (!clause?.name && inlineTypeOnly)) {
          // 純 type import 不渲染圖片，放行不計
        } else if (specifier === "next/image" && clause?.name && !named) {
          bindings.add(clause.name.text);
        } else {
          flag(
            node,
            `不支援的 ${specifier} import 形式（只接受純 default import，type import 另行一行）`
          );
        }
      }
    } else if (ts.isExportDeclaration(node)) {
      const specifier = specifierText(node.moduleSpecifier);
      if (specifier !== null && NEXT_IMAGE_SPECIFIER.test(specifier)) {
        flag(node, `不支援 re-export ${specifier}（呼叫端將繞過使用處清單）`);
      }
    } else if (ts.isImportEqualsDeclaration(node)) {
      const specifier = ts.isExternalModuleReference(node.moduleReference)
        ? specifierText(node.moduleReference.expression)
        : null;
      if (specifier !== null && NEXT_IMAGE_SPECIFIER.test(specifier)) {
        flag(node, `不支援 import-equals 載入 ${specifier}`);
      }
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isDynamicImport || isRequire) {
        const specifier = specifierText(node.arguments[0]);
        if (specifier !== null && NEXT_IMAGE_SPECIFIER.test(specifier)) {
          flag(
            node,
            `不支援以 ${isDynamicImport ? "dynamic import" : "require"} 載入 ${specifier}`
          );
        }
      }
    }
    node.forEachChild(collectReferences);
  };
  collectReferences(sourceFile);

  if (bindings.size > 0) {
    const collectUsages = (node: ts.Node): void => {
      if (
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        ts.isIdentifier(node.tagName) &&
        bindings.has(node.tagName.text)
      ) {
        const attributes = node.attributes.properties;
        if (attributes.some((attribute) => ts.isJsxSpreadAttribute(attribute))) {
          flag(node, `<${node.tagName.text}> 帶 spread（可能帶入或覆寫 src）`);
        }
        const srcAttributes = attributes.filter(
          (attribute): attribute is ts.JsxAttribute =>
            ts.isJsxAttribute(attribute) &&
            ts.isIdentifier(attribute.name) &&
            attribute.name.text === "src"
        );
        if (srcAttributes.length !== 1) {
          flag(node, `<${node.tagName.text}> 須恰有一個 src 屬性`);
        } else {
          const initializer = srcAttributes[0].initializer;
          const expression =
            initializer && ts.isJsxExpression(initializer) ? initializer.expression : initializer;
          if (!expression) {
            flag(node, `<${node.tagName.text}> 的 src 無值`);
          } else {
            // 移除全部空白：prettier 折行不假紅（字串字面量內的空白一併移除，
            // 只影響登記字串本身，比對仍一致）
            srcs.push(expression.getText(sourceFile).replace(/\s+/g, ""));
          }
        }
      }
      if (ts.isIdentifier(node) && bindings.has(node.text) && node.parent) {
        const parent = node.parent;
        const isImportBinding = ts.isImportClause(parent) && parent.name === node;
        const isJsxTagName =
          (ts.isJsxSelfClosingElement(parent) ||
            ts.isJsxOpeningElement(parent) ||
            ts.isJsxClosingElement(parent)) &&
          parent.tagName === node;
        // 非參照位置（屬性名/物件鍵/匯出名/標籤）不算使用 binding
        const isNonReferenceName =
          ((ts.isPropertyAccessExpression(parent) ||
            ts.isJsxAttribute(parent) ||
            ts.isPropertyAssignment(parent) ||
            ts.isMethodDeclaration(parent) ||
            ts.isPropertyDeclaration(parent) ||
            ts.isGetAccessorDeclaration(parent) ||
            ts.isSetAccessorDeclaration(parent)) &&
            parent.name === node) ||
          (ts.isQualifiedName(parent) && parent.right === node) ||
          // export { Foo as Image } 的 Image 只是匯出名；export { Image } 是參照，要擋
          (ts.isExportSpecifier(parent) &&
            parent.name === node &&
            parent.propertyName !== undefined) ||
          ((ts.isLabeledStatement(parent) ||
            ts.isBreakStatement(parent) ||
            ts.isContinueStatement(parent)) &&
            parent.label === node);
        if (!isImportBinding && !isJsxTagName && !isNonReferenceName) {
          flag(node, `next/image binding ${node.text} 被用於 JSX 標籤以外的位置`);
        }
      }
      node.forEachChild(collectUsages);
    };
    collectUsages(sourceFile);
  }

  return { srcs: srcs.sort(), unsupported };
}

describe("scanNextImage detector (ABF)", () => {
  const scan = (code: string) => scanNextImage("fixture.tsx", code);

  it("single-quote import with renamed binding is extracted", () => {
    expect(
      scan("import Img from 'next/image';\nexport const A = () => <Img src={u.avatarUrl} />;")
    ).toEqual({ srcs: ["u.avatarUrl"], unsupported: [] });
  });

  it("two usages with the same src are two entries (no dedup)", () => {
    const result = scan(
      'import Image from "next/image";\n' +
        "export const A = () => (<><Image src={c.thumbnailUrl} /><Image src={c.thumbnailUrl} /></>);"
    );
    expect(result).toEqual({ srcs: ["c.thumbnailUrl", "c.thumbnailUrl"], unsupported: [] });
  });

  it("paired tag with string-literal src is extracted", () => {
    const result = scan(
      'import Image from "next/image";\n' +
        'export const A = () => <Image src="https://static-cdn.jtvnw.net/a.png"></Image>;'
    );
    expect(result).toEqual({
      srcs: ['"https://static-cdn.jtvnw.net/a.png"'],
      unsupported: [],
    });
  });

  it("line-wrapped src expression normalizes to the single-line form", () => {
    const single = scan(
      'import Image from "next/image";\n' +
        'export const A = () => <Image src={v.thumbnailUrl.replace("%{width}", "320")} />;'
    );
    const wrapped = scan(
      'import Image from "next/image";\n' +
        'export const A = () => (\n  <Image\n    src={v.thumbnailUrl\n      .replace("%{width}", "320")}\n  />\n);'
    );
    expect(wrapped).toEqual(single);
    expect(single.srcs).toEqual(['v.thumbnailUrl.replace("%{width}","320")']);
  });

  it("comments, strings, lucide Image and type imports are not usages", () => {
    const result = scan(
      '// import Image from "next/image";\n' +
        'const label = "next/image";\n' +
        'import { Image } from "lucide-react";\n' +
        'import type { ImageProps } from "next/image";\n' +
        'import { type ImageProps as Props } from "next/image";\n' +
        "export const A = () => <Image src={u.avatarUrl} />;"
    );
    expect(result).toEqual({ srcs: [], unsupported: [] });
  });

  it("property names and object keys named like the binding are not references", () => {
    const result = scan(
      'import Image from "next/image";\n' +
        "export const meta = { Image: 1 };\n" +
        "export const other = foo.Image;\n" +
        "export const A = () => <Image src={u.avatarUrl} />;"
    );
    expect(result).toEqual({ srcs: ["u.avatarUrl"], unsupported: [] });
  });

  it.each([
    [
      "legacy image",
      'import Image from "next/legacy/image";\nexport const A = () => <Image src={u.a} />;',
    ],
    [
      "future image",
      'import Image from "next/future/image";\nexport const A = () => <Image src={u.a} />;',
    ],
    ["dynamic import", 'export const load = () => import("next/image");'],
    ["require", 'const Image = require("next/image").default;'],
    ["import-equals", 'import Image = require("next/image");'],
    ["re-export", 'export { default as Image } from "next/image";'],
    ["named getImageProps", 'import { getImageProps } from "next/image";'],
    ["namespace import", 'import * as NI from "next/image";'],
    ["side-effect import", 'import "next/image";'],
    [
      "default plus inline type (must split lines)",
      'import Image, { type ImageProps } from "next/image";\nexport const A = () => <Image src={u.a} />;',
    ],
    [
      "alias assignment",
      'import Image from "next/image";\nconst Img = Image;\nexport const A = () => <Img src={u.a} />;',
    ],
    [
      "createElement",
      'import Image from "next/image";\nexport const A = () => createElement(Image, { src: u.a });',
    ],
    ["export binding", 'import Image from "next/image";\nexport { Image };'],
    [
      "shadowed binding",
      'import Image from "next/image";\nexport const A = (Image: unknown) => <Image src={u.a} />;',
    ],
    [
      "spread after src",
      'import Image from "next/image";\nexport const A = () => <Image src={u.a} {...rest} />;',
    ],
    [
      "spread before src",
      'import Image from "next/image";\nexport const A = () => <Image {...rest} src={u.a} />;',
    ],
    ["missing src", 'import Image from "next/image";\nexport const A = () => <Image alt="x" />;'],
    ["valueless src", 'import Image from "next/image";\nexport const A = () => <Image src />;'],
  ])("unsupported form is flagged: %s", (_name, code) => {
    expect(scan(code).unsupported.length).toBeGreaterThan(0);
  });
});
