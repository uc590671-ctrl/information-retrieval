/**
 * 用生产检索代码跑真实模型评测（BM25 / Dense / Hybrid / HyDE）。
 *
 * 运行示例：
 *   LLM_PROVIDER=openai-compatible node --env-file=.env --import tsx \
 *     scripts/eval-retrieval.ts --modes bm25,dense,hybrid --top-k 20
 *
 * 设计要点：
 * - 直接调用 src/lib/retrieval 的 retrieve()，并像 searchService 一样执行
 *   filterAndDeduplicateHits().slice(0, topK)，不实现第二套检索逻辑；
 * - query embedding 批量预计算并缓存（结果与逐条 embedQuery 完全一致，只为节省时间）；
 * - HyDE 的假设文档也可落盘缓存，失败/中断后可以从断点续跑；
 * - 不写 retrieval_traces，不修改 app.db；只读取现有索引。
 */
import fs from "node:fs";
import path from "node:path";
import { getConfig } from "../src/lib/config";
import type { RetrievalMode, SearchHit } from "../src/lib/domain/types";
import type { AppConfig } from "../src/lib/config";
import type { EmbeddingProvider, LlmCompletionOptions, LlmProvider } from "../src/lib/providers/types";
import { createEmbeddingProvider, createLlmProvider } from "../src/lib/providers";
import type { RetrievalDeps } from "../src/lib/runtime";
import { retrieve } from "../src/lib/retrieval";
import { generateHypotheticalDocument } from "../src/lib/retrieval/hyde";
import { filterAndDeduplicateHits } from "../src/lib/rag";

const OUT_DIR = path.resolve("experiments/retrieval-eval-2026-12-19");
const DATASET_FILE = path.join(OUT_DIR, "questions.jsonl");
const META_FILE = path.join(OUT_DIR, "dataset.meta.json");
const EMBED_CACHE_FILE = path.join(OUT_DIR, "embedding-cache.json");
const HYDE_CACHE_FILE = path.join(OUT_DIR, "hyde-cache.json");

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

interface ResultRow {
  id: string;
  split: string;
  style: string;
  question: string;
  goldCount: number;
  goldMatched: number;
  firstGoldRank: number | null;
  hit1: number;
  hit20: number;
  recall20: number;
  precision20: number;
  mrr20: number;
  ndcg20: number;
  returned: number;
  degraded: boolean;
  degradationReason: string | null;
  topChunkIds: string[];
  topGoldRanks: number[];
  error?: string;
}

interface ModeResult {
  mode: RetrievalMode;
  runAt: string;
  topK: number;
  n: number;
  metrics: ReturnType<typeof summarize>;
  slices: Record<string, ReturnType<typeof summarize>>;
  rows: ResultRow[];
}

type MetricName = "hit1" | "recall20" | "precision20" | "mrr20" | "ndcg20" | "hit20";

function argValue(name: string, fallback: string): string {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function loadDataset(): EvalQuestion[] {
  const rows = fs
    .readFileSync(DATASET_FILE, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as EvalQuestion);
  if (rows.length === 0) throw new Error("评测集为空");
  return rows;
}

function round(value: number, digits = 6): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * 固定种子的 query-level bootstrap（percentile CI）。
 * 指标是各 query 上数值的均值，因此直接对行重采样即可。
 */
function bootstrapCI(
  rows: ResultRow[],
  metric: MetricName,
  iterations = 2000,
): [number, number] {
  if (rows.length === 0) return [0, 0];
  let state = 0x9e3779b9 ^ (metric.length * 2654435761) ^ rows.length;
  const rand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const values: number[] = [];
  for (let b = 0; b < iterations; b += 1) {
    let sum = 0;
    for (let i = 0; i < rows.length; i += 1) {
      sum += rows[Math.floor(rand() * rows.length)][metric];
    }
    values.push(sum / rows.length);
  }
  values.sort((a, b) => a - b);
  const lo = values[Math.floor(0.025 * iterations)];
  const hi = values[Math.min(iterations - 1, Math.floor(0.975 * iterations))];
  return [round(lo), round(hi)];
}

function summarize(rows: ResultRow[]): {
  n: number;
  hit1: number;
  recall20: number;
  precision20: number;
  mrr20: number;
  ndcg20: number;
  hit20: number;
  microRecall20: number;
  microPrecision20: number;
  avgGoldCount: number;
  avgReturned: number;
  ci95: Record<string, [number, number]>;
} {
  const n = rows.length;
  const avg = (key: MetricName): number =>
    n === 0 ? 0 : rows.reduce((sum, row) => sum + row[key], 0) / n;
  const totalGold = rows.reduce((sum, row) => sum + row.goldCount, 0);
  const totalMatched = rows.reduce((sum, row) => sum + row.goldMatched, 0);
  return {
    n,
    hit1: round(avg("hit1")),
    recall20: round(avg("recall20")),
    precision20: round(avg("precision20")),
    mrr20: round(avg("mrr20")),
    ndcg20: round(avg("ndcg20")),
    hit20: round(avg("hit20")),
    microRecall20: round(totalGold === 0 ? 0 : totalMatched / totalGold),
    microPrecision20: round(n === 0 ? 0 : totalMatched / (20 * n)),
    avgGoldCount: round(n === 0 ? 0 : totalGold / n),
    avgReturned: round(n === 0 ? 0 : rows.reduce((sum, row) => sum + row.returned, 0) / n),
    ci95: Object.fromEntries(
      (["hit1", "recall20", "precision20", "mrr20"] as MetricName[]).map((key) => [
        key,
        bootstrapCI(rows, key),
      ]),
    ),
  };
}

function buildSlices(rows: ResultRow[]): Record<string, ReturnType<typeof summarize>> {
  const groups: Record<string, ResultRow[]> = {
    all: rows,
    natural_faq: rows.filter((row) => row.split === "natural_faq"),
    synthetic: rows.filter((row) => row.split === "synthetic"),
    factoid: rows.filter((row) => row.style === "factoid"),
    advice: rows.filter((row) => row.style === "advice"),
    scenario: rows.filter((row) => row.style === "scenario"),
    paraphrase: rows.filter((row) => row.style === "paraphrase"),
    singleGold: rows.filter((row) => row.goldCount === 1),
    multiGold: rows.filter((row) => row.goldCount > 1),
  };
  const result: Record<string, ReturnType<typeof summarize>> = {};
  for (const [name, group] of Object.entries(groups)) {
    if (group.length > 0) result[name] = summarize(group);
  }
  return result;
}

function readCacheFile<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeCacheFile(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function mostCommonReason(rows: ResultRow[]): string | null {
  const counts: Record<string, number> = {};
  for (const row of rows) if (row.degradationReason) counts[row.degradationReason] = (counts[row.degradationReason] ?? 0) + 1;
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return entries.length > 0 ? `${entries[0][0]} (${entries[0][1]})` : null;
}

function scoreRow(row: ResultRow, hits: SearchHit[], question: EvalQuestion): void {
  const gold = new Set(question.gold_chunk_ids);
  const ids = hits.map((hit) => hit.chunk.id);
  const top20 = ids.slice(0, 20);
  const matched = top20.filter((id) => gold.has(id));
  const firstIndex = top20.findIndex((id) => gold.has(id));
  const gain = (rank: number): number => (top20[rank] !== undefined && gold.has(top20[rank]) ? 1 : 0);
  const dcg = top20.reduce((sum, _, i) => sum + gain(i) / Math.log2(i + 2), 0);
  const idealCount = Math.min(gold.size, 20);
  let idcg = 0;
  for (let i = 0; i < idealCount; i += 1) idcg += 1 / Math.log2(i + 2);
  row.returned = hits.length;
  row.goldCount = gold.size;
  row.goldMatched = matched.length;
  row.firstGoldRank = firstIndex >= 0 ? firstIndex + 1 : null;
  row.hit1 = top20.length > 0 && gold.has(top20[0]) ? 1 : 0;
  row.hit20 = matched.length > 0 ? 1 : 0;
  row.recall20 = gold.size > 0 ? matched.length / gold.size : 0;
  row.precision20 = matched.length / 20;
  row.mrr20 = firstIndex >= 0 ? 1 / (firstIndex + 1) : 0;
  row.ndcg20 = idcg > 0 ? dcg / idcg : 0;
  row.topChunkIds = ids;
  row.topGoldRanks = top20
    .map((id, index) => (gold.has(id) ? index + 1 : 0))
    .filter((rank) => rank > 0);
}

class MemoEmbeddingProvider implements EmbeddingProvider {
  readonly underlying: EmbeddingProvider;
  readonly cache: Record<string, number[]>;
  readonly config: AppConfig;
  private saveDirty = false;
  private saveTimer: NodeJS.Timeout | null = null;
  private inflight = new Map<string, Promise<void>>();

  constructor(underlying: EmbeddingProvider, config: AppConfig, cache: Record<string, number[]>) {
    this.underlying = underlying;
    this.config = config;
    this.cache = cache;
  }

  modelId(): string {
    return this.underlying.modelId();
  }

  dimensions(): number | undefined {
    return this.underlying.dimensions();
  }

  isMock(): boolean {
    return this.underlying.isMock();
  }

  private scheduleSave(): void {
    this.saveDirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.saveDirty) {
        writeCacheFile(EMBED_CACHE_FILE, this.cache);
        this.saveDirty = false;
      }
    }, 500);
  }

  async warm(texts: string[]): Promise<void> {
    const missing = [...new Set(texts.filter((text) => !(text in this.cache)))];
    if (missing.length === 0) return;
    const batchSize = Math.max(1, this.config.embedding.batchSize);
    const batches: string[][] = [];
    for (let i = 0; i < missing.length; i += batchSize) {
      batches.push(missing.slice(i, i + batchSize));
    }
    const concurrency = Math.max(1, Math.min(this.config.embedding.concurrency, 4));
    let cursor = 0;
    let completed = 0;
    const worker = async (): Promise<void> => {
      while (cursor < batches.length) {
        const batch = batches[cursor++];
        const vectors = await this.underlying.embedDocuments(batch);
        if (vectors.length !== batch.length) throw new Error("embedding 返回数量不一致");
        for (let i = 0; i < batch.length; i += 1) this.cache[batch[i]] = vectors[i];
        completed += batch.length;
        this.scheduleSave();
        console.log(`[eval-emb] cached ${completed}/${missing.length}`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, () => worker()));
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    writeCacheFile(EMBED_CACHE_FILE, this.cache);
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    await this.warm(texts);
    return texts.map((text) => this.cache[text]);
  }

  async embedQuery(text: string): Promise<number[]> {
    if (!(text in this.cache)) await this.warm([text]);
    return this.cache[text];
  }
}

class MemoLlmProvider implements LlmProvider {
  readonly underlying: LlmProvider;
  readonly config: AppConfig;
  readonly hydeCache: Record<string, string>;
  constructor(underlying: LlmProvider, config: AppConfig, hydeCache: Record<string, string>) {
    this.underlying = underlying;
    this.config = config;
    this.hydeCache = hydeCache;
  }
  modelId(): string {
    return this.underlying.modelId();
  }
  isMock(): boolean {
    return this.underlying.isMock();
  }
  async complete(
    messages: Array<{ role: "user" | "assistant" | "system" | "tool"; content: string }>,
    options: LlmCompletionOptions = {},
  ): Promise<string> {
    if (options.task === "hyde") {
      const question = options.context?.question ?? "";
      if (question in this.hydeCache) return this.hydeCache[question];
    }
    return this.underlying.complete(messages as never, options);
  }
}

async function warmHyde(
  ds: EvalQuestion[],
  baseLlm: LlmProvider,
  config: AppConfig,
  hydeCache: Record<string, string>,
  concurrency: number,
): Promise<void> {
  const pending = ds.filter((row) => !(row.question in hydeCache));
  if (pending.length === 0) {
    console.log(`[eval-hyde] cache hit ${ds.length}/${ds.length}`);
    return;
  }
  let cursor = 0;
  let done = 0;
  let failed = 0;
  const save = (): void => writeCacheFile(HYDE_CACHE_FILE, hydeCache);
  const worker = async (): Promise<void> => {
    while (cursor < pending.length) {
      const row = pending[cursor++];
      let lastError: unknown;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const deps: RetrievalDeps = { config, embedding: null, llm: baseLlm };
          const doc = await generateHypotheticalDocument(row.question, deps);
          hydeCache[row.question] = doc;
          done += 1;
          save();
          console.log(
            `[eval-hyde] cached ${done}/${pending.length} (total cached ${Object.keys(hydeCache).length}/${ds.length})`,
          );
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 800));
        }
      }
      if (lastError) {
        failed += 1;
        console.error(
          `[eval-hyde] FAIL ${row.id}: ${lastError instanceof Error ? lastError.message : lastError}`,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker()));
  save();
  console.log(
    `[eval-hyde] done cached=${Object.keys(hydeCache).length}/${ds.length} failed=${failed}`,
  );
  if (failed > 0) throw new Error(`HyDE 假设文档生成失败 ${failed} 条，不能继续完整评测`);
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const modes = argValue("--modes", "bm25,dense,hybrid")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean) as RetrievalMode[];
  const topK = Number(argValue("--top-k", "20"));
  const hydeConcurrency = Number(argValue("--hyde-concurrency", "4"));
  const validModes = new Set(["bm25", "dense", "hybrid", "hyde"]);
  for (const mode of modes) if (!validModes.has(mode)) throw new Error(`未知 mode: ${mode}`);
  if (!Number.isInteger(topK) || topK !== 20) {
    throw new Error("本实验固定 top-k=20（用户要求的 Hit@1 / Recall@20 / Precision@20）。");
  }
  if (!Number.isInteger(hydeConcurrency) || hydeConcurrency < 1 || hydeConcurrency > 8) {
    throw new Error("--hyde-concurrency must be [1,8]");
  }
  const ds = loadDataset();
  const datasetMeta = fs.existsSync(META_FILE)
    ? (JSON.parse(fs.readFileSync(META_FILE, "utf8")) as { kbId?: string })
    : {};
  const kbId = argValue("--kb", datasetMeta.kbId ?? "");
  if (!kbId) throw new Error("缺少知识库 ID：请用 --kb 指定，或先生成 dataset.meta.json。");
  const config = getConfig();
  const baseEmbedding = createEmbeddingProvider(config);
  const baseLlm = createLlmProvider(config);
  if (!baseEmbedding) throw new Error("未配置 embedding provider");
  if (modes.includes("hyde") && (!baseLlm || baseLlm.isMock())) {
    throw new Error("HyDE 需要配置好的真实 LLM provider");
  }
  if (baseEmbedding.isMock()) {
    console.log("[eval] WARNING: embedding is mock; these are not semantic retrieval results.");
  }

  const embedCache = readCacheFile<Record<string, number[]>>(EMBED_CACHE_FILE, {});
  const hydeCache = readCacheFile<Record<string, string>>(HYDE_CACHE_FILE, {});
  const embedding = new MemoEmbeddingProvider(baseEmbedding, config, embedCache);
  const llm = baseLlm ? new MemoLlmProvider(baseLlm, config, hydeCache) : null;
  const deps: RetrievalDeps = { config, embedding, llm };

  console.log(
    `[eval] dataset=${ds.length} modes=${modes.join(",")} kb chunks=${new Set(ds.flatMap((r) => r.gold_chunk_ids)).size} gold distinct; topK=${topK} candidateK=${Math.max(config.retrieval.candidateK, topK)}`,
  );
  console.log(
    `[eval] models: embedding=${embedding.modelId()} dimensions=${embedding.dimensions() ?? "auto"} (mock=${embedding.isMock()}), llm=${llm?.modelId() ?? "none"} embeddingBatch=${config.embedding.batchSize} embeddingConcurrency=${config.embedding.concurrency}`,
  );

  if (modes.some((mode) => mode !== "bm25")) {
    const uniqueQueries = [...new Set(ds.map((row) => row.question))];
    console.log(`[eval] warming ${uniqueQueries.length} query embeddings...`);
    await embedding.warm(uniqueQueries);
  }
  if (modes.includes("hyde")) {
    await warmHyde(ds, baseLlm as LlmProvider, config, hydeCache, hydeConcurrency);
    const hypotheticals = ds.map((row) => hydeCache[row.question]).filter((text) => typeof text === "string");
    console.log(`[eval] warming ${new Set(hypotheticals).size} hypothetical document embeddings...`);
    await embedding.warm(hypotheticals);
  }

  for (const mode of modes) {
    const rows: ResultRow[] = [];
    let i = 0;
    for (const question of ds) {
      i += 1;
      const baseRow: ResultRow = {
        id: question.id,
        split: question.split,
        style: question.style,
        question: question.question,
        goldCount: question.gold_chunk_ids.length,
        goldMatched: 0,
        firstGoldRank: null,
        hit1: 0,
        hit20: 0,
        recall20: 0,
        precision20: 0,
        mrr20: 0,
        ndcg20: 0,
        returned: 0,
        degraded: false,
        degradationReason: null,
        topChunkIds: [],
        topGoldRanks: [],
      };
      try {
        const result = await retrieve(question.question, kbId, {
          mode,
          topK,
          candidateK: Math.max(config.retrieval.candidateK, topK),
          allowBm25Fallback: false,
          deps,
        });
        const filtered = filterAndDeduplicateHits(result.hits, {
          knowledgeBaseId: kbId,
        })
          .slice(0, topK)
          .map((hit, index) => ({ ...hit, rank: index + 1 }));
        baseRow.degraded = Boolean(result.degraded);
        baseRow.degradationReason = result.degradationReason ?? null;
        scoreRow(baseRow, filtered, question);
      } catch (error) {
        baseRow.error = error instanceof Error ? error.message : String(error);
      }
      rows.push(baseRow);
      if (i % 25 === 0 || i === ds.length) {
        console.log(`[eval:${mode}] ${i}/${ds.length}`);
      }
    }
    const failures = rows.filter((row) => row.error);
    if (failures.length > 0) {
      console.error(`[eval:${mode}] ${failures.length} failures; first=${failures[0].error}`);
    }
    const result: ModeResult = {
      mode,
      runAt: new Date().toISOString(),
      topK,
      n: rows.length,
      metrics: summarize(rows),
      slices: buildSlices(rows),
      rows,
    };
    const outFile = path.join(OUT_DIR, `results.${mode}.json`);
    fs.writeFileSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
    console.log(
      `[eval:${mode}] Hit@1=${result.metrics.hit1} Recall@20=${result.metrics.recall20} Precision@20=${result.metrics.precision20} MRR@20=${result.metrics.mrr20} failures=${failures.length}`,
    );
    console.log(
      `[eval:${mode}] degraded=${rows.filter((row) => row.degraded).length}; reason=${mostCommonReason(rows) ?? "-"}; avgReturned=${result.metrics.avgReturned}`,
    );
  }
}

main().catch((error) => {
  console.error("[eval] fatal:", error);
  process.exitCode = 1;
});
