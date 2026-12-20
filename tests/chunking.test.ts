import { beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHUNKER_VERSION,
  chunkConfigHash,
  countTokens,
  decodeTokens,
  deduplicateChunks,
  DEFAULT_CHUNKING_CONFIG,
  encodeTokens,
  makeChunkId,
  splitIntoChunks,
  splitTextByTokens,
  takeTokenTail,
  TOKENIZER_NAME,
  TOKENIZER_VERSION,
  validateChunkingConfig,
  type ChunkingConfig,
} from "@/lib/chunking";
import { extractDocument, normalizeText, PARSER_VERSION, validateExtractedContent } from "@/lib/parsing";
import { makeChunkId as rawMakeChunkId } from "@/lib/domain/ids";
import type {
  ChunkDraft,
  ChunkDraftMetadata,
  DocumentType,
  ExtractedDocument,
} from "@/lib/domain/types";
import { AppError } from "@/lib/domain/errors";

const FIXTURE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string): string => path.join(FIXTURE_DIR, name);

function captureAppError(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }
  throw new Error("预期抛出 AppError，但函数正常返回了");
}

function makeDoc(
  pages: Array<{ pageNumber?: number; text: string }>,
  documentType: DocumentType = "pdf",
): ExtractedDocument {
  return {
    pages,
    metadata: { pageCount: pages.length },
    documentType,
    parserVersion: PARSER_VERSION,
  };
}

/**
 * 单页文档的强不变量：
 * - chunkIndex 连续、非空、无前导空白、无 U+FFFD、UTF-16 合法；
 * - tokenCount === countTokens(text) 且 ≤ maxTokens；
 * - startOffset/endOffset 为 UTF-16 code unit，pageText.slice 精确还原 text；
 * - chunk 按偏移严格前进（每块都带来新内容，绝不只是 overlap）；
 * - overlap 为上一块后缀、本块前缀，且 token 数 ≤ overlapTokens；
 * - 丢弃 overlap 时，块间空隙只能是空白；首块从 0 开始，末块覆盖到页尾。
 */
function assertSinglePageChunks(
  chunks: ChunkDraft[],
  pageText: string,
  config: ChunkingConfig,
  options: { expectOverlap?: boolean } = {},
): { overlapCount: number } {
  expect(chunks.length).toBeGreaterThan(0);
  let overlapCount = 0;

  chunks.forEach((chunk, index) => {
    expect(chunk.chunkIndex, `chunkIndex #${index}`).toBe(index);
    expect(chunk.text.length, `non-empty #${index}`).toBeGreaterThan(0);
    expect(chunk.text.trim().length, `non-whitespace #${index}`).toBeGreaterThan(0);
    expect(chunk.text, `no leading whitespace #${index}`).toBe(chunk.text.trimStart());
    expect(chunk.text.includes("\uFFFD"), `no U+FFFD #${index}`).toBe(false);
    expect(chunk.text.isWellFormed(), `well-formed UTF-16 #${index}`).toBe(true);
    expect(chunk.tokenCount, `tokenCount === countTokens #${index}`).toBe(countTokens(chunk.text));
    expect(chunk.tokenCount, `token limit #${index}`).toBeLessThanOrEqual(config.maxTokens);
    expect(typeof chunk.startOffset, `startOffset #${index}`).toBe("number");
    expect(typeof chunk.endOffset, `endOffset #${index}`).toBe("number");
    expect(chunk.endOffset! - chunk.startOffset!, `range length #${index}`).toBe(chunk.text.length);
    expect(pageText.slice(chunk.startOffset!, chunk.endOffset!), `slice #${index}`).toBe(chunk.text);
  });

  expect(chunks[0]!.startOffset).toBe(0);
  expect(chunks[chunks.length - 1]!.endOffset).toBe(pageText.length);

  for (let i = 1; i < chunks.length; i += 1) {
    const previous = chunks[i - 1]!;
    const current = chunks[i]!;
    expect(current.startOffset!, `start >= prev start #${i}`).toBeGreaterThanOrEqual(
      previous.startOffset!,
    );
    expect(current.endOffset!, `progress #${i}`).toBeGreaterThan(previous.endOffset!);
    // 每块都必须包含上一块结尾之后的新内容，不能“只有 overlap 没有新内容”。
    expect(
      pageText.slice(previous.endOffset!, current.endOffset!).trim().length,
      `new content #${i}`,
    ).toBeGreaterThan(0);

    if (current.startOffset! < previous.endOffset!) {
      overlapCount += 1;
      const overlap = pageText.slice(current.startOffset!, previous.endOffset!);
      expect(overlap.length, `overlap length #${i}`).toBeGreaterThan(0);
      expect(overlap.trim().length, `overlap not whitespace #${i}`).toBeGreaterThan(0);
      expect(previous.text.endsWith(overlap), `overlap is prev suffix #${i}`).toBe(true);
      expect(current.text.startsWith(overlap), `overlap is cur prefix #${i}`).toBe(true);
      expect(countTokens(overlap), `overlap token limit #${i}`).toBeLessThanOrEqual(
        config.overlapTokens,
      );
    } else {
      expect(
        pageText.slice(previous.endOffset!, current.startOffset!).trim(),
        `gap only whitespace #${i}`,
      ).toBe("");
    }
  }

  if (options.expectOverlap) expect(overlapCount, "overlap 生效").toBeGreaterThan(0);
  return { overlapCount };
}

function makeDraft(
  text: string,
  overrides: Partial<Omit<ChunkDraft, "text" | "tokenCount" | "metadata">> = {},
  metadata: ChunkDraftMetadata = {},
): ChunkDraft {
  return {
    chunkIndex: overrides.chunkIndex ?? 0,
    text,
    tokenCount: countTokens(text),
    metadata: { documentType: "pdf", ...metadata },
    ...overrides,
  };
}

/* 端到端夹具（PDF / DOCX）：在文件级 beforeAll 中解析一次。 */
let pdfFixture: ExtractedDocument;
let docxFixture: ExtractedDocument;

beforeAll(async () => {
  pdfFixture = validateExtractedContent(await extractDocument(fixture("sample.pdf"), "pdf"));
  docxFixture = validateExtractedContent(await extractDocument(fixture("sample.docx"), "docx"));
});

describe("tokenizer（gpt-tokenizer o200k_base 真实计量）", () => {
  it("导出名称与版本（含 o200k_base 与 gpt-tokenizer 包版本）", () => {
    expect(TOKENIZER_NAME).toBe("gpt-o200k");
    expect(TOKENIZER_VERSION).toContain("gpt-tokenizer");
    expect(TOKENIZER_VERSION).toContain("o200k_base");
    expect(TOKENIZER_VERSION).toMatch(/\d+\.\d+\.\d+/);
    expect(TOKENIZER_VERSION).toContain("4.1.2");
    expect(CHUNKER_VERSION.length).toBeGreaterThan(0);
    expect(DEFAULT_CHUNKING_CONFIG).toEqual({ maxTokens: 800, overlapTokens: 100 });
  });

  it("countTokens 与 encodeTokens/decodeTokens 一致，且是真实 BPE 计量", () => {
    const sample = "你好，世界！hello";
    expect(countTokens(sample)).toBe(encodeTokens(sample).length);
    expect(countTokens(sample)).toBe(5);
    expect(decodeTokens(encodeTokens(sample))).toBe(sample);
    expect(countTokens("hello world")).toBe(2);

    for (const text of ["😀🚀👨‍👩‍👧‍👦", "𠀀𠀁𠀂", "café e\u0301", "line1\n\nline2", ""]) {
      const ids = encodeTokens(text);
      expect(ids.length).toBe(countTokens(text));
      expect(decodeTokens(ids)).toBe(text);
    }

    // 长文本：token 数随内容增长；字符数与 token 数不是同一概念（不能拿字符数冒充）。
    const long = "中文 中文 中文 ".repeat(20);
    expect(countTokens(long)).toBe(encodeTokens(long).length);
    expect(countTokens(long)).toBeGreaterThan(20);
    expect(countTokens(long)).not.toBe(long.length);
  });

  it("takeTokenTail：精确后缀、≤ maxTokens、无 U+FFFD、不切开代理对", () => {
    const samples = [
      "这是中文。Hello, world! 😀🚀 结束。",
      "𠀀𠀁𠀂 rare chars and emoji 👨‍👩‍👧‍👦 end",
      "abc😀😀😀",
      "第一句。第二句！第三句？".repeat(6),
    ];
    for (const text of samples) {
      for (const limit of [1, 2, 3, 5, 8, 13, 21, 40]) {
        const tail = takeTokenTail(text, limit);
        expect(text.endsWith(tail), `tail is exact suffix ${limit}`).toBe(true);
        expect(countTokens(tail), `tail token limit ${limit}`).toBeLessThanOrEqual(limit);
        expect(tail.includes("\uFFFD"), `no U+FFFD ${limit}`).toBe(false);
        expect(tail.isWellFormed(), `well-formed ${limit}`).toBe(true);
        if (countTokens(text) <= limit) expect(tail, `full text when fits ${limit}`).toBe(text);
        if (limit >= 8) expect(tail.length, `non-empty tail ${limit}`).toBeGreaterThan(0);
      }
    }

    // 直观用例：生僻字/emoji 的多 token 字符，不能 decode 出半截字符或 U+FFFD。
    const tricky = "abc😀𠀀👨‍👩‍👧‍👦";
    const tail = takeTokenTail(tricky, 2);
    expect(tricky.endsWith(tail)).toBe(true);
    expect(tail.includes("\uFFFD")).toBe(false);
    expect(tail.isWellFormed()).toBe(true);
    expect(countTokens(tail)).toBeLessThanOrEqual(2);
  });

  it("takeTokenTail：全文可容纳时原样返回；空文本/非正上限/NaN 返回空串", () => {
    expect(takeTokenTail("hello world", 100)).toBe("hello world");
    expect(takeTokenTail("", 5)).toBe("");
    expect(takeTokenTail("hello", 0)).toBe("");
    expect(takeTokenTail("hello", -1)).toBe("");
    expect(takeTokenTail("hello", Number.NaN)).toBe("");
    expect(takeTokenTail("hello", Number.POSITIVE_INFINITY)).toBe("");
  });

  it("splitTextByTokens：连续切分、严格拼接还原原文、真实 token 计量", () => {
    const text =
      "中文没有空格".repeat(10) + " mixed English words 😀🚀𠀀 " + "结尾。".repeat(5) + "𠀀𠀁";
    const pieces = splitTextByTokens(text, 9);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.map((piece) => piece.text).join("")).toBe(text);

    let cursor = 0;
    for (const piece of pieces) {
      expect(piece.start).toBe(cursor);
      expect(piece.end).toBe(cursor + piece.text.length);
      cursor = piece.end;
      expect(piece.text.length).toBeGreaterThan(0);
      expect(piece.tokenCount).toBe(countTokens(piece.text));
      expect(piece.text.isWellFormed()).toBe(true);
      if (piece.tokenCount > 9) {
        // 唯一允许的超限：单个不可分 code point 自身 token 数 > 上限。
        expect([...piece.text].length, "single indivisible code point").toBe(1);
      }
    }
    expect(cursor).toBe(text.length);

    // 极小上限 + emoji：仍能前进且不切开代理对 / 不丢字符。
    const emoji = "ab😀𠀀cd👨‍👩‍👧‍👦ef";
    const tiny = splitTextByTokens(emoji, 1);
    expect(tiny.map((piece) => piece.text).join("")).toBe(emoji);
    for (const piece of tiny) {
      expect(piece.text.length).toBeGreaterThan(0);
      expect(piece.text.isWellFormed()).toBe(true);
    }

    const error = captureAppError(() => splitTextByTokens("abc", 0));
    expect(error.code).toBe("INVALID_REQUEST");
  });
});

describe("chunkConfigHash / CHUNKER_VERSION / makeChunkId", () => {
  it("chunkConfigHash 是稳定 16 位 hex，包含配置 + tokenizer/chunker 版本", () => {
    const base = chunkConfigHash({ maxTokens: 800, overlapTokens: 100 });
    expect(base).toMatch(/^[0-9a-f]{16}$/);
    expect(chunkConfigHash({ maxTokens: 800, overlapTokens: 100 })).toBe(base);
    expect(base).toBe("283577adab0082c5");

    // 与手动拼接的 payload（含 TOKENIZER_VERSION、CHUNKER_VERSION）一致：
    // 任一版本或配置变化都会改变 hash。
    const payload = [
      `chunker=${CHUNKER_VERSION}`,
      `tokenizer=${TOKENIZER_NAME}`,
      `tokenizerVersion=${TOKENIZER_VERSION}`,
      "maxTokens=800",
      "overlapTokens=100",
    ].join("|");
    const expected = createHash("sha256").update(payload).digest("hex").slice(0, 16);
    expect(base).toBe(expected);

    expect(chunkConfigHash({ maxTokens: 801, overlapTokens: 100 })).not.toBe(base);
    expect(chunkConfigHash({ maxTokens: 800, overlapTokens: 99 })).not.toBe(base);
  });

  it("非法配置 → INVALID_REQUEST（含 chunkConfigHash / splitIntoChunks）", () => {
    const invalidConfigs: unknown[] = [
      null,
      undefined,
      {},
      { maxTokens: 10 },
      { overlapTokens: 1 },
      { maxTokens: 0, overlapTokens: 0 },
      { maxTokens: -1, overlapTokens: 0 },
      { maxTokens: Number.NaN, overlapTokens: 0 },
      { maxTokens: Number.POSITIVE_INFINITY, overlapTokens: 0 },
      { maxTokens: 10.5, overlapTokens: 1 },
      { maxTokens: 10, overlapTokens: -1 },
      { maxTokens: 10, overlapTokens: Number.NaN },
      { maxTokens: 10, overlapTokens: 10 },
      { maxTokens: 10, overlapTokens: 11 },
      { maxTokens: 10, overlapTokens: 1.5 },
      { maxTokens: "10", overlapTokens: 1 },
    ];
    const doc = makeDoc([{ pageNumber: 1, text: "一些正文内容。" }]);
    for (const config of invalidConfigs) {
      const error = captureAppError(() => splitIntoChunks(doc, config as ChunkingConfig));
      expect(error.code, JSON.stringify(config)).toBe("INVALID_REQUEST");
    }
    for (const config of [null, { maxTokens: 0, overlapTokens: 0 }, { maxTokens: 10, overlapTokens: 10 }]) {
      const error = captureAppError(() => chunkConfigHash(config as ChunkingConfig));
      expect(error.code).toBe("INVALID_REQUEST");
    }
    expect(() => validateChunkingConfig({ maxTokens: 0, overlapTokens: 0 })).toThrowError(AppError);
    expect(() => validateChunkingConfig({ maxTokens: 800, overlapTokens: 100 })).not.toThrow();
  });

  it("makeChunkId 再导出自 domain/ids（形态稳定、可复现）", () => {
    expect(makeChunkId).toBe(rawMakeChunkId);
    const id = makeChunkId("doc_abc", 3, "manifest-v1");
    expect(id).toMatch(/^chk_[0-9a-f]{24}$/);
    expect(makeChunkId("doc_abc", 3, "manifest-v1")).toBe(id);
    expect(makeChunkId("doc_abc", 4, "manifest-v1")).not.toBe(id);
    expect(makeChunkId("doc_xyz", 3, "manifest-v1")).not.toBe(id);
  });
});

describe("splitIntoChunks — 基础与边界", () => {
  it("空文档 / 全空白页 → []；单页文本规范化且不修改入参", () => {
    const config = { maxTokens: 100, overlapTokens: 20 };
    expect(splitIntoChunks(makeDoc([]), config)).toEqual([]);
    expect(splitIntoChunks(makeDoc([{ pageNumber: 1, text: " \n\t \u00a0 " }]), config)).toEqual([]);
    expect(splitIntoChunks(makeDoc([{ text: "" }], "txt"), config)).toEqual([]);

    const extracted = makeDoc([{ pageNumber: 1, text: "  第一段。  \n\n  第二段。 " }]);
    const snapshot = JSON.stringify(extracted);
    const chunks = splitIntoChunks(extracted, config);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toBe("第一段。\n\n第二段。");
    expect(chunks[0]!.tokenCount).toBe(countTokens(chunks[0]!.text));
    expect(chunks[0]!.startOffset).toBe(0);
    expect(chunks[0]!.endOffset).toBe(chunks[0]!.text.length);
    expect(JSON.stringify(extracted)).toBe(snapshot);
  });

  it("中文无空格长文本：句子切分 + 贪心累积 + overlap，token 上限与偏移全部成立", () => {
    const raw = "这是一个没有空格的长中文文本用于验证切分器能够按句子与token窗口正确切分。".repeat(10);
    const pageText = normalizeText(raw);
    const config = { maxTokens: 40, overlapTokens: 10 };
    const chunks = splitIntoChunks(makeDoc([{ pageNumber: 1, text: raw }]), config);

    expect(chunks.length).toBeGreaterThan(3);
    const { overlapCount } = assertSinglePageChunks(chunks, pageText, config, {
      expectOverlap: true,
    });
    expect(overlapCount).toBeGreaterThan(0);

    for (const chunk of chunks) {
      expect(chunk.pageNumber).toBe(1);
      expect(chunk.pageStart).toBe(1);
      expect(chunk.pageEnd).toBe(1);
      expect(chunk.metadata.headingPath).toEqual([]);
      expect(chunk.metadata.headingPaths).toEqual([[]]);
      expect(chunk.metadata.documentType).toBe("pdf");
      expect(chunk.metadata.paragraphStart).toBe(0);
      expect(chunk.metadata.paragraphEnd).toBe(0);
      expect(chunk.metadata.tokenizerName).toBe(TOKENIZER_NAME);
      expect(chunk.metadata.tokenizerVersion).toBe(TOKENIZER_VERSION);
      expect(chunk.metadata.chunkerVersion).toBe(CHUNKER_VERSION);
      expect(chunk.metadata.sourceLocations).toHaveLength(1);
      expect(chunk.metadata.sourceLocations![0]).toMatchObject({
        pageNumber: 1,
        startOffset: chunk.startOffset,
        endOffset: chunk.endOffset,
        headingPath: [],
      });
    }
  });

  it("overlap 生效并在 overlap + 新原子超限时收缩（不超 maxTokens、不产生纯 overlap chunk）", () => {
    const base = "这是用于测试重叠收缩的中文句子组成部分".repeat(30);
    const paraA = normalizeText(splitTextByTokens(base, 40)[0]!.text + "。");
    const paraB = normalizeText(splitTextByTokens(base, 40)[0]!.text + "！");
    const pageText = `${paraA}\n\n${paraB}`;
    const config = { maxTokens: 45, overlapTokens: 10 };
    const chunks = splitIntoChunks(makeDoc([{ pageNumber: 1, text: pageText }]), config);

    expect(chunks).toHaveLength(2);
    const [first, second] = chunks as [ChunkDraft, ChunkDraft];
    expect(first.tokenCount).toBeGreaterThan(30);
    expect(second.tokenCount).toBeLessThanOrEqual(45);
    expect(second.tokenCount).toBeGreaterThan(40);
    // 第二块仍以 overlap 开头（没有完全丢弃），但比 takeTokenTail(…, 10) 短 —— 被收缩过。
    expect(second.startOffset!).toBeLessThan(first.endOffset!);
    const overlap = pageText.slice(second.startOffset!, first.endOffset!);
    expect(first.text.endsWith(overlap)).toBe(true);
    expect(second.text.startsWith(overlap)).toBe(true);
    expect(countTokens(overlap)).toBeLessThanOrEqual(10);
    const fullTail = takeTokenTail(first.text, 10);
    expect(overlap.length).toBeLessThan(fullTail.length);
    // 新原子内容完整保留（最后一个段落整体落在第二块里）。
    expect(second.text.endsWith(paraB)).toBe(true);
    assertSinglePageChunks(chunks, pageText, config, { expectOverlap: true });
  });

  it("单句远超上限：按真实 token 窗口切分，保留标点且不越界", () => {
    const sentence =
      "这是一个没有任何句号也没有换行的超长句子用来测试单句超过token上限时的窗口切分".repeat(8) + "。";
    const raw = `开头一句。\n\n${sentence}\n\n结尾一句。`;
    const pageText = normalizeText(raw);
    const config = { maxTokens: 25, overlapTokens: 5 };
    const chunks = splitIntoChunks(makeDoc([{ pageNumber: 1, text: raw }]), config);

    expect(chunks.length).toBeGreaterThan(5);
    assertSinglePageChunks(chunks, pageText, config, { expectOverlap: true });

    // 长句整体被拆成多个 chunk，但原文（含句末标点）被完整覆盖（见 helper 的偏移覆盖不变量）。
    const withinSentence = chunks.filter(
      (chunk) => chunk.metadata.paragraphStart === 1 || chunk.metadata.paragraphEnd === 1,
    );
    expect(withinSentence.length).toBeGreaterThan(3);
    const lastChunk = chunks[chunks.length - 1]!;
    expect(lastChunk.text).toContain("结尾一句。");
    expect(lastChunk.metadata.paragraphEnd).toBe(2);
    // 不存在只有 overlap 的 chunk；每块至少 1 个新 token 以上（helper 已检查 end 前进）。
    for (const chunk of chunks) expect(chunk.tokenCount).toBeGreaterThan(0);
  });

  it("偏移单位是 UTF-16 code unit：emoji / 生僻字不被切坏，slice 精确还原", () => {
    const raw = "开头😀中间𠀀结尾。".repeat(6);
    const pageText = normalizeText(raw);
    const config = { maxTokens: 7, overlapTokens: 2 };
    const chunks = splitIntoChunks(makeDoc([{ pageNumber: 1, text: raw }]), config);

    expect(chunks.length).toBeGreaterThan(3);
    assertSinglePageChunks(chunks, pageText, config, { expectOverlap: true });

    const emojiChunk = chunks.find((chunk) => chunk.text.includes("😀"))!;
    expect(emojiChunk).toBeDefined();
    expect(emojiChunk.endOffset! - emojiChunk.startOffset!).toBe(emojiChunk.text.length);
    // 含 UTF-16 代理对：code unit 长度 > code point 数量，证明偏移不是 code point 偏移。
    expect(emojiChunk.text.length).toBeGreaterThan([...emojiChunk.text].length);
    for (const chunk of chunks) {
      expect(chunk.text.isWellFormed()).toBe(true);
      expect(chunk.text).not.toContain("\uFFFD");
      expect(pageText.slice(chunk.startOffset!, chunk.endOffset!)).toBe(chunk.text);
    }
  });

  it("对未规范化输入也能工作：偏移相对 normalizeText 后的单页文本", () => {
    const raw =
      "  ＡＢＣ  第一段。\r\n\r\n\r\n第二段\t内容。  " + "补充内容。".repeat(10) + "\r\n\r\n末尾  ";
    const pageText = normalizeText(raw);
    expect(pageText).not.toBe(raw);
    const config = { maxTokens: 20, overlapTokens: 4 };
    const chunks = splitIntoChunks(makeDoc([{ pageNumber: 1, text: raw }]), config);
    assertSinglePageChunks(chunks, pageText, config);
    expect(chunks.map((chunk) => chunk.text).join("")).not.toContain("\r");
    expect(chunks[0]!.text.startsWith("ABC 第一段")).toBe(true);
  });

  it("极小上限（maxTokens=2, overlap=1）也能终止并保证每块 ≤ 上限", () => {
    const raw = "天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏。".repeat(4);
    const pageText = normalizeText(raw);
    const config = { maxTokens: 2, overlapTokens: 1 };
    const chunks = splitIntoChunks(makeDoc([{ pageNumber: 1, text: raw }]), config);
    expect(chunks.length).toBeGreaterThan(5);
    expect(chunks.length).toBeLessThan(2000);
    assertSinglePageChunks(chunks, pageText, config);
  });
});

describe("splitIntoChunks — 页码与跨页", () => {
  const p1 = "第一页开头写道，跨页切分需要保存页码范围。第一页的第二句话继续提供更多内容。";
  const p2 = "第二页承接上文。第二页第二句补充说明 pageStart 与 pageEnd 的记录方式。第二页最后一句结束。";
  const n1 = normalizeText(p1);
  const n2 = normalizeText(p2);

  it("整篇落在一个 chunk（跨页）：pageStart/pageEnd 记录范围，不填 pageNumber 与偏移", () => {
    const chunks = splitIntoChunks(
      makeDoc([
        { pageNumber: 1, text: p1 },
        { pageNumber: 2, text: p2 },
      ]),
      { maxTokens: 200, overlapTokens: 20 },
    );
    expect(chunks).toHaveLength(1);
    const chunk = chunks[0]!;
    expect(chunk.pageNumber).toBeUndefined();
    expect("pageNumber" in chunk).toBe(false);
    expect(chunk.pageStart).toBe(1);
    expect(chunk.pageEnd).toBe(2);
    expect(chunk.startOffset).toBeUndefined();
    expect(chunk.endOffset).toBeUndefined();
    expect("startOffset" in chunk).toBe(false);
    expect(chunk.text).toBe(`${n1}\n\n${n2}`);
    expect(chunk.tokenCount).toBe(countTokens(chunk.text));
    expect(chunk.metadata.sourceLocations).toEqual([
      { pageNumber: 1, startOffset: 0, endOffset: n1.length, headingPath: [] },
      { pageNumber: 2, startOffset: 0, endOffset: n2.length, headingPath: [] },
    ]);
  });

  it("跨页切分：单页 chunk 带 pageNumber；跨页 chunk 仅给 pageStart/pageEnd 且无偏移", () => {
    const config = { maxTokens: 25, overlapTokens: 5 };
    const chunks = splitIntoChunks(
      makeDoc([
        { pageNumber: 1, text: p1 },
        { pageNumber: 2, text: p2 },
      ]),
      config,
    );
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(
      chunks.some((chunk) => chunk.pageStart === 1 && chunk.pageEnd === 2),
      "至少有一个跨页 chunk",
    ).toBe(true);

    let crossPageCount = 0;
    chunks.forEach((chunk, index) => {
      expect(chunk.chunkIndex).toBe(index);
      expect(chunk.text.length).toBeGreaterThan(0);
      expect(chunk.text.trim().length).toBeGreaterThan(0);
      expect(chunk.text.isWellFormed()).toBe(true);
      expect(chunk.tokenCount).toBe(countTokens(chunk.text));
      expect(chunk.tokenCount).toBeLessThanOrEqual(config.maxTokens);

      const locations = chunk.metadata.sourceLocations!;
      expect(locations.length).toBeGreaterThan(0);
      const pageNumbers = locations.map((location) => location.pageNumber);
      if (locations.length === 1) {
        // 单页 chunk：pageNumber/pageStart/pageEnd 都为该页，偏移相对该页文本。
        expect(chunk.pageNumber).toBe(pageNumbers[0]);
        expect(chunk.pageStart).toBe(pageNumbers[0]);
        expect(chunk.pageEnd).toBe(pageNumbers[0]);
        expect(chunk.startOffset).toBe(locations[0]!.startOffset);
        expect(chunk.endOffset).toBe(locations[0]!.endOffset);
        const pageText = pageNumbers[0] === 1 ? n1 : n2;
        expect(pageText.slice(chunk.startOffset!, chunk.endOffset!)).toBe(chunk.text);
      } else {
        // 跨页 chunk：不固定 pageNumber，无单一偏移；sourceLocations 逐页可还原。
        crossPageCount += 1;
        expect(chunk.pageNumber).toBeUndefined();
        expect(chunk.pageStart).toBe(pageNumbers[0]);
        expect(chunk.pageEnd).toBe(pageNumbers[pageNumbers.length - 1]);
        expect(chunk.pageStart!).toBeLessThan(chunk.pageEnd!);
        expect(chunk.startOffset).toBeUndefined();
        expect(chunk.endOffset).toBeUndefined();
        const rebuilt = locations
          .map((location) => {
            const pageText = location.pageNumber === 1 ? n1 : n2;
            return pageText.slice(location.startOffset!, location.endOffset!);
          })
          .join("\n\n");
        expect(rebuilt).toBe(chunk.text);
      }
      for (const location of locations) {
        expect(location.pageNumber === 1 || location.pageNumber === 2).toBe(true);
        expect(location.startOffset).toBeGreaterThanOrEqual(0);
        expect(location.endOffset).toBeGreaterThan(location.startOffset!);
        expect(Array.isArray(location.headingPath)).toBe(true);
      }
    });
    expect(crossPageCount).toBeGreaterThan(0);

    // 首块从第 1 页开头开始；末块覆盖到第 2 页结尾。
    expect(chunks[0]!.metadata.sourceLocations![0]!.startOffset).toBe(0);
    expect(chunks[0]!.pageStart).toBe(1);
    const lastLocations = chunks[chunks.length - 1]!.metadata.sourceLocations!;
    const lastLocation = lastLocations[lastLocations.length - 1]!;
    expect(lastLocation.pageNumber).toBe(2);
    expect(lastLocation.endOffset).toBe(n2.length);

    // 段落序号：第 1 页段落 0，第 2 页段落 1；跨页时首尾覆盖两个段落。
    expect(chunks[0]!.metadata.paragraphStart).toBe(0);
    expect(chunks[chunks.length - 1]!.metadata.paragraphEnd).toBe(1);
  });

  it("PDF 无 pageNumber 的页面（DOCX/TXT）：不伪造页码，但仍给单页偏移与标题路径", async () => {
    const config = { maxTokens: 35, overlapTokens: 8 };
    const chunks = splitIntoChunks(docxFixture, config);
    const pageText = docxFixture.pages[0]!.text;

    expect(chunks.length).toBeGreaterThan(3);
    assertSinglePageChunks(chunks, pageText, config, { expectOverlap: true });
    for (const chunk of chunks) {
      expect(chunk.pageNumber).toBeUndefined();
      expect(chunk.pageStart).toBeUndefined();
      expect(chunk.pageEnd).toBeUndefined();
      expect(chunk.metadata.documentType).toBe("docx");
      expect(Array.isArray(chunk.metadata.headingPath)).toBe(true);
      expect(chunk.metadata.sourceLocations).toHaveLength(1);
      const location = chunk.metadata.sourceLocations![0]!;
      expect(location.pageNumber).toBeUndefined();
      expect(location.startOffset).toBe(chunk.startOffset);
      expect(location.endOffset).toBe(chunk.endOffset);
      expect(Array.isArray(location.headingPath)).toBe(true);
    }
  });
});

describe("splitIntoChunks — 标题栈 headingPath", () => {
  const md = [
    "# 第一章 概述",
    "第一章的正文内容。这里介绍整体概述，并说明文档结构。",
    "## 1.1 背景",
    "背景正文：这一节介绍背景信息。" + "背景正文内容补充说明。".repeat(8),
    "## 1.2 目标",
    "目标正文：这一节说明目标。" + "目标正文内容补充说明。".repeat(8),
    "# 第二章 方法",
    "方法正文：这一节描述方法。" + "方法正文内容补充说明。".repeat(8),
  ].join("\n\n");
  const pageText = normalizeText(md);
  const config = { maxTokens: 30, overlapTokens: 6 };

  it("Markdown 标题栈随 H1/H2 正确入栈出栈；标题行作为内容原子进入 chunk", () => {
    const chunks = splitIntoChunks(makeDoc([{ text: pageText }], "markdown"), config);
    assertSinglePageChunks(chunks, pageText, config, { expectOverlap: true });

    const withText = (needle: string): ChunkDraft[] =>
      chunks.filter((chunk) => chunk.text.includes(needle));
    const pathKey = (path: string[]): string => path.join(" > ");

    for (const chunk of chunks) {
      expect(chunk.pageNumber).toBeUndefined();
      expect(chunk.pageStart).toBeUndefined();
      expect(chunk.pageEnd).toBeUndefined();
      expect(chunk.metadata.documentType).toBe("markdown");
      expect(Array.isArray(chunk.metadata.headingPath)).toBe(true);
      const paths = chunk.metadata.headingPaths as string[][];
      expect(paths.length).toBeGreaterThan(0);
      expect(paths.some((p) => pathKey(p) === pathKey(chunk.metadata.headingPath!))).toBe(true);
      expect(chunk.metadata.paragraphStart).toBeLessThanOrEqual(chunk.metadata.paragraphEnd!);
    }

    // 一级标题段落 → ["第一章 概述"]。
    const overviewChunks = withText("这里介绍整体概述");
    expect(overviewChunks.length).toBeGreaterThan(0);
    for (const chunk of overviewChunks) {
      expect(chunk.metadata.headingPath).toEqual(["第一章 概述"]);
      for (const path of chunk.metadata.headingPaths as string[][]) {
        expect(path).not.toContain("1.1 背景");
        expect(path).not.toContain("第二章 方法");
      }
    }

    // 二级标题：headingPath 更新为 ["第一章 概述", "1.1 背景"]，且不混入后续章节。
    const backgroundChunks = withText("这一节介绍背景信息");
    expect(backgroundChunks.length).toBeGreaterThan(0);
    for (const chunk of backgroundChunks) {
      expect(chunk.metadata.headingPath).toEqual(["第一章 概述", "1.1 背景"]);
      for (const path of chunk.metadata.headingPaths as string[][]) {
        expect(path).not.toContain("第二章 方法");
        expect(path).not.toContain("1.2 目标");
      }
    }

    const goalChunks = withText("这一节说明目标");
    expect(goalChunks.length).toBeGreaterThan(0);
    for (const chunk of goalChunks) {
      expect(chunk.metadata.headingPath).toEqual(["第一章 概述", "1.2 目标"]);
      for (const path of chunk.metadata.headingPaths as string[][]) {
        expect(path).not.toContain("1.1 背景");
        expect(path).not.toContain("第二章 方法");
      }
    }

    const methodChunks = withText("这一节描述方法");
    expect(methodChunks.length).toBeGreaterThan(0);
    for (const chunk of methodChunks) {
      expect(chunk.metadata.headingPath).toEqual(["第二章 方法"]);
      const paths = chunk.metadata.headingPaths as string[][];
      // 跨节 chunk 的 headingPaths 可以包含上一节的路径（overlap 上下文），
      // 但最后一个路径必须是新章节，且不得包含更早的 1.1 小节。
      expect(paths[paths.length - 1]).toEqual(["第二章 方法"]);
      for (const path of paths) expect(path).not.toContain("1.1 背景");
    }

    // 标题行本身进入 chunk 文本，并带动 headingPath 更新（含跨节 chunk 也以新标题为准）。
    const chapterTwoHeadingChunk = chunks.find((chunk) => chunk.text.includes("# 第二章 方法"));
    expect(chapterTwoHeadingChunk).toBeDefined();
    expect(chapterTwoHeadingChunk!.metadata.headingPath).toEqual(["第二章 方法"]);
    expect(chapterTwoHeadingChunk!.metadata.headingPaths).toContainEqual(["第二章 方法"]);

    const backgroundHeadingChunk = chunks.find((chunk) => chunk.text.includes("## 1.1 背景"));
    expect(backgroundHeadingChunk).toBeDefined();
    expect(backgroundHeadingChunk!.metadata.headingPath).toEqual(["第一章 概述", "1.1 背景"]);

    // 段落序号：标题块也占一个序号（0=H1，1=正文，2=H2，3=背景正文，4=H2，5=目标正文，6=H1，7=方法正文）。
    expect(chunks.some((c) => c.metadata.paragraphStart === 3 && c.metadata.paragraphEnd === 3)).toBe(true);
    expect(chunks.some((c) => c.metadata.paragraphStart === 5 && c.metadata.paragraphEnd === 5)).toBe(true);
    expect(chunks.some((c) => c.metadata.paragraphStart === 7 && c.metadata.paragraphEnd === 7)).toBe(true);
    // paragraphStart 随文档顺序非递减。
    for (let i = 1; i < chunks.length; i += 1) {
      expect(chunks[i]!.metadata.paragraphStart!).toBeGreaterThanOrEqual(
        chunks[i - 1]!.metadata.paragraphStart!,
      );
    }
  });

  it("DOCX 的 # 标题行同样被识别：标题 / 表格 / 列表 / 补充说明的 headingPath 正确", () => {
    const chunks = splitIntoChunks(docxFixture, { maxTokens: 35, overlapTokens: 8 });
    const withText = (needle: string): ChunkDraft[] =>
      chunks.filter((chunk) => chunk.text.includes(needle));

    const intro = withText("本规范用于说明文档解析与切分的基本要求");
    expect(intro.length).toBeGreaterThan(0);
    for (const chunk of intro) expect(chunk.metadata.headingPath).toEqual(["第一章 总则"]);

    const scope = withText("适用于 PDF、DOCX、TXT 与 Markdown 文档");
    expect(scope.length).toBeGreaterThan(0);
    for (const chunk of scope) {
      expect(chunk.metadata.headingPath).toEqual(["第一章 总则", "1.1 适用范围"]);
    }

    const table = withText("字段 | 类型 | 说明");
    expect(table.length).toBeGreaterThan(0);
    for (const chunk of table) {
      expect(chunk.metadata.headingPath).toEqual(["第一章 总则", "1.2 数据表格"]);
    }

    const list = withText("有序列表第一条");
    expect(list.length).toBeGreaterThan(0);
    for (const chunk of list) {
      expect(chunk.metadata.headingPath).toEqual(["第二章 列表"]);
    }

    const supplement = withText("切分时应先按标题与段落形成候选片段");
    expect(supplement.length).toBeGreaterThan(0);
    for (const chunk of supplement) {
      expect(chunk.metadata.headingPath).toEqual(["第二章 列表", "2.1 补充说明"]);
    }

    // 标题行本身作为内容进入 chunk。
    expect(chunks.some((chunk) => chunk.text.includes("# 第一章 总则"))).toBe(true);
    expect(chunks.some((chunk) => chunk.text.includes("## 1.2 数据表格"))).toBe(true);
    expect(chunks.some((chunk) => chunk.text.includes("# 第二章 列表"))).toBe(true);
    expect(chunks.some((chunk) => chunk.text.includes("## 2.1 补充说明"))).toBe(true);
  });

  it("标题栈跨页保持：第 1 页的标题上下文延续到第 2 页，并在新标题出现时更新", () => {
    const doc = makeDoc(
      [
        { pageNumber: 1, text: "# 第一章 总则\n\n第一页的正文内容，介绍总体要求。" },
        {
          pageNumber: 2,
          text:
            "第二页开头的正文继续说明。" +
            "补充说明内容。".repeat(8) +
            "\n\n## 1.1 细则\n\n细则正文内容。",
        },
      ],
      "pdf",
    );
    const chunks = splitIntoChunks(doc, { maxTokens: 30, overlapTokens: 6 });
    // 第 2 页开头还没有出现新标题 → 继承第 1 页的标题栈。
    const pageTwoOpening = chunks.filter((chunk) => chunk.text.includes("第二页开头的正文"));
    expect(pageTwoOpening.length).toBeGreaterThan(0);
    for (const chunk of pageTwoOpening) {
      expect(chunk.metadata.headingPath).toEqual(["第一章 总则"]);
      expect(chunk.metadata.headingPaths).toContainEqual(["第一章 总则"]);
    }
    // 第 2 页的新 H2 出现后，headingPath 更新为完整路径。
    const ruleChunks = chunks.filter((chunk) => chunk.text.includes("细则正文内容"));
    expect(ruleChunks.length).toBeGreaterThan(0);
    for (const chunk of ruleChunks) {
      expect(chunk.metadata.headingPath).toEqual(["第一章 总则", "1.1 细则"]);
    }
    // 该文档的 chunk 会跨越第 1、2 页（且跨页时仍保留正确的标题上下文）。
    expect(chunks.some((chunk) => chunk.pageStart === 1 && chunk.pageEnd === 2)).toBe(true);
  });

  it("Markdown 示例文档：代码围栏内的 # 不会误判为标题，H3 与章节切换正确", async () => {
    const sampleMd = validateExtractedContent(await extractDocument(fixture("sample.md"), "markdown"));
    const chunks = splitIntoChunks(sampleMd, { maxTokens: 22, overlapTokens: 5 });
    const pageText = sampleMd.pages[0]!.text;
    assertSinglePageChunks(chunks, pageText, { maxTokens: 22, overlapTokens: 5 });

    // 代码围栏内的 "# 不是标题" 不产生 headingPath；代码内容仍保留在 chunk 文本中。
    for (const chunk of chunks) {
      for (const path of chunk.metadata.headingPaths as string[][]) {
        expect(path.join(" > ")).not.toContain("代码中的 # 不是标题");
        expect(path.join(" > ")).not.toContain("代码围栏内的井号不是标题");
        expect(path.join(" > ")).not.toContain("const value");
      }
      for (const segment of pathKeys(chunk.metadata.headingPath)) {
        expect(segment).not.toContain("不是标题");
      }
    }
    expect(chunks.some((chunk) => chunk.text.includes("// 代码中的 # 不是标题"))).toBe(true);
    expect(chunks.some((chunk) => chunk.text.includes("# 代码围栏内的井号不是标题"))).toBe(true);
    expect(chunks.some((chunk) => chunk.text.includes("const value = 1;"))).toBe(true);

    // H3 注意事项路径出现在某些 chunk 的 headingPaths 中。
    expect(
      chunks.some((chunk) =>
        (chunk.metadata.headingPaths as string[][]).some(
          (p) => p.join(" > ") === "项目说明 > 安装步骤 > 注意事项",
        ),
      ),
    ).toBe(true);

    // 使用方式章节的最后一段：headingPaths 含 ["项目说明", "使用方式"]。
    const usageParagraphChunks = chunks.filter((chunk) => chunk.text.includes("最后一段正文"));
    expect(usageParagraphChunks.length).toBeGreaterThan(0);
    for (const chunk of usageParagraphChunks) {
      expect(
        (chunk.metadata.headingPaths as string[][]).some(
          (p) => p.join(" > ") === "项目说明 > 使用方式",
        ),
      ).toBe(true);
    }

    // 附录 # 标题出栈/切换：包含附录正文的 chunk headingPath 为 ["附录"]。
    const appendixChunks = chunks.filter((chunk) => chunk.text.includes("附录正文"));
    expect(appendixChunks.length).toBeGreaterThan(0);
    for (const chunk of appendixChunks) {
      expect(chunk.metadata.headingPath).toEqual(["附录"]);
    }
    expect(chunks.some((chunk) => chunk.text.includes("# 附录"))).toBe(true);
  });
});

function pathKeys(paths: string[] | undefined): string[] {
  return paths ?? [];
}

describe("splitIntoChunks — PDF 夹具端到端", () => {
  it("真实 PDF：多页 chunk 满足 token 上限、页码/偏移/来源位置可追溯", () => {
    const config = { maxTokens: 20, overlapTokens: 5 };
    const chunks = splitIntoChunks(pdfFixture, config);
    const page1 = pdfFixture.pages[0]!.text;
    const page2 = pdfFixture.pages[1]!.text;

    expect(chunks.length).toBeGreaterThan(4);
    expect(chunks.some((chunk) => chunk.pageNumber === 1)).toBe(true);
    expect(chunks.some((chunk) => chunk.pageNumber === 2)).toBe(true);

    for (const chunk of chunks) {
      expect(chunk.text.trim().length).toBeGreaterThan(0);
      expect(chunk.text.isWellFormed()).toBe(true);
      expect(chunk.tokenCount).toBe(countTokens(chunk.text));
      expect(chunk.tokenCount).toBeLessThanOrEqual(config.maxTokens);
      expect(chunk.metadata.documentType).toBe("pdf");
      // PDF 没有结构化标题（无 # 行）→ headingPath 为空。
      expect(chunk.metadata.headingPath).toEqual([]);
      const locations = chunk.metadata.sourceLocations!;
      expect(locations.length).toBeGreaterThan(0);
      const rebuilt = locations
        .map((location) => {
          const pageText = location.pageNumber === 1 ? page1 : page2;
          return pageText.slice(location.startOffset!, location.endOffset!);
        })
        .join("\n\n");
      expect(rebuilt).toBe(chunk.text);
      if (locations.length === 1) {
        expect(chunk.pageNumber).toBe(locations[0]!.pageNumber);
        expect(chunk.pageStart).toBe(locations[0]!.pageNumber);
        expect(chunk.pageEnd).toBe(locations[0]!.pageNumber);
        expect(chunk.startOffset).toBe(locations[0]!.startOffset);
        expect(chunk.endOffset).toBe(locations[0]!.endOffset);
      } else {
        expect(chunk.pageNumber).toBeUndefined();
        expect(chunk.pageStart).toBe(locations[0]!.pageNumber);
        expect(chunk.pageEnd).toBe(locations[locations.length - 1]!.pageNumber);
        expect(chunk.startOffset).toBeUndefined();
        expect(chunk.endOffset).toBeUndefined();
      }
    }
    expect(
      chunks.some((chunk) => chunk.pageStart === 1 && chunk.pageEnd === 2),
      "真实 PDF 的跨页 chunk",
    ).toBe(true);
  });

  it("默认配置 800/100：整篇 PDF 收入一个跨页 chunk（总 token 数 < 800）", () => {
    const chunks = splitIntoChunks(pdfFixture, DEFAULT_CHUNKING_CONFIG);
    expect(chunks).toHaveLength(1);
    const chunk = chunks[0]!;
    expect(chunk.pageStart).toBe(1);
    expect(chunk.pageEnd).toBe(2);
    expect(chunk.pageNumber).toBeUndefined();
    expect(chunk.tokenCount).toBe(countTokens(chunk.text));
    expect(chunk.tokenCount).toBeLessThan(800);
    expect(chunk.text).toBe(`${pdfFixture.pages[0]!.text}\n\n${pdfFixture.pages[1]!.text}`);
    expect(chunk.tokenCount).toBe(countTokens(chunk.text));
  });

  it("切分是确定性的：同一输入重复调用结果完全相同", () => {
    const config = { maxTokens: 30, overlapTokens: 6 };
    const first = splitIntoChunks(pdfFixture, config);
    const second = splitIntoChunks(pdfFixture, config);
    expect(second).toEqual(first);
    expect(second.map((chunk) => chunk.chunkIndex)).toEqual(first.map((chunk) => chunk.chunkIndex));
  });
});

describe("deduplicateChunks", () => {
  it("仅合并规范化后文本完全相同的 chunk，保留全部来源并重排 chunkIndex", () => {
    const a = makeDraft(
      "重复的段落内容。",
      { chunkIndex: 0, pageNumber: 2, pageStart: 2, pageEnd: 2, startOffset: 10, endOffset: 20 },
      {
        headingPath: ["A"],
        paragraphStart: 1,
        paragraphEnd: 1,
        sourceLocations: [{ pageNumber: 2, startOffset: 10, endOffset: 20, headingPath: ["A"] }],
      },
    );
    const b = makeDraft(
      "重复的段落内容。",
      { chunkIndex: 1, pageNumber: 3, pageStart: 3, pageEnd: 3, startOffset: 5, endOffset: 15 },
      {
        headingPath: ["B"],
        paragraphStart: 4,
        paragraphEnd: 5,
        sourceLocations: [{ pageNumber: 3, startOffset: 5, endOffset: 15, headingPath: ["B"] }],
      },
    );
    const c = makeDraft(
      "重复的段落内容！", // 仅标点不同 → 不得合并
      { chunkIndex: 2, pageNumber: 4, pageStart: 4, pageEnd: 4, startOffset: 0, endOffset: 8 },
      {
        headingPath: ["C"],
        paragraphStart: 6,
        paragraphEnd: 6,
        sourceLocations: [{ pageNumber: 4, startOffset: 0, endOffset: 8, headingPath: ["C"] }],
      },
    );
    const d = makeDraft(
      "完全不同的内容。",
      { chunkIndex: 3, pageNumber: 5, pageStart: 5, pageEnd: 5 },
      {
        headingPath: ["D"],
        paragraphStart: 7,
        paragraphEnd: 7,
        sourceLocations: [{ pageNumber: 5, startOffset: 0, endOffset: 8, headingPath: ["D"] }],
      },
    );
    const input = [a, c, b, d];
    const snapshot = JSON.stringify(input);
    const out = deduplicateChunks(input);

    expect(out).toHaveLength(3);
    expect(out.map((chunk) => chunk.chunkIndex)).toEqual([0, 1, 2]);
    expect(JSON.stringify(input)).toBe(snapshot); // 不修改入参

    const merged = out[0]!;
    expect(merged.text).toBe("重复的段落内容。");
    expect(merged.tokenCount).toBe(countTokens(merged.text));
    expect(merged.pageStart).toBe(2);
    expect(merged.pageEnd).toBe(3);
    expect(merged.pageNumber).toBeUndefined();
    expect("pageNumber" in merged).toBe(false);
    expect(merged.startOffset).toBeUndefined();
    expect(merged.endOffset).toBeUndefined();
    expect(merged.metadata.headingPath).toEqual(["A"]);
    expect(merged.metadata.headingPaths).toContainEqual(["A"]);
    expect(merged.metadata.headingPaths).toContainEqual(["B"]);
    expect(merged.metadata.paragraphStart).toBe(1);
    expect(merged.metadata.paragraphEnd).toBe(5);
    expect(merged.metadata.sourceLocations).toEqual([
      { pageNumber: 2, startOffset: 10, endOffset: 20, headingPath: ["A"] },
      { pageNumber: 3, startOffset: 5, endOffset: 15, headingPath: ["B"] },
    ]);
    expect(merged.metadata.documentType).toBe("pdf");

    // 相似但不相同 → 保持独立，且按首次出现顺序重排。
    expect(out[1]!.text).toBe("重复的段落内容！");
    expect(out[2]!.text).toBe("完全不同的内容。");

    // 返回的是全新对象/数组（至少顶层与 metadata/sourceLocations 不共享引用）。
    expect(out[0]).not.toBe(a);
    expect(out[0]!.metadata).not.toBe(a.metadata);
    expect(out[0]!.metadata.sourceLocations).not.toBe(a.metadata.sourceLocations);
    expect(out[1]).not.toBe(c);
    expect(out[2]).not.toBe(d);
  });

  it("同页重复但偏移不同：保留 pageNumber，偏移因歧义省略，sourceLocations 全保留", () => {
    const x = makeDraft(
      "同页重复文本。",
      { pageNumber: 2, pageStart: 2, pageEnd: 2, startOffset: 0, endOffset: 8 },
      {
        headingPath: ["X"],
        sourceLocations: [{ pageNumber: 2, startOffset: 0, endOffset: 8, headingPath: ["X"] }],
      },
    );
    const y = makeDraft(
      "同页重复文本。",
      { pageNumber: 2, pageStart: 2, pageEnd: 2, startOffset: 50, endOffset: 58 },
      {
        headingPath: ["Y"],
        sourceLocations: [{ pageNumber: 2, startOffset: 50, endOffset: 58, headingPath: ["Y"] }],
      },
    );
    const out = deduplicateChunks([x, y]);
    expect(out).toHaveLength(1);
    const merged = out[0]!;
    expect(merged.pageNumber).toBe(2);
    expect(merged.pageStart).toBe(2);
    expect(merged.pageEnd).toBe(2);
    expect(merged.startOffset).toBeUndefined();
    expect(merged.endOffset).toBeUndefined();
    expect(merged.metadata.sourceLocations).toEqual([
      { pageNumber: 2, startOffset: 0, endOffset: 8, headingPath: ["X"] },
      { pageNumber: 2, startOffset: 50, endOffset: 58, headingPath: ["Y"] },
    ]);
  });

  it("同页且偏移一致：保留唯一页与偏移；sourceLocations 相同项去重", () => {
    const location = { pageNumber: 2, startOffset: 4, endOffset: 9, headingPath: ["Z"] };
    const a = makeDraft(
      "完全一样。",
      { pageNumber: 2, pageStart: 2, pageEnd: 2, startOffset: 4, endOffset: 9 },
      { headingPath: ["Z"], sourceLocations: [location] },
    );
    const b = makeDraft(
      "完全一样。",
      { pageNumber: 2, pageStart: 2, pageEnd: 2, startOffset: 4, endOffset: 9 },
      { headingPath: ["Z"], sourceLocations: [location] },
    );
    const out = deduplicateChunks([a, b]);
    expect(out).toHaveLength(1);
    expect(out[0]!.pageNumber).toBe(2);
    expect(out[0]!.startOffset).toBe(4);
    expect(out[0]!.endOffset).toBe(9);
    expect(out[0]!.metadata.sourceLocations).toEqual([location]);
  });

  it("按 normalizeText 后的文本判等（空白差异合并）；首项文本保留", () => {
    const a = makeDraft("a  b", { pageNumber: 1, pageStart: 1, pageEnd: 1 });
    const b = makeDraft("a b", { pageNumber: 2, pageStart: 2, pageEnd: 2 });
    const out = deduplicateChunks([a, b]);
    expect(out).toHaveLength(1);
    expect(out[0]!.text).toBe("a  b");
    expect(out[0]!.tokenCount).toBe(countTokens("a  b"));
    expect(out[0]!.pageStart).toBe(1);
    expect(out[0]!.pageEnd).toBe(2);
    expect(out[0]!.pageNumber).toBeUndefined();
    // metadata 未带 sourceLocations 时，从 chunk 顶层字段合成来源，避免丢失页码。
    expect(out[0]!.metadata.sourceLocations).toHaveLength(2);
    expect(out[0]!.metadata.sourceLocations!.map((l) => l.pageNumber)).toEqual([1, 2]);
  });

  it("不得因相似而误删：标点 / 空格 / 大小写不同均视为不同文本", () => {
    const texts = ["证据内容。", "证据内容！", "证据 内容。", "证据内容", "证据 内容", "ABC", "abc"];
    const chunks = texts.map((text, index) =>
      makeDraft(text, { chunkIndex: index, pageNumber: 1, pageStart: 1, pageEnd: 1 }),
    );
    const out = deduplicateChunks(chunks);
    expect(out).toHaveLength(texts.length);
    expect(out.map((chunk) => chunk.text)).toEqual(texts);
  });

  it("空输入返回 []；单个 chunk 也返回副本并重排 chunkIndex", () => {
    expect(deduplicateChunks([])).toEqual([]);
    const single = makeDraft("唯一的内容。", { chunkIndex: 7, pageNumber: 1, pageStart: 1, pageEnd: 1 });
    const out = deduplicateChunks([single]);
    expect(out).toHaveLength(1);
    expect(out[0]!.chunkIndex).toBe(0);
    expect(out[0]).not.toBe(single);
    expect(out[0]!.metadata).not.toBe(single.metadata);
  });

  it("与 splitIntoChunks 串联：重复内容合并、无重复时保持顺序与 token 计量", () => {
    // 两页包含完全相同的一段文本（重复出现）。
    const shared = "这是一段会在两页中重复出现的说明文字，用于验证去重时的来源合并与页码范围。";
    const doc = makeDoc([
      { pageNumber: 1, text: `${shared}\n\n第一页独有的内容。` },
      { pageNumber: 2, text: `${shared}\n\n第二页独有的内容。` },
    ]);
    const chunks = splitIntoChunks(doc, { maxTokens: 200, overlapTokens: 0 });
    // 默认 split 不跨页删除重复；重复片段可能跨页合并，因此先按规范化文本统计。
    const normalizedTexts = chunks.map((chunk) => normalizeText(chunk.text));
    expect(new Set(normalizedTexts).size).toBeLessThanOrEqual(chunks.length);

    const deduped = deduplicateChunks(chunks);
    expect(deduped.map((chunk) => chunk.chunkIndex)).toEqual(deduped.map((_, index) => index));
    for (const chunk of deduped) {
      expect(chunk.tokenCount).toBe(countTokens(chunk.text));
      expect(chunk.tokenCount).toBeLessThanOrEqual(200);
      expect(chunk.text.trim().length).toBeGreaterThan(0);
      // 合并后来源位置不能丢失。
      expect(chunk.metadata.sourceLocations!.length).toBeGreaterThan(0);
    }
    const texts = deduped.map((chunk) => chunk.text);
    expect(new Set(texts).size).toBe(texts.length);
  });
});
