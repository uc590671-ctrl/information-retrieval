import {
  countTokens as gptCountTokens,
  decode as gptDecode,
  encode as gptEncode,
} from "gpt-tokenizer/encoding/o200k_base";
import gptTokenizerPackage from "gpt-tokenizer/package.json";
import { AppError } from "@/lib/domain/errors";

/**
 * 真实 token 计量：使用 gpt-tokenizer 的 o200k_base（GPT-4o / o200k 系列 BPE）。
 * 所有切分（chunk 上限、overlap 尾部）都通过真实 countTokens 校验，不用字符数冒充 token 数。
 */
export const TOKENIZER_NAME = "gpt-o200k";
export const TOKENIZER_ENCODING = "o200k_base";
const GPT_TOKENIZER_PACKAGE_VERSION = String(
  (gptTokenizerPackage as { version?: string }).version ?? "unknown",
);
/** 含编码名与 gpt-tokenizer 包版本；gpt-tokenizer 或编码变化时触发新索引版本。 */
export const TOKENIZER_VERSION = `gpt-tokenizer@${GPT_TOKENIZER_PACKAGE_VERSION}:o200k_base`;

/** 真实 token 数（与 encodeTokens(text).length 一致）。 */
export function countTokens(text: string): number {
  return gptCountTokens(text ?? "");
}

/** 编码为 o200k_base token id 数组（返回副本，调用方可安全修改）。 */
export function encodeTokens(text: string): number[] {
  return [...gptEncode(text ?? "")];
}

/**
 * 将 token id 序列解码为文本。
 * 注意：gpt-tokenizer 的 BPE token 可能包含半个 UTF-8 字符；对从多字节字符中间截断的
 * 单个 token 直接 decode 会产生 U+FFFD。请仅在合法字符边界上使用本函数（如整段编码结果）。
 */
export function decodeTokens(ids: Iterable<number>): string {
  return gptDecode(ids);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** i 之后的下一个 Unicode code point 边界。 */
function nextCodePointIndex(text: string, index: number): number {
  if (index >= text.length) return text.length;
  const code = text.charCodeAt(index);
  if (isHighSurrogate(code) && index + 1 < text.length && isLowSurrogate(text.charCodeAt(index + 1))) {
    return index + 2;
  }
  return index + 1;
}

/** i 之前的上一个 Unicode code point 边界（返回值 < index；index<=0 时返回 0）。 */
function prevCodePointIndex(text: string, index: number): number {
  if (index <= 0) return 0;
  const code = text.charCodeAt(index - 1);
  if (isLowSurrogate(code) && index - 2 >= 0 && isHighSurrogate(text.charCodeAt(index - 2))) {
    return index - 2;
  }
  return index - 1;
}

/** 把可能的“切在代理对中间”的 end 回退到合法 code point 边界（至少保留一个 code point）。 */
function snapEndToCodePoint(text: string, start: number, end: number): number {
  if (end <= start) return nextCodePointIndex(text, start);
  if (
    end < text.length &&
    isLowSurrogate(text.charCodeAt(end)) &&
    isHighSurrogate(text.charCodeAt(end - 1))
  ) {
    return end - 1 > start ? end - 1 : nextCodePointIndex(text, start);
  }
  return end;
}

/**
 * 取 `text` 的**精确后缀**，其真实 token 数 ≤ maxTokens，用于 overlap。
 *
 * 实现：
 * 1. 若全文已 ≤ maxTokens 直接返回全文；
 * 2. 对全文编码，从末尾往前取约 maxTokens 个 token 的切片 decode；若切片起点落在多字节
 *    字符中间，decode 会产生 U+FFFD —— 用 `text.endsWith(candidate)` 精确校验并向后收缩
 *    起点，直到得到原 text 的精确后缀且 `countTokens(candidate) <= maxTokens`；
 * 3. 若 token 切片路线找不到（极少见），回退到字符级二分 + 收缩验证，同样保证精确后缀
 *    与 token 上限，绝不返回含 U+FFFD 的残缺字符。
 *
 * 返回值一定是 text 的精确后缀（UTF-16 code unit 长度连续），且不含被切坏的代理对。
 */
export function takeTokenTail(text: string, maxTokens: number): string {
  if (typeof text !== "string" || text.length === 0) return "";
  if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) return "";
  const limit = Math.floor(maxTokens);
  if (limit <= 0) return "";

  const ids = encodeTokens(text);
  if (ids.length <= limit) return text;

  // 从尾部 limit 个 token 开始（向前多试 8 个，覆盖子串重新分词后 token 数更省的情形）。
  const from = Math.max(0, ids.length - limit - 8);
  for (let tokenStart = from; tokenStart <= ids.length; tokenStart += 1) {
    if (ids.length - tokenStart > limit + 8) continue;
    const candidate = decodeTokens(ids.slice(tokenStart));
    if (candidate.length === 0 || candidate.length > text.length) continue;
    // 关键：必须是原 text 的精确后缀；这同时排除了 decode 产生 U+FFFD 的非法切点。
    if (!text.endsWith(candidate)) continue;
    if (countTokens(candidate) <= limit) return candidate;
  }

  // 后备：字符级二分找最小起点（suffix 首次 ≤ limit），再做收缩/扩展验证。
  let low = 1;
  let high = text.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (countTokens(text.slice(mid)) <= limit) high = mid;
    else low = mid + 1;
  }
  let start = low;
  if (
    start < text.length &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start += 1;
  }
  // 收缩验证：若仍超限，向前移动 code point 直到满足（或退化为空）。
  while (start < text.length && countTokens(text.slice(start)) > limit) {
    start = nextCodePointIndex(text, start);
  }
  if (start >= text.length) return "";
  // 尽量扩展（向前一个 code point，若仍满足上限）；最多扩展若干个，避免极端非单调情况。
  for (let step = 0; step < 16 && start > 0; step += 1) {
    const previous = prevCodePointIndex(text, start);
    if (countTokens(text.slice(previous)) <= limit) start = previous;
    else break;
  }
  const suffix = text.slice(start);
  return suffix.length > 0 && countTokens(suffix) <= limit ? suffix : "";
}

export interface TokenSlice {
  text: string;
  /** 相对输入 text 的 UTF-16 code unit 起始偏移。 */
  start: number;
  /** 相对输入 text 的 UTF-16 code unit 结束偏移（不含）。 */
  end: number;
  tokenCount: number;
}

/**
 * 按 token 上限把长文本切成连续、互不重叠的精确子串（用于超长句子的 token 窗口切分）。
 * - 每片 `tokenCount` 由真实 countTokens 重新计量，正常情况下 ≤ maxTokens；
 * - 不切开代理对/多字节字符；
 * - 唯一例外：单个 code point 自身 token 数就超过 maxTokens（例如极小 maxTokens 下的
 *   emoji），此时把它作为不可分单元保留，保证算法前进；调用方视其为“单 token 特例”。
 * - 所有切片按顺序拼接后严格等于输入 text（不丢字符、不插入分隔符）。
 */
export function splitTextByTokens(text: string, maxTokens: number): TokenSlice[] {
  if (typeof text !== "string" || text.length === 0) return [];
  if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens < 1) {
    throw new AppError("INVALID_REQUEST", "maxTokens 必须是大于等于 1 的有限整数。");
  }
  const limit = Math.floor(maxTokens);
  if (limit < 1) {
    throw new AppError("INVALID_REQUEST", "maxTokens 必须是大于等于 1 的有限整数。");
  }

  const slices: TokenSlice[] = [];
  const total = text.length;
  let start = 0;
  while (start < total) {
    // 指数增长寻找第一个超限的窗口，再做二分；避免每次都对超长尾巴全量计数。
    let hi = start + Math.min(total - start, Math.max(1, limit * 2));
    let lastFit = start;
    let fitsToEnd = false;
    while (true) {
      const tokens = countTokens(text.slice(start, hi));
      if (tokens <= limit) {
        lastFit = hi;
        if (hi >= total) {
          fitsToEnd = true;
          break;
        }
        hi = Math.min(total, start + (hi - start) * 2);
        continue;
      }
      break;
    }

    let end: number;
    if (fitsToEnd) {
      end = total;
    } else {
      let lo = lastFit;
      let high = hi;
      while (lo + 1 < high) {
        const mid = (lo + high) >>> 1;
        if (countTokens(text.slice(start, mid)) <= limit) lo = mid;
        else high = mid;
      }
      end = lo;
    }

    if (end <= start) {
      // 单个 code point 也超过上限：不可分特例，保证前进。
      end = nextCodePointIndex(text, start);
    } else {
      end = snapEndToCodePoint(text, start, end);
      // 收缩验证：若二分假设被极小概率的非单调分词打破，逐 code point 回退。
      while (end > start && countTokens(text.slice(start, end)) > limit) {
        const previous = prevCodePointIndex(text, end);
        if (previous <= start) {
          end = nextCodePointIndex(text, start);
          break;
        }
        end = previous;
      }
    }

    const sliceText = text.slice(start, end);
    slices.push({ text: sliceText, start, end, tokenCount: countTokens(sliceText) });
    start = end;
  }
  return slices;
}
