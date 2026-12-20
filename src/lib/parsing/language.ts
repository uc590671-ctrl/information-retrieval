/**
 * 轻量语言识别：仅用于 tokenizer 与切分提示，不作为内容过滤条件。
 * 极短文本或无法判断时返回 "unknown"。
 */
export type LanguageCode = "zh" | "en" | "ja" | "ko" | "unknown";

export function detectLanguage(text: string): LanguageCode {
  const sample = text.slice(0, 4000);
  if (!sample.trim()) return "unknown";
  let han = 0;
  let kana = 0;
  let hangul = 0;
  let latin = 0;
  let other = 0;
  for (const ch of sample) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x4e00 && cp <= 0x9fff) han += 1;
    else if (cp >= 0x3040 && cp <= 0x30ff) kana += 1;
    else if (cp >= 0xac00 && cp <= 0xd7af) hangul += 1;
    else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) latin += 1;
    else if (/[\p{L}\p{N}]/u.test(ch)) other += 1;
  }
  const letters = han + kana + hangul + latin + other;
  if (letters === 0) return "unknown";
  // 日文常混合假名与汉字，优先判断假名。
  if (kana / letters > 0.05) return "ja";
  if (hangul / letters > 0.2) return "ko";
  if (han / letters > 0.2) return "zh";
  if (latin / letters > 0.5) return "en";
  return "unknown";
}
