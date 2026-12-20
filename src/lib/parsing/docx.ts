import path from "node:path";
import mammoth from "mammoth";
import * as cheerio from "cheerio";
import JSZip from "jszip";
import type { ExtractedDocument, ExtractedPage } from "@/lib/domain/types";
import { AppError } from "@/lib/domain/errors";
import { isZipLike } from "./binary";
import { normalizeSingleLine, normalizeText } from "./normalize";
import { detectLanguage } from "./language";
import { PARSER_VERSION } from "./version";
import { readFileBytes } from "./read";

export const DOCX_CORRUPT_MESSAGE = "DOCX 文件已损坏或无法解析，请确认文件为有效的 .docx 文档。";

interface DocxBlock {
  kind: "heading" | "paragraph" | "list" | "table";
  level?: number;
  text: string;
}

function cleanInline(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "li",
  "tr",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "table",
  "ul",
  "ol",
  "blockquote",
  "pre",
]);

/**
 * 递归收集 HTML 节点的可见文本：
 * - <br> 转为空格；<img>/<script>/<style> 不产生文本（图片不进入可读文本）；
 * - 块级元素两侧补空格，避免相邻段落/单元格文字粘连。
 */
function visibleText(node: any): string {
  if (!node) return "";
  if (node.type === "text") return String(node.data ?? "");
  if (node.type === "tag" || node.type === "script" || node.type === "style") {
    const tag = String(node.name ?? "").toLowerCase();
    if (tag === "br") return " ";
    if (tag === "img" || tag === "script" || tag === "style") return "";
    let out = "";
    for (const child of node.children ?? []) out += visibleText(child);
    if (BLOCK_TAGS.has(tag)) out = ` ${out} `;
    return out;
  }
  let out = "";
  for (const child of node.children ?? []) out += visibleText(child);
  return out;
}

function nodeInlineText(node: any): string {
  return cleanInline(visibleText(node));
}

/** 列表项文本：排除嵌套列表，嵌套列表由调用方递归展开。 */
function listItemOwnText(li: any): string {
  let out = "";
  for (const child of li.children ?? []) {
    if (
      child?.type === "tag" &&
      ["ul", "ol"].includes(String(child.name ?? "").toLowerCase())
    ) {
      continue;
    }
    out += visibleText(child);
  }
  return cleanInline(out);
}

function collectListLines(listNode: any, ordered: boolean): string[] {
  const lines: string[] = [];
  let index = 0;
  for (const child of listNode.children ?? []) {
    if (child?.type !== "tag" || String(child.name ?? "").toLowerCase() !== "li") continue;
    index += 1;
    const own = listItemOwnText(child);
    if (own) lines.push(`${ordered ? `${index}.` : "-"} ${own}`);
    for (const grand of child.children ?? []) {
      if (
        grand?.type === "tag" &&
        ["ul", "ol"].includes(String(grand.name ?? "").toLowerCase())
      ) {
        const nested = collectListLines(grand, String(grand.name).toLowerCase() === "ol");
        // 嵌套列表扁平化为可读行，避免 normalizeText 去掉缩进后层级丢失。
        lines.push(...nested);
      }
    }
  }
  return lines;
}

function collectTableLines($: cheerio.CheerioAPI, tableNode: any): string[] {
  const lines: string[] = [];
  for (const tr of $(tableNode).find("tr").toArray()) {
    const cells = $(tr)
      .children("td, th")
      .toArray()
      .map((cell) => nodeInlineText(cell));
    if (cells.length === 0) continue;
    if (cells.every((cell) => cell.length === 0)) continue;
    lines.push(cells.join(" | "));
  }
  return lines;
}

/**
 * DOCX HTML（mammoth 输出）→ 结构化可读文本。
 * - h1..h6 → `# ...` .. `###### ...`
 * - 段落之间空行分隔；列表保留 `- ` / `1. ` 前缀
 * - 表格每行 → `cell | cell`（单元格内多段文字以空格合并）
 * - fenced/pre 内容原样保留换行；其余按块顺序拼接
 */
export function convertDocxHtmlToStructuredText(html: string): {
  text: string;
  headings: string[];
} {
  const $ = cheerio.load(html);
  const blocks: DocxBlock[] = [];
  const headings: string[] = [];

  const visit = (node: any): void => {
    if (!node) return;
    if (node.type === "text") {
      const text = cleanInline(String(node.data ?? ""));
      if (text) blocks.push({ kind: "paragraph", text });
      return;
    }
    if (node.type !== "tag") {
      for (const child of node.children ?? []) visit(child);
      return;
    }
    const tag = String(node.name ?? "").toLowerCase();
    const headingMatch = /^h([1-6])$/.exec(tag);
    if (headingMatch) {
      const text = nodeInlineText(node);
      if (text) {
        const level = Number(headingMatch[1]);
        headings.push(text);
        blocks.push({ kind: "heading", level, text });
      }
      return;
    }
    if (tag === "p") {
      // 段落内可能包含图片/换行，统一折叠为一行。
      const text = nodeInlineText(node);
      if (text) blocks.push({ kind: "paragraph", text });
      return;
    }
    if (tag === "ul" || tag === "ol") {
      const lines = collectListLines(node, tag === "ol");
      if (lines.length > 0) blocks.push({ kind: "list", text: lines.join("\n") });
      return;
    }
    if (tag === "table") {
      const lines = collectTableLines($, node);
      if (lines.length > 0) blocks.push({ kind: "table", text: lines.join("\n") });
      return;
    }
    if (tag === "pre") {
      // 代码块：保留行结构（行内多余空白由 normalizeText 折叠）。
      const raw = String($(node).text() ?? "").replace(/\r\n?/g, "\n");
      const lines = raw
        .split("\n")
        .map((line) => line.replace(/\s+/g, " ").trim())
        .filter((line) => line.length > 0);
      if (lines.length > 0) blocks.push({ kind: "paragraph", text: lines.join("\n") });
      return;
    }
    if (
      ["div", "section", "article", "main", "header", "footer", "aside", "figure", "dl", "dt", "dd", "blockquote"].includes(
        tag,
      )
    ) {
      for (const child of node.children ?? []) visit(child);
      return;
    }
    if (tag === "hr" || tag === "img" || tag === "script" || tag === "style") return;
    const text = nodeInlineText(node);
    if (text) blocks.push({ kind: "paragraph", text });
  };

  const body = $("body").get(0) ?? $.root().get(0);
  for (const child of body?.children ?? []) visit(child);

  const parts: string[] = [];
  for (const block of blocks) {
    if (block.kind === "heading") {
      parts.push(`${"#".repeat(block.level ?? 1)} ${block.text}`);
    } else {
      parts.push(block.text);
    }
  }
  return { text: normalizeText(parts.join("\n\n")), headings };
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, "&");
}

function xmlTagText(xml: string, tag: string): string | undefined {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, "i").exec(xml);
  if (!match) return undefined;
  const text = normalizeSingleLine(decodeXmlEntities(match[1] ?? ""));
  return text || undefined;
}

/** 尽力而为读取 docProps/core.xml 的标题与作者（失败不影响正文解析）。 */
async function readCoreProperties(
  bytes: Buffer,
): Promise<{ title?: string; author?: string }> {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const core = zip.file("docProps/core.xml");
    if (!core) return {};
    const xml = await core.async("string");
    const title = xmlTagText(xml, "dc:title");
    const author = xmlTagText(xml, "dc:creator");
    return {
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * DOCX 抽取：mammoth.convertToHtml + cheerio 结构化可读文本。
 * 页码不可得 → 单个无 pageNumber 的页面；headings 记录该页出现的标题文本。
 * 标题行以 `# ...` 形式进入正文，切分器据此维护 headingPath。
 */
export async function extractDocx(filePath: string): Promise<ExtractedDocument> {
  const bytes = await readFileBytes(filePath);
  const buffer = Buffer.from(bytes);
  if (buffer.byteLength === 0) {
    throw new AppError("DOCUMENT_PARSE_FAILED", "DOCX 文件为空或已损坏，无法解析。");
  }
  if (!isZipLike(bytes) || !buffer.toString("latin1").includes("word/document.xml")) {
    throw new AppError("DOCUMENT_PARSE_FAILED", DOCX_CORRUPT_MESSAGE);
  }

  let html: string;
  let warnings: string[] = [];
  try {
    const result = await mammoth.convertToHtml(
      { buffer },
      {
        // 不把内嵌图片转成 base64 data URI（避免超大 HTML）；图片不进入可读文本。
        convertImage: mammoth.images.imgElement(async () => ({ src: "" })),
      },
    );
    html = result.value ?? "";
    warnings = (result.messages ?? [])
      .filter((m) => m?.type === "warning" && typeof m.message === "string")
      .map((m) => m.message);
    warnings = [...new Set(warnings)].slice(0, 10);
  } catch (error) {
    throw new AppError("DOCUMENT_PARSE_FAILED", DOCX_CORRUPT_MESSAGE, {
      details: { cause: error instanceof Error ? error.message : String(error) },
    });
  }

  const { text, headings } = convertDocxHtmlToStructuredText(html);
  const core = await readCoreProperties(buffer);
  const baseTitle = path.basename(filePath).replace(/\.[^.]+$/, "").trim();
  const title = core.title ?? headings[0] ?? (baseTitle || undefined);
  const language = detectLanguage(text);

  const pages: ExtractedPage[] = [];
  if (text) {
    pages.push({
      text,
      ...(headings.length > 0 ? { headings } : {}),
    });
  }

  const metadata: ExtractedDocument["metadata"] = { pageCount: pages.length };
  if (title) metadata.title = title;
  if (core.author) metadata.author = core.author;
  if (language !== "unknown") metadata.language = language;

  if (!text) warnings = [...warnings, "DOCX 未包含可提取的文本内容。"];

  return {
    pages,
    metadata,
    documentType: "docx",
    parserVersion: PARSER_VERSION,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
