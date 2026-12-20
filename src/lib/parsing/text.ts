import path from "node:path";
import type { ExtractedDocument, ExtractedPage } from "@/lib/domain/types";
import { AppError } from "@/lib/domain/errors";
import { detectBom, hasExcessiveControls, looksLikeBinaryText } from "./binary";
import { normalizeText } from "./normalize";
import { detectLanguage } from "./language";
import { PARSER_VERSION } from "./version";
import { readFileBytes } from "./read";

export type TextEncoding = "utf-8" | "utf-16le" | "utf-16be" | "gb18030";

export interface DecodedText {
  text: string;
  encoding: TextEncoding;
  warning?: string;
}

const BINARY_MESSAGE = "文本文件包含二进制内容（NUL 或大量控制字符），无法按纯文本解析。";
const DECODE_FAILED_MESSAGE =
  "文本文件编码无法识别（不是有效的 UTF-8 或 GB18030），无法解析。请转换为 UTF-8 后重试。";
const UTF32_MESSAGE = "暂不支持 UTF-32 编码的文本文件，请转换为 UTF-8 后重试。";

function decodeOrThrow(label: string, bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function assertDecodedLooksTextual(text: string): void {
  if (hasExcessiveControls(text)) {
    throw new AppError("DOCUMENT_PARSE_FAILED", BINARY_MESSAGE);
  }
}

/**
 * 安全解码 TXT / Markdown 字节：
 * 1. BOM 优先：UTF-8 BOM、UTF-16 LE/BE BOM（UTF-32 明确报不支持）；
 * 2. 无 BOM：先做明显二进制检测（NUL / 控制字符），再严格 UTF-8 解码；
 * 3. UTF-8 失败时回退 GB18030（带 warning，提示按 GB18030 解码）；
 * 4. 全部失败 → DOCUMENT_PARSE_FAILED，绝不使用 replacement character 静默伪造文本。
 */
export function decodeTextBytes(bytes: Uint8Array): DecodedText {
  const bom = detectBom(bytes);
  if (bom === "utf-32le" || bom === "utf-32be") {
    throw new AppError("DOCUMENT_PARSE_FAILED", UTF32_MESSAGE);
  }
  if (bom) {
    const label = bom === "utf-8" ? "utf-8" : bom;
    const text = decodeOrThrow(label, bytes);
    if (text === undefined) {
      throw new AppError("DOCUMENT_PARSE_FAILED", DECODE_FAILED_MESSAGE);
    }
    assertDecodedLooksTextual(text);
    return { text, encoding: bom };
  }

  if (looksLikeBinaryText(bytes)) {
    throw new AppError("DOCUMENT_PARSE_FAILED", BINARY_MESSAGE);
  }

  const utf8 = decodeOrThrow("utf-8", bytes);
  if (utf8 !== undefined) {
    assertDecodedLooksTextual(utf8);
    return { text: utf8, encoding: "utf-8" };
  }

  const gb = decodeOrThrow("gb18030", bytes);
  if (gb !== undefined) {
    assertDecodedLooksTextual(gb);
    return {
      text: gb,
      encoding: "gb18030",
      warning: "文件不是有效的 UTF-8 编码，已按 GB18030 解码。",
    };
  }

  throw new AppError("DOCUMENT_PARSE_FAILED", DECODE_FAILED_MESSAGE);
}

const ATX_HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
const LIST_LIKE = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+\S/;

/**
 * 提取 Markdown 标题文本（ATX 与 Setext），用于 ExtractedPage.headings 与标题回退。
 * 标题正文仍原样保留在 page.text 中（`# ...` 行不删除）。
 */
export function collectMarkdownHeadings(text: string): string[] {
  const headings: string[] = [];
  const lines = text.split("\n");
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    // 代码围栏内的行（含 `# 注释`）不是标题；与 chunking 的块解析保持一致。
    if (fence !== undefined) {
      const trimmed = line.trim();
      if (trimmed.length >= fence.length && [...trimmed].every((ch) => ch === fence![0])) {
        fence = undefined;
      }
      continue;
    }
    const fenceOpen = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceOpen) {
      fence = fenceOpen[1]!;
      continue;
    }
    const atx = ATX_HEADING.exec(line);
    if (atx) {
      const headingText = atx[2]!.replace(/[ \t]+#+[ \t]*$/, "").trim();
      if (headingText) headings.push(headingText);
      continue;
    }
    if (!line.trim() || LIST_LIKE.test(line) || line.includes("|")) continue;
    if (i + 1 < lines.length && SETEXT_UNDERLINE.test(lines[i + 1]!)) {
      const next = lines[i + 1]!.trim();
      // 避免把 "---" 分隔线（上一行为空的情况不会走到这里）误判为标题。
      if (next.startsWith("=") || next.startsWith("-")) {
        headings.push(line.trim());
        i += 1;
      }
    }
  }
  return headings;
}

/**
 * TXT / Markdown 抽取：安全解码 → normalizeText → 单个无 pageNumber 页面。
 * Markdown 的 `#` 标题结构与原文顺序保留；空/纯空白内容返回空 pages，
 * 由 validateExtractedContent 统一抛 NO_EXTRACTABLE_TEXT。
 */
export async function extractTextDocument(
  filePath: string,
  documentType: "txt" | "markdown",
): Promise<ExtractedDocument> {
  const bytes = await readFileBytes(filePath);
  const decoded = decodeTextBytes(bytes);
  const text = normalizeText(decoded.text);
  const headings = documentType === "markdown" ? collectMarkdownHeadings(text) : [];
  const language = detectLanguage(text);

  const baseTitle = path.basename(filePath).replace(/\.[^.]+$/, "").trim();
  const title = (documentType === "markdown" ? headings[0] : undefined) ?? (baseTitle || undefined);

  const pages: ExtractedPage[] = [];
  if (text) {
    pages.push({
      text,
      ...(headings.length > 0 ? { headings } : {}),
    });
  }

  const metadata: ExtractedDocument["metadata"] = { pageCount: pages.length };
  if (title) metadata.title = title;
  if (language !== "unknown") metadata.language = language;

  const warnings: string[] = [];
  if (decoded.warning) warnings.push(decoded.warning);
  if (!text) warnings.push("文本文件为空或仅包含空白字符。");

  return {
    pages,
    metadata,
    documentType,
    parserVersion: PARSER_VERSION,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
