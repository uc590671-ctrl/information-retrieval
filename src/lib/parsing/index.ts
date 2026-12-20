/**
 * 文档解析模块公共入口。
 *
 * 调用顺序约定（索引管线）：
 *   detectDocumentType(bytes, filename) → extractDocument(filePath, type)
 *     → validateExtractedContent(extracted) → splitIntoChunks(validated, config)
 *
 * 错误码：
 * - 未知扩展名 / 伪装文件 → UNSUPPORTED_FILE_TYPE（415）
 * - 损坏、空 PDF/DOCX、加密 PDF、大小/页数/字符数超限、明显解析异常 → DOCUMENT_PARSE_FAILED（422）
 * - 无任何可抽取文本（含扫描 PDF）→ NO_EXTRACTABLE_TEXT（422）
 */
export { PARSER_VERSION } from "./version";
export { normalizeText, normalizeSingleLine } from "./normalize";
export { detectLanguage, type LanguageCode } from "./language";
export {
  detectDocumentType,
  SUPPORTED_FILE_EXTENSIONS,
} from "./detect";
export { extractDocument } from "./extract";
export {
  validateExtractedContent,
  MAX_DOCUMENT_PAGES,
  MAX_DOCUMENT_CHARS,
  PARSING_LIMITS,
  NO_EXTRACTABLE_TEXT_MESSAGE,
  NO_EXTRACTABLE_TEXT_SCANNED_PDF_MESSAGE,
} from "./validate";
