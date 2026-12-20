/**
 * 文件签名 / 编码探测辅助。只处理字节，不做完整解析，供 detect 与 text 解码共用。
 */

export type BomKind = "utf-8" | "utf-16le" | "utf-16be" | "utf-32le" | "utf-32be";

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.byteLength < signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) return false;
  }
  return true;
}

export function detectBom(bytes: Uint8Array): BomKind | undefined {
  // UTF-32 BOM 必须先于 UTF-16 检查（FF FE 00 00 以 FF FE 开头）。
  if (startsWith(bytes, [0xff, 0xfe, 0x00, 0x00])) return "utf-32le";
  if (startsWith(bytes, [0x00, 0x00, 0xfe, 0xff])) return "utf-32be";
  if (startsWith(bytes, [0xef, 0xbb, 0xbf])) return "utf-8";
  if (startsWith(bytes, [0xff, 0xfe])) return "utf-16le";
  if (startsWith(bytes, [0xfe, 0xff])) return "utf-16be";
  return undefined;
}

/** 文件是否以 PDF 头开始（PDF 规范允许头位于前 1024 字节内）。 */
export function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 1024);
  let ascii = "";
  for (let i = 0; i < limit; i += 1) ascii += String.fromCharCode(bytes[i]!);
  return /%PDF-\d\.\d/.test(ascii);
}

/** ZIP 本地文件头 / 空档案 / 分卷标记。 */
export function isZipLike(bytes: Uint8Array): boolean {
  return (
    startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWith(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWith(bytes, [0x50, 0x4b, 0x07, 0x08])
  );
}

/** OLE Compound File：旧版 .doc / 加密的 Office 文档容器。 */
export function isOleLike(bytes: Uint8Array): boolean {
  return startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
}

/**
 * 明显的二进制内容判定（仅用于无 UTF-16/UTF-32 BOM 的字节）：
 * - 含 NUL 字节；
 * - 控制字符（不含 \t \n \v \f \r）达到一定数量且占比超过 1%。
 *
 * 高字节（GBK/GB18030 等）不视为二进制；是否可解码由 text 解码器尝试。
 */
export function looksLikeBinaryText(bytes: Uint8Array): boolean {
  const bom = detectBom(bytes);
  if (bom === "utf-16le" || bom === "utf-16be" || bom === "utf-32le" || bom === "utf-32be") {
    return false;
  }
  const sampleLength = Math.min(bytes.byteLength, 8192);
  if (sampleLength === 0) return false;
  let nul = 0;
  let control = 0;
  for (let i = 0; i < sampleLength; i += 1) {
    const b = bytes[i]!;
    if (b === 0) {
      nul += 1;
    } else if (b < 0x09 || (b > 0x0d && b < 0x20) || b === 0x7f) {
      control += 1;
    }
  }
  if (nul > 0) return true;
  return control >= 8 && control / sampleLength > 0.01;
}

/**
 * 解码后的文本是否包含大量控制字符（主要针对携带 BOM 的 UTF-16 二进制伪装）。
 */
export function hasExcessiveControls(text: string): boolean {
  const sample = text.slice(0, 16384);
  if (sample.length === 0) return false;
  let control = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const code = sample.charCodeAt(i);
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0b && code !== 0x0c && code !== 0x0d) ||
      code === 0x7f
    ) {
      control += 1;
    }
  }
  return control >= 8 && control / sample.length > 0.01;
}
