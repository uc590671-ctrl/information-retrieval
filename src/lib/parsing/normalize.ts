/**
 * 文本规范化：所有解析结果与 chunk 文本共用的唯一入口。
 *
 * 规则（与《函数与算法规格.md》§2 一致）：
 * 1. 统一换行：CRLF / CR / U+2028 / U+2029 / NEL / form-feed → LF；
 * 2. Unicode NFKC 规范化（全角字母数字 → 半角、兼容字符归一）；
 * 3. 删除不可见控制字符（C0/C1 控制符、零宽字符、BOM、软连字符、双向控制符），
 *    但保留换行符 `\n` 与制表符 `\t`；
 * 4. 行内连续空白（空格、制表符、NBSP、全角空格等）折叠为一个普通空格，行首尾去空白；
 * 5. 连续空行折叠为一个空行，保留段落边界；
 * 6. 去掉首尾空白。不会把全文压成一行，也不会删除句读标点（NFKC 会把部分全角标点
 *    规范为对应的半角字符，例如 `，` → `,`，但 `。`、`、`、`《》`、`“”` 等保持原样）。
 *
 * 幂等：normalizeText(normalizeText(x)) === normalizeText(x)。
 */

/** 控制字符（保留 \n 与 \t；\r 已在换行统一阶段处理）。 */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** 不可见格式字符：软连字符、零宽字符、BOM、双向控制符等。 */
const INVISIBLE_CHARS =
  /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/** 行内空白（不含换行）折叠为单个普通空格。制表符也归入空白折叠。 */
const INLINE_WHITESPACE = /[^\S\n]+/g;

export function normalizeText(text: string): string {
  if (typeof text !== "string" || text.length === 0) return "";

  let out = text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u2028\u2029\u0085]/g, "\n")
    .replace(/\f/g, "\n");

  out = out.normalize("NFKC");
  out = out.replace(CONTROL_CHARS, "").replace(INVISIBLE_CHARS, "");

  out = out
    .split("\n")
    .map((line) => line.replace(INLINE_WHITESPACE, " ").trim())
    .join("\n");

  // 连续空行折叠为一个空行（保留段落边界）；行尾空白已被去掉。
  out = out.replace(/\n{3,}/g, "\n\n");
  out = out.trim();
  return out;
}

/** 仅折叠单行文本中的空白（用于 metadata 标题/作者等不得含换行的字段）。 */
export function normalizeSingleLine(text: string): string {
  return normalizeText(text).replace(/\s+/g, " ").trim();
}
