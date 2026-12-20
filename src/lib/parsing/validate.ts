import type { ExtractedDocument, ExtractedPage } from "@/lib/domain/types";
import { AppError } from "@/lib/domain/errors";
import { normalizeText } from "./normalize";
import { detectLanguage } from "./language";
import { PARSER_VERSION } from "./version";

/** 单文档页数上限（超出报 DOCUMENT_PARSE_FAILED，不静默截断）。 */
export const MAX_DOCUMENT_PAGES = 2000;
/** 单文档规范化后字符数上限（UTF-16 code unit 计；超出报 DOCUMENT_PARSE_FAILED）。 */
export const MAX_DOCUMENT_CHARS = 5_000_000;

export const PARSING_LIMITS = {
  maxPages: MAX_DOCUMENT_PAGES,
  maxChars: MAX_DOCUMENT_CHARS,
  /** 无法识别字符（U+FFFD）占比超过该阈值且数量较多时，视为明显解析异常。 */
  maxReplacementRatio: 0.3,
  maxReplacementMinCount: 20,
} as const;

export const NO_EXTRACTABLE_TEXT_SCANNED_PDF_MESSAGE =
  "未能从 PDF 中提取到可搜索文本。该 PDF 可能是扫描件（图片型 PDF），当前版本不支持 OCR；请上传包含可选文本层的 PDF。";
export const NO_EXTRACTABLE_TEXT_MESSAGE =
  "未能从文档中提取到可搜索文本：文档为空或仅包含空白字符。";

function emptyContentError(documentType: ExtractedDocument["documentType"]): AppError {
  return new AppError(
    "NO_EXTRACTABLE_TEXT",
    documentType === "pdf" ? NO_EXTRACTABLE_TEXT_SCANNED_PDF_MESSAGE : NO_EXTRACTABLE_TEXT_MESSAGE,
  );
}

/**
 * 校验抽取结果并返回规范化后的新文档（不修改入参）：
 * - 页数 > MAX_DOCUMENT_PAGES 或规范化后字符数 > MAX_DOCUMENT_CHARS → DOCUMENT_PARSE_FAILED；
 * - 无任何非空白字符 → NO_EXTRACTABLE_TEXT（扫描 PDF 消息明确说明不支持 OCR）；
 * - 纯空白页被丢弃；页文本经 normalizeText；明显损坏（大量 U+FFFD）→ DOCUMENT_PARSE_FAILED；
 * - metadata.language 缺失时按正文尽力识别（unknown 不写入），pageCount 缺失时用页数补齐。
 */
export function validateExtractedContent(extracted: ExtractedDocument): ExtractedDocument {
  if (!extracted || !Array.isArray(extracted.pages)) {
    throw new AppError("DOCUMENT_PARSE_FAILED", "解析结果结构无效，无法校验文档内容。");
  }
  const documentType = extracted.documentType;
  if (extracted.pages.length > MAX_DOCUMENT_PAGES) {
    throw new AppError(
      "DOCUMENT_PARSE_FAILED",
      `文档页数（${extracted.pages.length}）超过上限（${MAX_DOCUMENT_PAGES} 页），当前版本不支持处理。请拆分文档后重试。`,
      { details: { pageCount: extracted.pages.length, maxPages: MAX_DOCUMENT_PAGES } },
    );
  }

  const pages: ExtractedPage[] = [];
  let totalChars = 0;
  for (const rawPage of extracted.pages) {
    if (!rawPage || typeof rawPage.text !== "string") {
      throw new AppError("DOCUMENT_PARSE_FAILED", "解析结果中存在无效页面，无法校验文档内容。");
    }
    const text = normalizeText(rawPage.text);
    if (!text) continue;
    totalChars += text.length;
    if (totalChars > MAX_DOCUMENT_CHARS) {
      throw new AppError(
        "DOCUMENT_PARSE_FAILED",
        `文档字符数超过上限（${MAX_DOCUMENT_CHARS.toLocaleString("en-US")} 字符），当前版本不会截断内容。请拆分文档后重试。`,
        { details: { maxChars: MAX_DOCUMENT_CHARS } },
      );
    }
    const headings = Array.isArray(rawPage.headings)
      ? rawPage.headings
          .filter((heading): heading is string => typeof heading === "string")
          .map((heading) => normalizeText(heading).replace(/\s+/g, " ").trim())
          .filter((heading) => heading.length > 0)
      : undefined;
    const page: ExtractedPage = { text };
    if (typeof rawPage.pageNumber === "number" && Number.isFinite(rawPage.pageNumber)) {
      page.pageNumber = rawPage.pageNumber;
    }
    if (headings && headings.length > 0) page.headings = headings;
    pages.push(page);
  }

  if (pages.length === 0) {
    throw emptyContentError(documentType);
  }

  const joined = pages.map((page) => page.text).join("\n");

  // 明显解析异常：大量无法识别的替换字符（例如字体/编码损坏或按错误编码解码）。
  let replacementCount = 0;
  let nonWhitespaceCount = 0;
  for (const ch of joined) {
    if (!/\s/.test(ch)) nonWhitespaceCount += 1;
    if (ch === "\uFFFD") replacementCount += 1;
  }
  if (
    replacementCount >= PARSING_LIMITS.maxReplacementMinCount &&
    replacementCount / Math.max(1, nonWhitespaceCount) > PARSING_LIMITS.maxReplacementRatio
  ) {
    throw new AppError(
      "DOCUMENT_PARSE_FAILED",
      "提取到的文本包含大量无法识别的字符，文件可能已损坏或编码不受支持。请转换文件后重试。",
      { details: { replacementCount, nonWhitespaceCount } },
    );
  }

  const metadata: ExtractedDocument["metadata"] = { ...(extracted.metadata ?? {}) };
  if (!metadata.language) {
    const language = detectLanguage(joined);
    if (language !== "unknown") metadata.language = language;
  }
  if (metadata.pageCount === undefined) metadata.pageCount = pages.length;

  const warnings = Array.isArray(extracted.warnings) ? [...extracted.warnings] : undefined;
  return {
    pages,
    metadata,
    documentType,
    parserVersion: extracted.parserVersion || PARSER_VERSION,
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
  };
}
