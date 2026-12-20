import type { DocumentType, ExtractedDocument } from "@/lib/domain/types";
import { AppError } from "@/lib/domain/errors";
import { extractPdf } from "./pdf";
import { extractDocx } from "./docx";
import { extractTextDocument } from "./text";
export { readFileBytes } from "./read";

/**
 * 按文档类型抽取结构化文本，返回有序页面。
 *
 * - PDF：pdf-parse v2，逐页文本 + 1 起始页码；加密/损坏 → DOCUMENT_PARSE_FAILED；
 *   无文本层（扫描件）不在此处报错，由 validateExtractedContent 抛 NO_EXTRACTABLE_TEXT。
 * - DOCX：mammoth → HTML → cheerio → Markdown 风格可读文本（# 标题 / 段落 / 表格行 / 列表）。
 * - TXT / Markdown：BOM 感知的安全解码（UTF-8 → GB18030 回退），保留 Markdown 标题结构。
 */
export async function extractDocument(
  filePath: string,
  documentType: DocumentType,
): Promise<ExtractedDocument> {
  switch (documentType) {
    case "pdf":
      return extractPdf(filePath);
    case "docx":
      return extractDocx(filePath);
    case "txt":
    case "markdown":
      return extractTextDocument(filePath, documentType);
    default:
      throw new AppError(
        "UNSUPPORTED_FILE_TYPE",
        "不支持的文档类型。仅支持 PDF、DOCX、TXT 与 Markdown。",
        { details: { documentType } },
      );
  }
}
