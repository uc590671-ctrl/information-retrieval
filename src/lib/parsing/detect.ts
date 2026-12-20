import path from "node:path";
import type { DocumentType } from "@/lib/domain/types";
import { AppError } from "@/lib/domain/errors";
import {
  detectBom,
  hasPdfHeader,
  isOleLike,
  isZipLike,
  looksLikeBinaryText,
} from "./binary";

/**
 * 文件扩展名 → 文档类型。MIME 不参与判断（客户端 MIME 不可信）。
 * 未知扩展名或内容签名与扩展名不符（伪装文件）→ UNSUPPORTED_FILE_TYPE；
 * 签名正确但文件为空/损坏/加密 → DOCUMENT_PARSE_FAILED。
 */
const EXTENSION_TO_TYPE: Readonly<Record<string, DocumentType>> = {
  ".pdf": "pdf",
  ".docx": "docx",
  ".txt": "txt",
  ".md": "markdown",
  ".markdown": "markdown",
};

/** 与 config/limits.ts 中 upload.allowedExtensions 保持一致。 */
export const SUPPORTED_FILE_EXTENSIONS = [".pdf", ".docx", ".txt", ".md", ".markdown"] as const;

function asciiBytes(bytes: Uint8Array): string {
  // 只用于在原始字节中搜索 ASCII 签名/关键字，不做字符解码。
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
}

function unsupported(message: string, details?: Record<string, unknown>): AppError {
  return new AppError("UNSUPPORTED_FILE_TYPE", message, details ? { details } : undefined);
}

function parseFailed(message: string, details?: Record<string, unknown>): AppError {
  return new AppError("DOCUMENT_PARSE_FAILED", message, details ? { details } : undefined);
}

function extensionOf(filename: string): string {
  return path.extname((filename ?? "").trim()).toLowerCase();
}

/**
 * 结合扩展名与文件签名识别文档类型：pdf / docx / txt / markdown。
 *
 * - 不读取 MIME；伪造扩展名（如文本改名 .pdf、xlsx 改名 .docx）→ UNSUPPORTED_FILE_TYPE；
 * - PDF 以 `%PDF-x.y` 签名识别；DOCX 需为 ZIP 且含 `word/document.xml`；
 * - TXT / Markdown 不能是 PDF/ZIP/OLE 等其他格式，也不能含 NUL/大量控制字符；
 * - 加密 PDF、空 PDF/DOCX、截断的 PDF/DOCX 等 → DOCUMENT_PARSE_FAILED。
 *
 * 这是同步的轻量结构检查；更深入的解析错误由 extractDocument 抛出（同样映射为
 * DOCUMENT_PARSE_FAILED）。
 */
export function detectDocumentType(bytes: Uint8Array, filename: string): DocumentType {
  if (!(bytes instanceof Uint8Array)) {
    throw new AppError("INVALID_REQUEST", "文件内容必须是 Uint8Array。");
  }
  const ext = extensionOf(filename);
  const type = EXTENSION_TO_TYPE[ext];
  if (!type) {
    throw unsupported(
      ext
        ? `不支持的文件类型（${ext}）。仅支持 PDF、DOCX、TXT 与 Markdown（.md / .markdown）。`
        : "无法识别文件类型：缺少受支持的扩展名。仅支持 PDF、DOCX、TXT 与 Markdown（.md / .markdown）。",
      { extension: ext || null },
    );
  }

  const length = bytes.byteLength;

  if (type === "pdf") {
    if (length === 0) {
      throw parseFailed("PDF 文件为空或已损坏，无法解析。");
    }
    if (!hasPdfHeader(bytes)) {
      throw unsupported("文件扩展名为 .pdf，但内容不是有效的 PDF（文件签名不匹配）。");
    }
    const raw = asciiBytes(bytes);
    // 标准安全处理器会在 trailer 中写入 /Encrypt（直接字典或间接引用）。
    if (/\/Encrypt\s*(?:<<|\d+\s+\d+\s+R)/.test(raw)) {
      throw parseFailed("PDF 已加密，当前版本不支持加密 PDF。请先解除密码保护后重新上传。");
    }
    if (!raw.includes("%%EOF")) {
      throw parseFailed("PDF 文件已损坏或不完整（缺少结束标记），无法解析。");
    }
    return "pdf";
  }

  if (type === "docx") {
    if (length === 0) {
      throw parseFailed("DOCX 文件为空或已损坏，无法解析。");
    }
    if (isOleLike(bytes)) {
      throw parseFailed(
        "DOCX 已加密或为旧版 .doc 格式，当前版本不支持。请另存为未加密的 .docx 后重试。",
      );
    }
    if (!isZipLike(bytes)) {
      throw unsupported("文件扩展名为 .docx，但内容不是有效的 DOCX（文件签名不匹配）。");
    }
    const raw = asciiBytes(bytes);
    const hasDocumentEntry = raw.includes("word/document.xml");
    const hasEndOfCentralDirectory = raw.includes("PK\u0005\u0006");
    if (hasDocumentEntry) {
      if (!hasEndOfCentralDirectory) {
        throw parseFailed("DOCX 文件已损坏或不完整，无法解析。");
      }
      return "docx";
    }
    if (!hasEndOfCentralDirectory) {
      throw parseFailed("DOCX 文件已损坏或不完整，无法解析。");
    }
    throw unsupported(
      "文件扩展名为 .docx，但内容不是 Word 文档（缺少 word/document.xml）。",
    );
  }

  // txt / markdown：没有魔数，但必须排除其他已知格式的伪装文件。
  if (hasPdfHeader(bytes)) {
    throw unsupported("文件内容实际为 PDF，与文本扩展名不符。");
  }
  if (isZipLike(bytes) || isOleLike(bytes)) {
    throw unsupported("文件内容不是纯文本，与文本扩展名不符。");
  }
  if (length === 0) {
    // 空文本文件类型可识别；内容非空校验由 validateExtractedContent 负责（NO_EXTRACTABLE_TEXT）。
    return type;
  }
  const bom = detectBom(bytes);
  if (bom === "utf-32le" || bom === "utf-32be") {
    throw parseFailed("暂不支持 UTF-32 编码的文本文件，请转换为 UTF-8 后重试。");
  }
  if (looksLikeBinaryText(bytes)) {
    throw parseFailed("文本文件包含二进制内容（NUL 或大量控制字符），无法按纯文本解析。");
  }
  return type;
}
