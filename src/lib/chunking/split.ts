import type {
  ChunkDraft,
  ChunkDraftMetadata,
  DocumentType,
  ExtractedDocument,
  SourceLocation,
} from "@/lib/domain/types";
import { AppError } from "@/lib/domain/errors";
import { sha256Hex } from "@/lib/domain/ids";
import { normalizeText } from "@/lib/parsing/normalize";
import {
  countTokens,
  splitTextByTokens,
  takeTokenTail,
  TOKENIZER_NAME,
  TOKENIZER_VERSION,
} from "./tokenizer";

export { makeChunkId } from "@/lib/domain/ids";

/**
 * 切分器版本。切分算法/元数据语义变化时递增（会进入 chunkConfigHash，
 * 从而触发新索引版本）。
 */
export const CHUNKER_VERSION = "1.0.0";

export interface ChunkingConfig {
  /** 单 chunk 最大 token 数（真实 gpt-tokenizer o200k_base 计量）。 */
  maxTokens: number;
  /** 相邻 chunk 的尾部 token overlap 上限；必须 0 <= overlapTokens < maxTokens。 */
  overlapTokens: number;
}

/** 与 config/limits.ts 默认值一致的默认切分配置（800 tokens / 100 tokens overlap）。 */
export const DEFAULT_CHUNKING_CONFIG: ChunkingConfig = {
  maxTokens: 800,
  overlapTokens: 100,
};

/** 跨页时写入 chunk 文本的页间分隔符（固定两个换行，不参与偏移映射）。 */
export const PAGE_SEPARATOR = "\n\n";

/**
 * 校验切分配置。非法参数统一抛 AppError("INVALID_REQUEST")。
 * 要求：maxTokens 为正整数；overlapTokens 为非负整数且严格小于 maxTokens。
 */
export function validateChunkingConfig(config: ChunkingConfig): void {
  if (!config || typeof config !== "object") {
    throw new AppError("INVALID_REQUEST", "切分配置无效：必须提供 maxTokens 与 overlapTokens。");
  }
  const { maxTokens, overlapTokens } = config;
  if (typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || !Number.isInteger(maxTokens) || maxTokens <= 0) {
    throw new AppError("INVALID_REQUEST", "切分配置无效：maxTokens 必须是大于 0 的有限整数。");
  }
  if (
    typeof overlapTokens !== "number" ||
    !Number.isFinite(overlapTokens) ||
    !Number.isInteger(overlapTokens) ||
    overlapTokens < 0
  ) {
    throw new AppError("INVALID_REQUEST", "切分配置无效：overlapTokens 必须是大于等于 0 的有限整数。");
  }
  if (overlapTokens >= maxTokens) {
    throw new AppError("INVALID_REQUEST", "切分配置无效：overlapTokens 必须严格小于 maxTokens。");
  }
}

/**
 * 稳定短 hash（sha256 前 16 位十六进制）。包含：
 * maxTokens、overlapTokens、tokenizer 名称/版本（o200k_base + 包版本）、chunker 版本。
 * 配置或 tokenizer/切分器版本变化 → hash 变化 → 触发新索引版本。
 */
export function chunkConfigHash(config: Pick<ChunkingConfig, "maxTokens" | "overlapTokens">): string {
  validateChunkingConfig(config as ChunkingConfig);
  const payload = [
    `chunker=${CHUNKER_VERSION}`,
    `tokenizer=${TOKENIZER_NAME}`,
    `tokenizerVersion=${TOKENIZER_VERSION}`,
    `maxTokens=${config.maxTokens}`,
    `overlapTokens=${config.overlapTokens}`,
  ].join("|");
  return sha256Hex(payload).slice(0, 16);
}

/* -------------------------------------------------------------------------- */
/* 内部：页面 → 结构化块 → 原子片段                                             */
/* -------------------------------------------------------------------------- */

interface StreamPage {
  /** 规范化非空页在文档中的顺序下标（0 起始）。 */
  index: number;
  pageNumber?: number;
  /** 在全局 stream 文本中的起始/结束 UTF-16 偏移。 */
  base: number;
  end: number;
  text: string;
}

interface Block {
  /** 页内 UTF-16 偏移（相对规范化 page.text）。 */
  start: number;
  end: number;
  kind: "heading" | "paragraph";
  level?: number;
  headingText?: string;
}

interface Atom {
  /** 全局 stream 文本中的 UTF-16 偏移。 */
  start: number;
  end: number;
  tokenCount: number;
  /** 全局段落序号（0 起始；标题块也占一个序号）。 */
  paragraphIndex: number;
  headingPath: string[];
  kind: "heading" | "paragraph" | "sentence" | "token-window";
}

interface TextLine {
  start: number;
  end: number;
  content: string;
}

const ATX_HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
const LIST_ITEM_LINE = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+\S/;
const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})/;

function splitLines(text: string): TextLine[] {
  const lines: TextLine[] = [];
  let position = 0;
  for (const content of text.split("\n")) {
    const start = position;
    position += content.length + 1;
    lines.push({ start, end: start + content.length, content });
  }
  return lines;
}

/**
 * 将一页规范化文本解析为有序块（块之间不重叠、非空）：
 * - ATX 标题（`# ...`）：到行尾；标题文本去掉收尾的 `#`；
 * - Setext 标题（`标题` + `===`/`---` 下划线）：仅当该行独立成块时识别；
 * - fenced code（``` / ~~~）：整段作为一个段落块，内部 `#` 不会误判为标题；
 * - 列表项（`- ` / `1. ` 等）各起一个段落块；其余连续非空行合成一个段落块；
 * - 空行结束当前段落块。
 */
function parsePageBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = splitLines(text);
  let currentStart = -1;
  let currentEnd = -1;
  const flush = (): void => {
    if (currentStart >= 0) {
      blocks.push({ start: currentStart, end: currentEnd, kind: "paragraph" });
      currentStart = -1;
      currentEnd = -1;
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const raw = line.content;
    if (!raw.trim()) {
      flush();
      i += 1;
      continue;
    }

    const fence = FENCE_OPEN.exec(raw);
    if (fence) {
      flush();
      const marker = fence[1]!;
      const fenceChar = marker[0]!;
      const minLength = marker.length;
      let j = i + 1;
      let end = line.end;
      while (j < lines.length) {
        end = lines[j]!.end;
        const close = lines[j]!.content.trim();
        if (close.length >= minLength && [...close].every((ch) => ch === fenceChar)) {
          j += 1;
          break;
        }
        j += 1;
      }
      blocks.push({ start: line.start, end, kind: "paragraph" });
      i = j;
      continue;
    }

    const atx = ATX_HEADING.exec(raw);
    if (atx) {
      const headingText = atx[2]!.replace(/[ \t]+#+[ \t]*$/, "").trim();
      if (headingText) {
        flush();
        blocks.push({
          start: line.start,
          end: line.end,
          kind: "heading",
          level: atx[1]!.length,
          headingText,
        });
        i += 1;
        continue;
      }
    }

    const isList = LIST_ITEM_LINE.test(raw);
    if (currentStart < 0 && !isList && !raw.includes("|") && i + 1 < lines.length) {
      const next = lines[i + 1]!;
      if (SETEXT_UNDERLINE.test(next.content)) {
        const level = next.content.trim().startsWith("=") ? 1 : 2;
        blocks.push({
          start: line.start,
          end: next.end,
          kind: "heading",
          level,
          headingText: raw.trim(),
        });
        i += 2;
        continue;
      }
    }

    if (isList && currentStart >= 0) flush();
    if (currentStart < 0) {
      currentStart = line.start;
      currentEnd = line.end;
    } else {
      currentEnd = line.end;
    }
    i += 1;
  }
  flush();
  return blocks;
}

interface SentenceRange {
  start: number;
  end: number;
}

let sentenceSegmenter: Intl.Segmenter | undefined;

function getSentenceSegmenter(): Intl.Segmenter | undefined {
  if (sentenceSegmenter) return sentenceSegmenter;
  try {
    sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
    return sentenceSegmenter;
  } catch {
    return undefined;
  }
}

/**
 * 句子切分：优先 Intl.Segmenter（保留句末标点，中文无空格文本可切），
 * 不可用时退化为整段一个片段（后续 token 窗口兜底）。返回的 range 相对输入文本。
 */
function splitSentences(text: string): SentenceRange[] {
  const segmenter = getSentenceSegmenter();
  if (!segmenter) return [{ start: 0, end: text.length }];
  const ranges: SentenceRange[] = [];
  try {
    for (const segment of segmenter.segment(text)) {
      if (!segment.segment.trim()) continue;
      ranges.push({ start: segment.index, end: segment.index + segment.segment.length });
    }
  } catch {
    return [{ start: 0, end: text.length }];
  }
  if (ranges.length === 0) return [{ start: 0, end: text.length }];
  return ranges;
}

function isWhitespaceCode(code: number): boolean {
  // 与 String.prototype.trim 的空白集保持接近（含 NBSP / 全角空格）。
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** 去掉 [start, end) 首尾空白，返回调整后的范围。 */
function trimBounds(text: string, start: number, end: number): [number, number] {
  let s = start;
  let e = end;
  while (s < e && isWhitespaceCode(text.charCodeAt(s))) s += 1;
  while (e > s && isWhitespaceCode(text.charCodeAt(e - 1))) e -= 1;
  return [s, e];
}

/**
 * 由页面文本与块结构生成原子片段（每个原子非空，且通常 ≤ maxTokens）：
 * 1. 标题/段落块若 ≤ maxTokens → 整个块即原子；
 * 2. 超过 maxTokens 的块 → 按 Intl.Segmenter 句子切分；
 * 3. 仍超过 maxTokens 的句子 → 按 tokenizer 窗口切分（真实 token 边界）；
 * 4. 维护 Markdown 标题栈（跨页保持），为每个原子记录 headingPath；
 * 5. 全局段落序号按块递增（标题块也占一个序号）。
 */
function buildAtoms(pages: StreamPage[], streamText: string, maxTokens: number): Atom[] {
  const atoms: Atom[] = [];
  const headingStack: Array<{ level: number; text: string }> = [];
  let paragraphIndex = 0;

  for (const page of pages) {
    const blocks = parsePageBlocks(page.text);
    for (const block of blocks) {
      if (block.kind === "heading") {
        const level = block.level ?? 1;
        while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
          headingStack.pop();
        }
        headingStack.push({ level, text: block.headingText ?? "" });
      }
      const headingPath = headingStack.map((entry) => entry.text);
      const blockParagraphIndex = paragraphIndex;
      paragraphIndex += 1;

      const absoluteStart = page.base + block.start;
      const absoluteEnd = page.base + block.end;
      const [start, end] = trimBounds(streamText, absoluteStart, absoluteEnd);
      if (end <= start) continue;

      const blockText = streamText.slice(start, end);
      const blockTokens = countTokens(blockText);
      const kind: Atom["kind"] = block.kind === "heading" ? "heading" : "paragraph";
      if (blockTokens <= maxTokens) {
        atoms.push({
          start,
          end,
          tokenCount: blockTokens,
          paragraphIndex: blockParagraphIndex,
          headingPath,
          kind,
        });
        continue;
      }

      for (const sentence of splitSentences(blockText)) {
        const [sentenceStart, sentenceEnd] = trimBounds(
          streamText,
          start + sentence.start,
          start + sentence.end,
        );
        if (sentenceEnd <= sentenceStart) continue;
        const sentenceText = streamText.slice(sentenceStart, sentenceEnd);
        const sentenceTokens = countTokens(sentenceText);
        if (sentenceTokens <= maxTokens) {
          atoms.push({
            start: sentenceStart,
            end: sentenceEnd,
            tokenCount: sentenceTokens,
            paragraphIndex: blockParagraphIndex,
            headingPath,
            kind: "sentence",
          });
          continue;
        }
        for (const piece of splitTextByTokens(sentenceText, maxTokens)) {
          // token 窗口的边界可能落在空白上：把首尾空白裁剪掉（仍是不重叠的合法子串），
          // 保证每个原子片段非空且不以空白开头/结尾；被裁掉的只是空白间隙。
          const [pieceStart, pieceEnd] = trimBounds(
            streamText,
            sentenceStart + piece.start,
            sentenceStart + piece.end,
          );
          if (pieceEnd <= pieceStart) continue;
          let start = pieceStart;
          let end = pieceEnd;
          let tokenCount = countTokens(streamText.slice(start, end));
          if (tokenCount > maxTokens && tokenCount > piece.tokenCount) {
            // 极端非单调分词下的回退：保留 splitTextByTokens 已验证过的原始窗口。
            start = sentenceStart + piece.start;
            end = sentenceStart + piece.end;
            tokenCount = piece.tokenCount;
          }
          atoms.push({
            start,
            end,
            tokenCount,
            paragraphIndex: blockParagraphIndex,
            headingPath,
            kind: "token-window",
          });
        }
      }
    }
  }
  return atoms;
}

/* -------------------------------------------------------------------------- */
/* 内部：chunk 元数据与 overlap 收缩                                            */
/* -------------------------------------------------------------------------- */

function findAtomSpan(atoms: Atom[], start: number, end: number): { first: number; last: number } {
  // 第一个 end > start 的 atom
  let lo = 0;
  let hi = atoms.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (atoms[mid]!.end <= start) lo = mid + 1;
    else hi = mid;
  }
  const first = lo;
  // 最后一个 start < end 的 atom
  lo = 0;
  hi = atoms.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (atoms[mid]!.start < end) lo = mid + 1;
    else hi = mid;
  }
  return { first, last: lo - 1 };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function nextCodePointIndex(text: string, index: number): number {
  if (index >= text.length) return text.length;
  if (
    isHighSurrogate(text.charCodeAt(index)) &&
    index + 1 < text.length &&
    isLowSurrogate(text.charCodeAt(index + 1))
  ) {
    return index + 2;
  }
  return index + 1;
}

/**
 * 下一 chunk 以 start 为起点时是否同时满足两项上限：
 * - chunk 文本（start..atomEnd）≤ maxTokens；
 * - overlap 前缀（start..chunkEnd，若 start < chunkEnd）≤ overlapTokens。
 * 分词在极小概率下不随截断严格单调（删掉首字符可能改变 BPE 合并），所以两项都用
 * 真实 countTokens 校验，而不是只按长度推断。
 */
function isValidNextStart(
  streamText: string,
  start: number,
  chunkEnd: number,
  atomEnd: number,
  maxTokens: number,
  overlapTokens: number,
): boolean {
  if (countTokens(streamText.slice(start, atomEnd)) > maxTokens) return false;
  if (start < chunkEnd && countTokens(streamText.slice(start, chunkEnd)) > overlapTokens) return false;
  return true;
}

/**
 * 在 [lowStart, atomStart] 内找尽量靠前（overlap 尽量长）的合法起点，使
 * `isValidNextStart` 成立。前置：lowStart 不满足（overlap + 新原子超限）；
 * atomStart 通常满足（atom 自身 ≤ maxTokens，overlap 为空）。
 * 用二分找首个合法起点；若（极少见）分词非单调导致仍不合法，则向前收缩验证；
 * 起点若落在代理对中间则向后移动到下一个 code point 边界（不产生残缺字符）。
 * 若 atom 自身超限（单 code point 特例），返回 atomStart。
 */
function shrinkStartToFit(
  streamText: string,
  lowStart: number,
  chunkEnd: number,
  atomStart: number,
  atomEnd: number,
  maxTokens: number,
  overlapTokens: number,
): number {
  let lo = lowStart;
  let hi = atomStart;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (isValidNextStart(streamText, mid, chunkEnd, atomEnd, maxTokens, overlapTokens)) hi = mid;
    else lo = mid + 1;
  }
  let start = lo;
  if (
    start > lowStart &&
    start < atomEnd &&
    isLowSurrogate(streamText.charCodeAt(start)) &&
    isHighSurrogate(streamText.charCodeAt(start - 1))
  ) {
    start += 1;
  }
  if (start > atomStart) start = atomStart;
  let guard = 0;
  while (
    start < atomStart &&
    !isValidNextStart(streamText, start, chunkEnd, atomEnd, maxTokens, overlapTokens)
  ) {
    start = nextCodePointIndex(streamText, start);
    guard += 1;
    if (guard > 10000) {
      start = atomStart;
      break;
    }
  }
  return Math.min(start, atomStart);
}

interface BuildDraftParams {
  start: number;
  end: number;
  chunkIndex: number;
  atoms: Atom[];
  streamText: string;
  pages: StreamPage[];
  documentType: DocumentType;
}

/**
 * 由 stream 区间 [start, end) 生成 ChunkDraft：
 * - text = streamText.slice(start, end)（连续精确切片，包含页间 `\n\n` 与块间空白）；
 * - tokenCount = countTokens(text)（最终重新计量）；
 * - 页码：单页 → pageNumber/pageStart/pageEnd；跨页 → 只给 pageStart/pageEnd；
 *   页码不可得（DOCX/TXT/MD）→ 不给 page 字段；
 * - 偏移：仅当整个 chunk 落在一页规范化文本内时给 startOffset/endOffset
 *   （UTF-16 code unit，相对该页 normalizeText 后的文本）；跨页不给，改为在
 *   sourceLocations 中逐页记录 startOffset/endOffset；
 * - headingPath = chunk 末尾（最后一个相交原子）的标题栈 —— 即 chunk 内最近一次出现的
 *   标题上下文（标题原子进入 chunk 时同步更新；没有标题则为 []）；headingPaths 记录区间内
 *   出现的所有不同标题栈；paragraphStart/End 为首/末相交原子的全局段落序号；
 * - sourceLocations 每页一条（含 pageNumber、页内偏移、该页段最后一个原子的 headingPath）。
 */
function buildChunkDraft(params: BuildDraftParams): ChunkDraft {
  const { start, end, chunkIndex, atoms, streamText, pages, documentType } = params;
  const text = streamText.slice(start, end);
  const tokenCount = countTokens(text);
  const { first, last } = findAtomSpan(atoms, start, end);
  const spanAtoms = first <= last ? atoms.slice(Math.max(0, first), last + 1) : [];
  const firstAtom = spanAtoms[0];
  const lastAtom = spanAtoms[spanAtoms.length - 1];

  // 标题原子作为内容进入 chunk 时，chunk 的 headingPath 应反映更新后的标题栈；
  // 因此取区间内最后一个原子的 headingPath（chunk 内最近一次标题上下文）。
  const headingPath: string[] = lastAtom ? [...lastAtom.headingPath] : [];
  const headingPaths: string[][] = [];
  const seenHeadingPaths = new Set<string>();
  for (const atom of spanAtoms) {
    const key = JSON.stringify(atom.headingPath);
    if (!seenHeadingPaths.has(key)) {
      seenHeadingPaths.add(key);
      headingPaths.push([...atom.headingPath]);
    }
  }

  const sourceLocations: SourceLocation[] = [];
  let firstPage: StreamPage | undefined;
  let lastPage: StreamPage | undefined;
  for (const page of pages) {
    if (page.end <= start) continue;
    if (page.base >= end) break;
    const segmentStart = Math.max(start, page.base);
    const segmentEnd = Math.min(end, page.end);
    if (segmentEnd <= segmentStart) continue;
    if (!streamText.slice(segmentStart, segmentEnd).trim()) continue;
    let segmentHeadingPath = headingPath;
    for (const atom of spanAtoms) {
      if (atom.end > segmentStart && atom.start < segmentEnd) {
        segmentHeadingPath = [...atom.headingPath];
      }
    }
    sourceLocations.push({
      ...(page.pageNumber !== undefined ? { pageNumber: page.pageNumber } : {}),
      startOffset: segmentStart - page.base,
      endOffset: segmentEnd - page.base,
      headingPath: segmentHeadingPath,
    });
    if (!firstPage) firstPage = page;
    lastPage = page;
  }

  const metadata: ChunkDraftMetadata = {
    headingPath,
    headingPaths,
    ...(firstAtom ? { paragraphStart: firstAtom.paragraphIndex } : {}),
    ...(lastAtom ? { paragraphEnd: lastAtom.paragraphIndex } : {}),
    sourceLocations,
    documentType,
    chunkerVersion: CHUNKER_VERSION,
    tokenizerName: TOKENIZER_NAME,
    tokenizerVersion: TOKENIZER_VERSION,
  };

  const draft: ChunkDraft = { chunkIndex, text, tokenCount, metadata };

  if (firstPage && lastPage) {
    if (firstPage === lastPage) {
      if (firstPage.pageNumber !== undefined) {
        draft.pageNumber = firstPage.pageNumber;
        draft.pageStart = firstPage.pageNumber;
        draft.pageEnd = firstPage.pageNumber;
      }
    } else if (firstPage.pageNumber !== undefined && lastPage.pageNumber !== undefined) {
      draft.pageStart = firstPage.pageNumber;
      draft.pageEnd = lastPage.pageNumber;
    }
  }

  // 单页精确偏移：整个 chunk 完全落在一页的规范化文本内（UTF-16 code unit）。
  // 对 DOCX/TXT/MD（无 pageNumber，单页）同样成立 —— 偏移相对该页文本。
  const coveringPage = pages.find((page) => page.base <= start && page.end >= end);
  if (coveringPage) {
    draft.startOffset = start - coveringPage.base;
    draft.endOffset = end - coveringPage.base;
  }

  return draft;
}

/* -------------------------------------------------------------------------- */
/* 公共 API                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * 将校验后的文档切分为 ChunkDraft[]（《函数与算法规格.md》§3 / §21）。
 *
 * 实际步骤：
 * 1. 页面文本 normalizeText（幂等），按顺序拼为全局 stream（页间 `\n\n`）；
 * 2. 标题/段落 →（超限时）句子 →（单句超限时）token 窗口，形成非空原子片段；
 * 3. 贪心累积相邻原子；加入下一原子会超 maxTokens 时输出当前 chunk；
 * 4. 从当前 chunk 结尾取 ≤ overlapTokens 的真实 token 尾部作为下一 chunk 前缀；
 *    若 overlap + 新原子超限，则二分收缩 overlap（可能丢弃）保证 chunk ≤ maxTokens；
 * 5. 每个 chunk 重新 countTokens 并校验（仅“单个不可分 code point 自身超限”例外）；
 * 6. 丢弃纯空白 chunk；chunkIndex 从 0 连续；不产生只有 overlap 没有新内容的 chunk。
 *
 * 输入页面可能未规范化（内部会 normalizeText）；全部空白 → []（不抛错，空内容由
 * validateExtractedContent 负责报 NO_EXTRACTABLE_TEXT）。配置非法 → INVALID_REQUEST。
 */
export function splitIntoChunks(
  extracted: ExtractedDocument,
  config: ChunkingConfig,
): ChunkDraft[] {
  validateChunkingConfig(config);
  const maxTokens = Math.floor(config.maxTokens);
  const overlapTokens = Math.floor(config.overlapTokens);

  const inputPages = Array.isArray(extracted?.pages) ? extracted.pages : [];
  const normalizedPages: Array<{ pageNumber?: number; text: string }> = [];
  for (const page of inputPages) {
    if (!page || typeof page.text !== "string") continue;
    const text = normalizeText(page.text);
    if (!text) continue;
    const pageNumber =
      typeof page.pageNumber === "number" && Number.isFinite(page.pageNumber)
        ? page.pageNumber
        : undefined;
    normalizedPages.push({ ...(pageNumber !== undefined ? { pageNumber } : {}), text });
  }
  if (normalizedPages.length === 0) return [];

  const pages: StreamPage[] = [];
  let streamText = "";
  normalizedPages.forEach((page, index) => {
    if (pages.length > 0) streamText += PAGE_SEPARATOR;
    const base = streamText.length;
    streamText += page.text;
    pages.push({
      index,
      ...(page.pageNumber !== undefined ? { pageNumber: page.pageNumber } : {}),
      base,
      end: base + page.text.length,
      text: page.text,
    });
  });

  const atoms = buildAtoms(pages, streamText, maxTokens);
  if (atoms.length === 0) return [];

  const documentType = extracted.documentType;
  const chunks: ChunkDraft[] = [];
  let lastEmittedEnd = -1;

  const emit = (start: number, end: number): void => {
    if (end <= lastEmittedEnd) return;
    if (!streamText.slice(start, end).trim()) return;
    const draft = buildChunkDraft({
      start,
      end,
      chunkIndex: chunks.length,
      atoms,
      streamText,
      pages,
      documentType,
    });
    // 最终重新计量校验：除单个不可分 code point 特例外不允许超限。
    if (draft.tokenCount > maxTokens) {
      const span = findAtomSpan(atoms, start, end);
      const count = span.last - span.first + 1;
      const onlyAtom = count === 1 ? atoms[span.first] : undefined;
      // 构造层已保证不使用超限的多原子组合；这里作为最后防线，若真出现则报错而非静默超限。
      if (!(onlyAtom && onlyAtom.end - onlyAtom.start <= 2)) {
        throw new AppError(
          "INTERNAL_ERROR",
          "切分结果超出 token 上限，已中止以避免生成不合法的 chunk。",
          { details: { chunkIndex: draft.chunkIndex, tokenCount: draft.tokenCount, maxTokens } },
        );
      }
    }
    chunks.push(draft);
    lastEmittedEnd = end;
  };

  let chunkStart = atoms[0]!.start;
  let chunkEnd = atoms[0]!.end;

  for (let i = 1; i < atoms.length; i += 1) {
    const atom = atoms[i]!;
    // 先尝试直接扩展当前 chunk（chunk + 间隔 + 新原子）。
    if (countTokens(streamText.slice(chunkStart, atom.end)) <= maxTokens) {
      chunkEnd = atom.end;
      continue;
    }

    // 放不下：输出当前 chunk。
    emit(chunkStart, chunkEnd);

    // 从刚输出的 chunk 结尾取 ≤ overlapTokens 的真实 token 尾部作为下一 chunk 前缀。
    let nextStart = atom.start;
    if (overlapTokens > 0) {
      const emittedText = streamText.slice(chunkStart, chunkEnd);
      const rawTail = takeTokenTail(emittedText, overlapTokens);
      if (rawTail.length > 0) {
        // rawTail 的 token 数已 ≤ overlapTokens。优先去掉开头空白，但仅当裁剪后仍同时
        // 满足 chunk ≤ maxTokens 与 overlap ≤ overlapTokens（极小概率分词非单调）。
        const candidateStart = chunkEnd - rawTail.length;
        if (candidateStart >= chunkStart) {
          let trimmedStart = candidateStart;
          while (
            trimmedStart < atom.start &&
            isWhitespaceCode(streamText.charCodeAt(trimmedStart))
          ) {
            trimmedStart = nextCodePointIndex(streamText, trimmedStart);
          }
          if (
            trimmedStart <= atom.start &&
            isValidNextStart(streamText, trimmedStart, chunkEnd, atom.end, maxTokens, overlapTokens)
          ) {
            nextStart = trimmedStart;
          } else if (
            isValidNextStart(streamText, candidateStart, chunkEnd, atom.end, maxTokens, overlapTokens)
          ) {
            nextStart = candidateStart;
          } else {
            // overlap + 间隔 + 新原子超限 → 二分收缩 overlap 并同时校验 overlap 上限（可能完全丢弃）。
            nextStart = shrinkStartToFit(
              streamText,
              candidateStart,
              chunkEnd,
              atom.start,
              atom.end,
              maxTokens,
              overlapTokens,
            );
          }
        }
      }
    }
    // 让新 chunk 尽量从非空白字符开始：仅当跳过空白后仍满足两项 token 上限时才前进
    // （跳过空白只缩短 overlap，通常更省 token；极端非单调时保持原起点保证合法）。
    while (nextStart < atom.start && isWhitespaceCode(streamText.charCodeAt(nextStart))) {
      const advanced = nextCodePointIndex(streamText, nextStart);
      if (!isValidNextStart(streamText, advanced, chunkEnd, atom.end, maxTokens, overlapTokens)) {
        break;
      }
      nextStart = advanced;
    }

    chunkStart = nextStart;
    chunkEnd = atom.end;
  }

  // 最后一个 chunk（若尚未输出）。
  if (chunkEnd > lastEmittedEnd) emit(chunkStart, chunkEnd);

  // 最后防线：保持 chunkIndex 连续（构造过程已保证）。
  chunks.forEach((chunk, index) => {
    chunk.chunkIndex = index;
  });
  return chunks;
}

/* -------------------------------------------------------------------------- */
/* 去重                                                                         */
/* -------------------------------------------------------------------------- */

function cloneHeadingPaths(value: unknown): string[][] | undefined {
  if (!Array.isArray(value)) return undefined;
  const paths: string[][] = [];
  for (const entry of value) {
    if (Array.isArray(entry)) paths.push(entry.map((item) => String(item)));
  }
  return paths;
}

function cloneSourceLocation(location: SourceLocation): SourceLocation {
  const copy: SourceLocation = { ...location };
  if (Array.isArray(location.headingPath)) copy.headingPath = [...location.headingPath];
  return copy;
}

function cloneMetadata(meta: ChunkDraftMetadata | undefined): ChunkDraftMetadata {
  const source = meta ?? {};
  const out: ChunkDraftMetadata = { ...source };
  if (Array.isArray(source.headingPath)) out.headingPath = [...source.headingPath];
  const paths = cloneHeadingPaths((source as Record<string, unknown>).headingPaths);
  if (paths) (out as Record<string, unknown>).headingPaths = paths;
  if (Array.isArray(source.sourceLocations)) {
    out.sourceLocations = source.sourceLocations.map(cloneSourceLocation);
  }
  return out;
}

function cloneChunk(chunk: ChunkDraft, chunkIndex: number): ChunkDraft {
  const draft: ChunkDraft = {
    chunkIndex,
    text: chunk.text,
    tokenCount: chunk.tokenCount,
    metadata: cloneMetadata(chunk.metadata),
  };
  if (chunk.pageNumber !== undefined) draft.pageNumber = chunk.pageNumber;
  if (chunk.pageStart !== undefined) draft.pageStart = chunk.pageStart;
  if (chunk.pageEnd !== undefined) draft.pageEnd = chunk.pageEnd;
  if (chunk.startOffset !== undefined) draft.startOffset = chunk.startOffset;
  if (chunk.endOffset !== undefined) draft.endOffset = chunk.endOffset;
  return draft;
}

function mergeChunkGroup(
  group: ChunkDraft[],
  chunkIndex: number,
): ChunkDraft {
  const first = group[0]!;
  const text = first.text;
  // 仅规范化后文本完全相同才合并；首项原文保留（偏移与其文本对应）。
  const tokenCount = countTokens(text);
  const metadata = cloneMetadata(first.metadata);

  let minPage: number | undefined;
  let maxPage: number | undefined;
  const considerPage = (value: unknown): void => {
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    minPage = minPage === undefined ? value : Math.min(minPage, value);
    maxPage = maxPage === undefined ? value : Math.max(maxPage, value);
  };
  for (const chunk of group) {
    considerPage(chunk.pageStart);
    considerPage(chunk.pageNumber);
    considerPage(chunk.pageEnd);
  }

  let startOffset: number | undefined;
  let endOffset: number | undefined;
  const sameOffsets = group.every(
    (chunk) =>
      chunk.startOffset !== undefined &&
      chunk.endOffset !== undefined &&
      chunk.startOffset === first.startOffset &&
      chunk.endOffset === first.endOffset,
  );
  const uniquePageOrUnknown = minPage === undefined || minPage === maxPage;
  if (sameOffsets && uniquePageOrUnknown) {
    startOffset = first.startOffset;
    endOffset = first.endOffset;
  }

  // 合并标题栈集合（保留顺序、去重）。
  const headingPaths: string[][] = [];
  const seenPaths = new Set<string>();
  const addPath = (path: unknown): void => {
    if (!Array.isArray(path)) return;
    const normalizedPath = path.map((item) => String(item));
    const key = JSON.stringify(normalizedPath);
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    headingPaths.push(normalizedPath);
  };
  for (const chunk of group) {
    const meta = chunk.metadata as Record<string, unknown> | undefined;
    if (meta && Array.isArray(meta.headingPaths)) {
      for (const path of meta.headingPaths) addPath(path);
    }
    addPath(meta?.headingPath);
  }
  if (headingPaths.length > 0) {
    (metadata as Record<string, unknown>).headingPaths = headingPaths;
  }

  // 合并 sourceLocations：保留所有页码/偏移/headingPath，按内容去重；缺失时由 chunk 字段兜底。
  const sourceLocations: SourceLocation[] = [];
  const seenLocations = new Set<string>();
  const addLocation = (location: SourceLocation): void => {
    const copy = cloneSourceLocation(location);
    const key = JSON.stringify([
      copy.pageNumber ?? null,
      copy.pageStart ?? null,
      copy.pageEnd ?? null,
      copy.startOffset ?? null,
      copy.endOffset ?? null,
      copy.headingPath ?? [],
    ]);
    if (seenLocations.has(key)) return;
    seenLocations.add(key);
    sourceLocations.push(copy);
  };
  for (const chunk of group) {
    const locations = chunk.metadata?.sourceLocations;
    if (Array.isArray(locations) && locations.length > 0) {
      for (const location of locations) {
        if (location && typeof location === "object") addLocation(location);
      }
      continue;
    }
    // metadata 没带 sourceLocations 时，用 chunk 顶层字段合成一条，避免丢失来源信息。
    const fallback: SourceLocation = {};
    if (chunk.pageNumber !== undefined) fallback.pageNumber = chunk.pageNumber;
    if (chunk.pageStart !== undefined) fallback.pageStart = chunk.pageStart;
    if (chunk.pageEnd !== undefined) fallback.pageEnd = chunk.pageEnd;
    if (chunk.startOffset !== undefined) fallback.startOffset = chunk.startOffset;
    if (chunk.endOffset !== undefined) fallback.endOffset = chunk.endOffset;
    if (Array.isArray(chunk.metadata?.headingPath)) {
      fallback.headingPath = [...chunk.metadata.headingPath];
    }
    addLocation(fallback);
  }
  metadata.sourceLocations = sourceLocations;

  // paragraphStart = min, paragraphEnd = max（若有）。
  let minParagraph: number | undefined;
  let maxParagraph: number | undefined;
  for (const chunk of group) {
    const ps = chunk.metadata?.paragraphStart;
    const pe = chunk.metadata?.paragraphEnd;
    if (typeof ps === "number" && Number.isFinite(ps)) {
      minParagraph = minParagraph === undefined ? ps : Math.min(minParagraph, ps);
      maxParagraph = maxParagraph === undefined ? ps : Math.max(maxParagraph, ps);
    }
    if (typeof pe === "number" && Number.isFinite(pe)) {
      minParagraph = minParagraph === undefined ? pe : Math.min(minParagraph, pe);
      maxParagraph = maxParagraph === undefined ? pe : Math.max(maxParagraph, pe);
    }
  }
  if (minParagraph !== undefined) metadata.paragraphStart = minParagraph;
  if (maxParagraph !== undefined) metadata.paragraphEnd = maxParagraph;

  // documentType：取第一个可用的（通常所有项一致）。
  for (const chunk of group) {
    if (chunk.metadata?.documentType) {
      metadata.documentType = chunk.metadata.documentType;
      break;
    }
  }

  const draft: ChunkDraft = { chunkIndex, text, tokenCount, metadata };
  if (minPage !== undefined) {
    draft.pageStart = minPage;
    draft.pageEnd = maxPage;
  }
  // pageNumber 仅当合并来源均指向唯一页时给出。
  if (minPage !== undefined && maxPage !== undefined && minPage === maxPage && group.every((c) => c.pageNumber !== undefined || c.pageStart !== undefined || c.pageEnd !== undefined)) {
    draft.pageNumber = minPage;
  }
  if (startOffset !== undefined) {
    draft.startOffset = startOffset;
    draft.endOffset = endOffset;
  }
  return draft;
}

/**
 * 仅合并**规范化后文本完全相同**的 chunk（不因相似而合并）：
 * - 保留首个 chunk 的文本与主要 headingPath；
 * - sourceLocations 取并集（保留所有页码/页内偏移/headingPath），按内容去重；
 * - pageStart = min、pageEnd = max；pageNumber 仅当所有来源唯一页时给出；
 * - 偏移只在不同来源同页且偏移一致时保留，否则省略（不伪造）；
 * - paragraphStart = min、paragraphEnd = max；headingPaths 取并集；
 * - 重新计算 tokenCount = countTokens(text)，chunkIndex 重排为 0..n-1；
 * - 不修改入参（返回全新对象/数组，metadata 与 sourceLocations 均深拷贝）。
 */
export function deduplicateChunks(chunks: ChunkDraft[]): ChunkDraft[] {
  if (!Array.isArray(chunks) || chunks.length === 0) return [];

  const groups = new Map<string, ChunkDraft[]>();
  const keyOrder: string[] = [];
  for (const chunk of chunks) {
    if (!chunk || typeof chunk.text !== "string") continue;
    const key = normalizeText(chunk.text);
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
      keyOrder.push(key);
    }
    group.push(chunk);
  }

  const result: ChunkDraft[] = [];
  for (const key of keyOrder) {
    const group = groups.get(key)!;
    if (group.length === 1) {
      result.push(cloneChunk(group[0]!, result.length));
    } else {
      result.push(mergeChunkGroup(group, result.length));
    }
  }
  return result;
}
