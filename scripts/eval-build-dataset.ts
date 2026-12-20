/**
 * 为当前知识库构建可复核的检索评测集（人工原生 FAQ + LLM 合成的证据题）。
 *
 * 运行：
 *   node --env-file=.env --import tsx scripts/eval-build-dataset.ts --per-chunk 8
 *
 * 输出：
 *   experiments/retrieval-eval-2026-12-19/questions.jsonl
 *
 * 每条合成题都带一段必须在 chunk 中逐字出现的 evidence_quote。最终 gold 集合是
 * 所有包含该 quote 的 active chunk（因此能够覆盖原文中的重复段落和 overlap）。
 * 原文档内部的 FAQ 也作为自然问法单独列出，便于和合成题分开报告。
 */
import fs from "node:fs";
import path from "node:path";
import { getConfig } from "../src/lib/config";
import { createLlmProvider } from "../src/lib/providers";
import type { LlmProvider } from "../src/lib/providers/types";
import { extractFirstJsonObject } from "../src/lib/retrieval/rewrite";
import { listKnowledgeBases } from "../src/lib/storage/knowledgeBaseRepo";
import { listActiveChunksForKb } from "../src/lib/storage/chunkRepo";

interface EvalQuestion {
  id: string;
  split: "natural_faq" | "synthetic";
  style: string;
  question: string;
  answer: string;
  evidence_quote: string;
  source_chunk_index: number;
  source_chunk_id: string;
  gold_chunk_ids: string[];
  gold_chunk_indexes: number[];
  quote_match: "exact" | "loose";
}

interface RawItem {
  style?: unknown;
  question?: unknown;
  answer?: unknown;
  evidence_quote?: unknown;
}

interface ChunkLite {
  id: string;
  index: number;
  text: string;
}

const VALID_STYLES = new Set(["factoid", "advice", "scenario", "paraphrase"]);
const OUT_DIR = path.resolve("experiments/retrieval-eval-2026-12-19");
const RAW_FILE = path.join(OUT_DIR, "synthetic.raw.jsonl");
const OUT_FILE = path.join(OUT_DIR, "questions.jsonl");
const META_FILE = path.join(OUT_DIR, "dataset.meta.json");

function argValue(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function normalizeForMatch(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
}

function normalizeLoose(text: string): string {
  return normalizeForMatch(text).replace(/[^\p{L}\p{N}]/gu, "");
}

function quoteMatch(text: string, quote: string): "exact" | "loose" | null {
  if (normalizeForMatch(text).includes(normalizeForMatch(quote))) return "exact";
  const looseQuote = normalizeLoose(quote);
  if (looseQuote.length >= 10 && normalizeLoose(text).includes(looseQuote)) return "loose";
  return null;
}

function goldForQuote(
  chunks: ChunkLite[],
  quote: string,
): { ids: string[]; indexes: number[]; match: "exact" | "loose" } | null {
  const exact = chunks.filter(
    (chunk) => normalizeForMatch(chunk.text).includes(normalizeForMatch(quote)),
  );
  if (exact.length > 0) {
    return {
      ids: exact.map((chunk) => chunk.id),
      indexes: exact.map((chunk) => chunk.index),
      match: "exact",
    };
  }
  const looseQuote = normalizeLoose(quote);
  if (looseQuote.length < 10) return null;
  const loose = chunks.filter((chunk) => normalizeLoose(chunk.text).includes(looseQuote));
  if (loose.length === 0) return null;
  return {
    ids: loose.map((chunk) => chunk.id),
    indexes: loose.map((chunk) => chunk.index),
    match: "loose",
  };
}

function questionKey(question: string): string {
  return normalizeLoose(question);
}

function buildMessages(chunk: ChunkLite, perChunk: number): Array<{
  role: "system" | "user";
  content: string;
}> {
  return [
    {
      role: "system",
      content: [
        "你在为一个中文校园反诈 RAG 检索系统构建带证据的可复核评测集。",
        "只能依据用户给出的单个 chunk 出题，不能使用外部知识，不能臆造。",
        "请输出严格 JSON（不要 Markdown 代码围栏），格式为：",
        '{"items":[{"style":"factoid|advice|scenario|paraphrase","question":"...","answer":"...","evidence_quote":"..."}]}',
      ].join("\n"),
    },
    {
      role: "user",
      content: [
        `请为下面这个 chunk 写 ${perChunk} 个不同的、像真实用户会问的检索问题。`,
        "",
        "硬性要求：",
        `1. style 只能用 factoid / advice / scenario / paraphrase，四种风格尽量各占约四分之一。`,
        "2. question 必须能仅凭本 chunk 回答；问题要具体、无歧义，不要写“这篇文档讲了什么”这类泛问，也不要只写“如何防范诈骗”这类会命中大量段落的问题。",
        "3. 不要照抄大段原文，问题里不要出现“该 chunk / 这段材料 / 上面提到”等指代。用自然的中文问法；paraphrase 风格尤其要换用同义表达。",
        "4. evidence_quote 必须是从本 chunk 原样复制的连续子串（15–90 个字符），不能改写、总结、拼接或加省略号；它要能直接支持 answer。",
        "5. answer 用 1–2 句简洁回答，只能使用本 chunk 的信息。",
        "6. 忽略 URL、视频链接、来源列表等排版噪声，优先以正文中的骗局套路、案例、防范建议、FAQ、求助渠道为出题依据；如果本 chunk 主要是渠道/链接目录，就围绕其中明确写出的机构、电话、用途出题。",
        "7. 本批问题不得互相重复；不要直接照抄原文里已有的完整疑问句。",
        "",
        `chunk_index（只用于区分材料，不要在问题里提及）：${chunk.index}`,
        "----- CHUNK TEXT START -----",
        chunk.text,
        "----- CHUNK TEXT END -----",
        "",
        `请只返回 JSON 对象，包含 ${perChunk} 个 items。`,
      ].join("\n"),
    },
  ];
}

function validateItems(
  raw: unknown,
  chunk: ChunkLite,
): Array<{ style: string; question: string; answer: string; evidence_quote: string }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const items = (raw as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const result: Array<{ style: string; question: string; answer: string; evidence_quote: string }> = [];
  for (const item of items as RawItem[]) {
    if (!item || typeof item !== "object") continue;
    const style = typeof item.style === "string" ? item.style.trim().toLowerCase() : "";
    const question = typeof item.question === "string" ? item.question.trim() : "";
    const answer = typeof item.answer === "string" ? item.answer.trim() : "";
    const evidenceQuote =
      typeof item.evidence_quote === "string" ? item.evidence_quote.trim() : "";
    if (!VALID_STYLES.has(style)) continue;
    if (question.length < 6 || question.length > 160) continue;
    if (answer.length < 6 || answer.length > 400) continue;
    if (evidenceQuote.length < 10 || evidenceQuote.length > 180) continue;
    if (quoteMatch(chunk.text, evidenceQuote) === null) continue;
    result.push({ style, question, answer, evidence_quote: evidenceQuote });
  }
  return result;
}

async function generateForChunk(
  provider: LlmProvider,
  chunk: ChunkLite,
  perChunk: number,
): Promise<Array<{ style: string; question: string; answer: string; evidence_quote: string }>> {
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const rawText = await provider.complete(buildMessages(chunk, perChunk), {
        json: true,
        temperature: 0.5,
        maxTokens: 4000,
      });
      const parsed = extractFirstJsonObject(rawText);
      const valid = validateItems(parsed, chunk);
      if (valid.length >= Math.max(4, Math.ceil(perChunk / 2))) return valid;
      lastError = `only ${valid.length} valid items (parsed=${parsed !== undefined})`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
  }
  throw new Error(
    `chunk ${chunk.index} (${chunk.id}) generation failed after retries: ${lastError}`,
  );
}

interface FaqPair {
  question: string;
  answer: string;
  chunk: ChunkLite;
}

/** 从材料自带的 question/answer 字段提取自然问法（不调用模型）。 */
function extractFaqPairs(chunks: ChunkLite[]): FaqPair[] {
  const pairs: FaqPair[] = [];
  for (const chunk of chunks) {
    const text = chunk.text;
    const questionRe = /(\d+)\.\s*question\s*[:：]\s*([^\n]+?)[;；]\s*answer\s*[:：]\s*([^\n]+?)(?=[;；]\s*(?:options|explain|tag|videos|source)\s*[:：]|$)/gim;
    let match: RegExpExecArray | null;
    while ((match = questionRe.exec(text)) !== null) {
      const question = match[2].replace(/\s+/g, " ").trim();
      const answer = match[3].replace(/\s+/g, " ").trim();
      if (question.length >= 6) pairs.push({ question, answer, chunk });
    }
  }
  return pairs;
}

function loadExistingRaw(): Map<string, EvalQuestion[]> {
  const map = new Map<string, EvalQuestion[]>();
  if (!fs.existsSync(RAW_FILE)) return map;
  for (const line of fs.readFileSync(RAW_FILE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line) as { source_chunk_id?: string; items?: EvalQuestion[] };
      if (record.source_chunk_id && Array.isArray(record.items)) {
        map.set(record.source_chunk_id, record.items);
      }
    } catch {
      // 忽略未写完的最后一行，允许续跑。
    }
  }
  return map;
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const perChunk = Number(argValue("--per-chunk", "8"));
  const concurrency = Number(argValue("--concurrency", "4"));
  const kbFilter = argValue("--kb", "");
  if (!Number.isInteger(perChunk) || perChunk < 2 || perChunk > 12) {
    throw new Error("--per-chunk must be an integer in [2, 12]");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) {
    throw new Error("--concurrency must be an integer in [1, 10]");
  }

  const config = getConfig();
  const provider = createLlmProvider(config);
  if (!provider || provider.isMock()) {
    throw new Error("需要配置好的真实 LLM provider（不能是 mock）来合成评测题。");
  }

  const kbs = listKnowledgeBases().filter((kb) => !kbFilter || kb.id === kbFilter);
  if (kbs.length !== 1) {
    throw new Error(`期望恰好 1 个知识库，实际 ${kbs.length} 个；请用 --kb 指定。`);
  }
  const kb = kbs[0];
  const chunks: ChunkLite[] = listActiveChunksForKb(kb.id)
    .sort((a, b) => a.documentId.localeCompare(b.documentId) || a.chunkIndex - b.chunkIndex)
    .map((chunk) => ({ id: chunk.id, index: chunk.chunkIndex, text: chunk.text }));
  if (chunks.length === 0) throw new Error("当前知识库没有 active chunks。");
  console.log(
    `[eval-build] kb=${kb.id} chunks=${chunks.length} perChunk=${perChunk} concurrency=${concurrency} llm=${provider.modelId()}`,
  );

  const existing = loadExistingRaw();
  const pending = chunks.filter((chunk) => !existing.has(chunk.id));
  console.log(`[eval-build] already done=${existing.size}, pending=${pending.length}`);

  let cursor = 0;
  let successes = 0;
  let failures = 0;
  const work = async (): Promise<void> => {
    while (cursor < pending.length) {
      const chunk = pending[cursor++];
      try {
        const items = await generateForChunk(provider, chunk, perChunk);
        const normalized = items
          .map((item, idx) => ({ ...item, idx }))
          .filter(
            (item, index, all) =>
              all.findIndex((other) => questionKey(other.question) === questionKey(item.question)) ===
              index,
          )
          .map((item, idx) => ({
            id: `syn_${String(chunk.index).padStart(2, "0")}_${String(idx + 1).padStart(2, "0")}`,
            split: "synthetic" as const,
            style: item.style,
            question: item.question,
            answer: item.answer,
            evidence_quote: item.evidence_quote,
            source_chunk_index: chunk.index,
            source_chunk_id: chunk.id,
            gold_chunk_ids: [],
            gold_chunk_indexes: [],
            quote_match: "exact" as const,
          }));
        fs.appendFileSync(
          RAW_FILE,
          `${JSON.stringify({ source_chunk_id: chunk.id, source_chunk_index: chunk.index, items: normalized })}\n`,
        );
        existing.set(chunk.id, normalized);
        successes += 1;
        console.log(
          `[eval-build] ok chunk=${chunk.index} items=${normalized.length} (${successes} ok, ${failures} fail)`,
        );
      } catch (error) {
        failures += 1;
        console.error(
          `[eval-build] FAIL chunk=${chunk.index}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => work()));

  // 汇总并补全 gold 集合。
  const allSynthetic = chunks.flatMap((chunk) => existing.get(chunk.id) ?? []);
  const rows: EvalQuestion[] = [];
  for (const item of allSynthetic) {
    const gold = goldForQuote(chunks, item.evidence_quote);
    if (!gold) continue;
    rows.push({
      ...item,
      gold_chunk_ids: gold.ids,
      gold_chunk_indexes: gold.indexes,
      quote_match: gold.match,
    });
  }

  // 自然问法：原文档内部自带的 FAQ 问句；gold 用问题原文在 chunk 中的逐字出现来定位。
  const faqPairs = extractFaqPairs(chunks);
  const seenFaq = new Set<string>();
  let faqNo = 0;
  for (const pair of faqPairs) {
    const key = questionKey(pair.question);
    if (seenFaq.has(key)) continue;
    seenFaq.add(key);
    const gold = goldForQuote(chunks, pair.question);
    if (!gold) continue;
    faqNo += 1;
    rows.push({
      id: `faq_${String(faqNo).padStart(3, "0")}`,
      split: "natural_faq",
      style: "natural",
      question: pair.question,
      answer: pair.answer,
      evidence_quote: pair.question,
      source_chunk_index: pair.chunk.index,
      source_chunk_id: pair.chunk.id,
      gold_chunk_ids: gold.ids,
      gold_chunk_indexes: gold.indexes,
      quote_match: gold.match,
    });
  }

  // 全局去重：相同问题（去标点空白后）保留第一条。
  const unique: EvalQuestion[] = [];
  const seenQuestion = new Set<string>();
  for (const row of rows) {
    const key = questionKey(row.question);
    if (!key || seenQuestion.has(key)) continue;
    seenQuestion.add(key);
    unique.push(row);
  }
  fs.writeFileSync(OUT_FILE, `${unique.map((row) => JSON.stringify(row)).join("\n")}\n`);

  const stats = {
    createdAt: new Date().toISOString(),
    kbId: kb.id,
    kbName: kb.name,
    chunks: chunks.length,
    perChunk,
    llmModel: provider.modelId(),
    synthetic: unique.filter((row) => row.split === "synthetic").length,
    naturalFaq: unique.filter((row) => row.split === "natural_faq").length,
    quoteMatch: {
      exact: unique.filter((row) => row.quote_match === "exact").length,
      loose: unique.filter((row) => row.quote_match === "loose").length,
    },
    styleCounts: Object.fromEntries(
      [...new Set(unique.map((row) => row.style))].map((style) => [
        style,
        unique.filter((row) => row.style === style).length,
      ]),
    ),
    goldSizeCounts: Object.fromEntries(
      [...new Set(unique.map((row) => row.gold_chunk_ids.length))]
        .sort((a, b) => a - b)
        .map((size) => [String(size), unique.filter((row) => row.gold_chunk_ids.length === size).length]),
    ),
    output: path.relative(process.cwd(), OUT_FILE),
  };
  fs.writeFileSync(META_FILE, `${JSON.stringify(stats, null, 2)}\n`);
  console.log(`[eval-build] wrote ${unique.length} questions to ${OUT_FILE}`);
  console.log(JSON.stringify(stats, null, 2));
  if (failures > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error("[eval-build] fatal:", error);
  process.exitCode = 1;
});
