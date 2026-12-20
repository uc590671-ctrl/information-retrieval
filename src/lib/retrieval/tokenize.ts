import { detectLanguage, type LanguageCode } from "@/lib/parsing/language";

/**
 * BM25 分词流水线（文档与查询共用同一配置/版本）：
 *   Unicode NFKC 规范化
 *   -> 语言识别（可显式指定）
 *   -> Intl.Segmenter 按语言做中文/英文词级切分
 *   -> 拉丁字母统一小写
 *   -> 可配置的常见停用词过滤（保留数字、型号、否定词与专名）
 *
 * 注意：不是"空格切词"。中文使用 ICU 词典分词（Intl.Segmenter），
 * 不可用时不会伪装成中文 BM25 已正确支持。
 */

export const BM25_TOKENIZER_NAME = "nfkc-intl-segmenter";
export const BM25_TOKENIZER_VERSION = "nfkc+intl-segmenter+lower+stopwords-v1";

/** 轻量停用词表：只去掉高频虚词，保留否定词（不/没有/not 等）与数字。 */
export const BM25_STOPWORDS: ReadonlySet<string> = new Set([
  "的",
  "了",
  "和",
  "是",
  "在",
  "我",
  "有",
  "就",
  "人",
  "都",
  "一",
  "一个",
  "上",
  "也",
  "很",
  "到",
  "说",
  "要",
  "去",
  "你",
  "会",
  "着",
  "看",
  "好",
  "自己",
  "这",
  "那",
  "之",
  "与",
  "及",
  "或",
  "而",
  "被",
  "把",
  "为",
  "对",
  "中",
  "等",
  "能",
  "可以",
  "吗",
  "呢",
  "啊",
  "吧",
  "the",
  "a",
  "an",
  "and",
  "or",
  "of",
  "to",
  "in",
  "on",
  "for",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "it",
  "this",
  "that",
  "with",
  "as",
  "at",
  "by",
  "from",
  "but",
  "if",
  "then",
  "so",
  "we",
  "you",
  "they",
  "he",
  "she",
  "i",
  "的",
  "地",
  "得",
  "过",
  "还",
  "并",
  "且",
  "则",
  "即",
]);

export interface Bm25TokenizeOptions {
  /** 是否过滤停用词，默认 true。索引与查询必须一致。 */
  stopwords?: boolean;
}

/** NFKC 规范化（用于索引与查询，展示文本保留原文）。 */
export function normalizeBm25Text(text: string): string {
  return text.normalize("NFKC");
}

function localeFor(language: LanguageCode | undefined, text: string): string {
  const lang = language ?? detectLanguage(text);
  if (lang === "zh") return "zh";
  if (lang === "ja") return "ja";
  if (lang === "ko") return "ko";
  return "en";
}

export function tokenizeForBm25(
  text: string,
  language?: LanguageCode,
  options: Bm25TokenizeOptions = {},
): string[] {
  if (!text) return [];
  const normalized = normalizeBm25Text(text);
  const locale = localeFor(language, normalized);
  let segmenter: Intl.Segmenter;
  try {
    segmenter = new Intl.Segmenter(locale, { granularity: "word" });
  } catch {
    // 运行时缺少 Intl.Segmenter 时不能悄悄按空格切中文：明确抛错。
    throw new Error("当前运行时不支持 Intl.Segmenter，无法进行中文 BM25 分词。");
  }
  const stopwords = options.stopwords !== false;
  const tokens: string[] = [];
  for (const part of segmenter.segment(normalized)) {
    if (!part.isWordLike) continue;
    const cleaned = part.segment
      .normalize("NFKC")
      .toLowerCase()
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (!cleaned) continue;
    if (stopwords && BM25_STOPWORDS.has(cleaned)) continue;
    tokens.push(cleaned);
  }
  return tokens;
}

/** 词频统计：返回 term -> tf。 */
export function termFrequency(tokens: string[]): Map<string, number> {
  const freq = new Map<string, number>();
  for (const token of tokens) {
    freq.set(token, (freq.get(token) ?? 0) + 1);
  }
  return freq;
}

/** 查询词项：保序去重（每个词项只计一次，不乘查询词频）。 */
export function uniqueQueryTerms(tokens: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of tokens) {
    if (!seen.has(token)) {
      seen.add(token);
      result.push(token);
    }
  }
  return result;
}
