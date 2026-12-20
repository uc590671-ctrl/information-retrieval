import { PDFParse, PasswordException } from "pdf-parse";
import type { ExtractedDocument, ExtractedPage } from "@/lib/domain/types";
import { AppError } from "@/lib/domain/errors";
import { normalizeSingleLine, normalizeText } from "./normalize";
import { detectLanguage } from "./language";
import { PARSER_VERSION } from "./version";
import { readFileBytes } from "./read";

export const PDF_ENCRYPTED_MESSAGE =
  "PDF 已加密，当前版本不支持加密文档。请先解除密码保护后重新上传。";
export const PDF_CORRUPT_MESSAGE = "PDF 文件已损坏或无法解析，请确认文件完整后重试。";

function asMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function mapPdfError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const name = error instanceof Error ? error.name : "";
  const message = asMessage(error);
  const encrypted =
    error instanceof PasswordException ||
    /password/i.test(name) ||
    /password|encrypted|decrypt/i.test(message);
  return new AppError(
    "DOCUMENT_PARSE_FAILED",
    encrypted ? PDF_ENCRYPTED_MESSAGE : PDF_CORRUPT_MESSAGE,
    { details: { cause: `${name}: ${message}`.slice(0, 500), encrypted } },
  );
}

function cleanMetadataValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = normalizeSingleLine(value);
  if (!cleaned) return undefined;
  return cleaned.length > 500 ? `${cleaned.slice(0, 500)}…` : cleaned;
}

/**
 * PDF 抽取：pdf-parse v2 `new PDFParse({ data })` → `getText()` → 逐页文本。
 * - pages[].num 为 1 起始页码，原样写入 pageNumber；
 * - 纯空白页被丢弃，但 metadata.pageCount 保留 PDF 物理总页数；
 * - 加密/损坏/空文件 → DOCUMENT_PARSE_FAILED；扫描件（无文本层）返回空 pages，
 *   由 validateExtractedContent 抛 NO_EXTRACTABLE_TEXT（提示不支持 OCR）。
 * - finally 中始终 destroy()，避免 pdf.js worker 资源泄漏。
 */
export async function extractPdf(filePath: string): Promise<ExtractedDocument> {
  let bytes: Uint8Array;
  try {
    bytes = await readFileBytes(filePath);
  } catch (error) {
    throw mapPdfError(error);
  }
  if (bytes.byteLength === 0) {
    throw new AppError("DOCUMENT_PARSE_FAILED", "PDF 文件为空或已损坏，无法解析。");
  }

  let parser: PDFParse | undefined;
  try {
    parser = new PDFParse({ data: bytes, verbosity: 0 });
    const textResult = await parser.getText();

    let info: Awaited<ReturnType<PDFParse["getInfo"]>> | undefined;
    try {
      info = await parser.getInfo();
    } catch {
      // 元数据是尽力而为，不影响正文抽取。
      info = undefined;
    }

    const totalFromText = typeof textResult.total === "number" ? textResult.total : undefined;
    const totalFromInfo = info && typeof info.total === "number" ? info.total : undefined;
    const rawPages = Array.isArray(textResult.pages) ? [...textResult.pages] : [];
    rawPages.sort((a, b) => (a?.num ?? 0) - (b?.num ?? 0));

    const pages: ExtractedPage[] = [];
    let blankPages = 0;
    rawPages.forEach((page, index) => {
      const rawText = typeof page?.text === "string" ? page.text : "";
      // 页码以 pdf-parse 的 num 为准（1 起始）；异常时退回顺序号。
      const pageNumber =
        typeof page?.num === "number" && Number.isFinite(page.num) && page.num > 0
          ? Math.trunc(page.num)
          : index + 1;
      const text = normalizeText(rawText);
      if (!text) {
        blankPages += 1;
        return;
      }
      pages.push({ pageNumber, text });
    });

    const pageCount = totalFromText ?? totalFromInfo ?? rawPages.length;
    const joined = pages.map((page) => page.text).join("\n");
    const language = detectLanguage(joined);
    const metadata: ExtractedDocument["metadata"] = { pageCount };
    if (info) {
      const pdfInfo = (info.info ?? {}) as Record<string, unknown>;
      const title = cleanMetadataValue(pdfInfo.Title ?? pdfInfo.title);
      const author = cleanMetadataValue(pdfInfo.Author ?? pdfInfo.author);
      if (title) metadata.title = title;
      if (author) metadata.author = author;
    }
    if (language !== "unknown") metadata.language = language;

    const warnings: string[] = [];
    if (pages.length === 0) {
      warnings.push(
        "PDF 未包含可抽取的文本层（可能是扫描件/图片型 PDF）；当前版本不支持 OCR。",
      );
    } else if (blankPages > 0) {
      warnings.push(
        `PDF 共 ${pageCount} 页，其中 ${blankPages} 页未提取到文本（可能是图片页或空白页）。`,
      );
    }

    return {
      pages,
      metadata,
      documentType: "pdf",
      parserVersion: PARSER_VERSION,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (error) {
    throw mapPdfError(error);
  } finally {
    if (parser) {
      try {
        await parser.destroy();
      } catch {
        // 忽略销毁阶段错误，不覆盖原始解析结果/错误。
      }
    }
  }
}
