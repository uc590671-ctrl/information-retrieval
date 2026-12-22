import { SEARCH_LIMITS } from "@/lib/config/limits";
import { DEGRADATION_REASONS } from "@/lib/domain/degradation";
import { AppError, isAppError } from "@/lib/domain/errors";
import type { ChatMessage, RetrievalResult } from "@/lib/domain/types";
import { logEvent } from "@/lib/observability/logger";
import type { RetrievalDeps } from "@/lib/runtime";
import { hasActiveChunksForKb } from "@/lib/storage/chunkRepo";
import { bm25Search } from "./bm25";
import {
  combineRouteOutcomes,
  describeErrorCode,
  toRouteOutcome,
} from "./combine";
import { denseSearch } from "./dense";
import { hybridSearch } from "./hybrid";
import type { SearchExecOptions } from "./options";
import { normalizeTopK } from "./options";

/**
 * HyDE（Hypothetical Document Embeddings）检索（§9、§23）。
 *
 * 固定流程：
 *   1. 生成假设性说明 `generateHypotheticalDocument(question)`（仅用于向量召回）；
 *   2. 并行：`bm25Search(真实 query)` + `denseSearch(假设文档, source='hyde_dense')`；
 *   3. 两路成功 → RRF（inputs: bm25 + hyde_dense；weights: bm25→rrfWeightBm25，
 *      hyde_dense→rrfWeightDense），融合命中 source='hybrid'，sourceRanks 含两路；
 *   4. 失败/降级策略与 hybrid 相同（见 combine.ts），但原因码用 HYDE_* 系列；
 *   5. 假设文档**绝不进入** hits/evidence；`queryUsed` 始终是真实检索 query。
 *
 * 假设文档生成失败时回退 `hybridSearch(question)`：
 *   - hybrid 未降级 → reason = HYDE_FALLBACK_TO_HYBRID；
 *   - hybrid 也降级 → reason = `HYDE_FALLBACK_TO_HYBRID+<hybridReason>`（保留两因）；
 *   - mode 仍为 'hyde'，degraded=true；hybrid 也失败则正常抛错。
 *
 * LLM 未配置（非空 query）→ 直接抛 `MODEL_NOT_CONFIGURED`（不静默回退）。
 * 空/纯空白 query → 空结果（不触发 provider 检查）。
 */

/** HyDE 系统提示：只要求写"可能出现在资料中的假设性说明"，仅用于向量召回。 */
export const HYDE_SYSTEM_PROMPT = [
  "仅用于向量召回。用问题原语言写一段约80–150字的假设性资料正文。",
  "保留实体、术语、数字、日期、限定和否定条件。不要直接作答、下结论、加标题、列表、链接或引用。",
].join("\n");

function buildHydeMessages(question: string): ChatMessage[] {
  return [
    { role: "system", content: HYDE_SYSTEM_PROMPT },
    { role: "user", content: question },
  ];
}

/** 清理模型输出：去空白、去 Markdown 围栏、合并多段空白、截断到 maxHydeChars。 */
function cleanHypotheticalText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/^\uFEFF/, "").trim();
  if (text === "") return "";
  text = text
    .replace(/^```[A-Za-z0-9_-]*\s*\n?/, "")
    .replace(/\n?```\s*$/, "")
    .trim();
  text = text.replace(/\s+/g, " ").trim();
  if (text === "") return "";
  const maxChars = SEARCH_LIMITS.maxHydeChars;
  const chars = Array.from(text);
  if (chars.length > maxChars) text = chars.slice(0, maxChars).join("").trim();
  return text;
}

/**
 * 让 LLM 针对问题写一段假设性说明（仅用于向量召回，不可作为证据）。
 * - LLM 为空 → `MODEL_NOT_CONFIGURED`；
 * - 空问题 → `INVALID_REQUEST`；
 * - 返回空/空白、调用失败 → 抛错（AppError）；成功返回裁剪后的非空字符串（≤2000 字符）。
 */
export async function generateHypotheticalDocument(
  question: string,
  deps: RetrievalDeps,
): Promise<string> {
  if (!deps.llm) {
    throw new AppError(
      "MODEL_NOT_CONFIGURED",
    "尚未配置 LLM 服务，无法生成 HyDE 假设文档。请在页面右上角「API 设置」中配置 LLM。",
    );
  }
  const q = typeof question === "string" ? question.trim() : "";
  if (q === "") {
    throw new AppError("INVALID_REQUEST", "生成 HyDE 假设文档需要非空问题。");
  }

  let raw: string;
  try {
    raw = await deps.llm.complete(buildHydeMessages(q), {
      task: "hyde",
      context: { question: q },
      temperature: deps.config.llm.temperature,
      maxTokens: deps.config.rag.hydeMaxOutputTokens,
    });
  } catch (error) {
    if (isAppError(error)) throw error;
    throw new AppError("ANSWER_GENERATION_FAILED", "HyDE 假设文档生成失败，请稍后重试。", {
      cause: error,
      retryable: true,
      details: { operation: "hyde" },
    });
  }

  const cleaned = cleanHypotheticalText(raw);
  if (cleaned === "") {
    throw new AppError(
      "ANSWER_GENERATION_FAILED",
      "HyDE 假设文档生成失败：模型返回了空内容。",
      { retryable: true, details: { operation: "hyde" } },
    );
  }
  return cleaned;
}

export async function hydeSearch(
  question: string,
  knowledgeBaseId: string,
  options: SearchExecOptions,
): Promise<RetrievalResult> {
  const text = typeof question === "string" ? question : "";
  if (text.trim() === "") {
    return { mode: "hyde", queryUsed: text, hits: [], degraded: false };
  }

  const { deps } = options;
  if (!deps.llm) {
    throw new AppError(
      "MODEL_NOT_CONFIGURED",
    "尚未配置 LLM 服务，无法使用 HyDE 检索（需要 LLM 生成假设文档）。请在页面右上角「API 设置」中配置 LLM。",
    );
  }

  const topK = normalizeTopK(options.topK, 0);
  const candidateK = normalizeTopK(options.candidateK, topK);
  const prefetchK = Math.max(candidateK, topK);
  if (!topK || !hasActiveChunksForKb(knowledgeBaseId)) {
    return { mode: "hyde", queryUsed: text, hits: [], degraded: false };
  }

  // ---- 第 1 步：生成假设文档；失败则回退 hybrid ----
  // 缺少 embedding 时不会用到假设文档。保留 denseSearch 原有的未配置错误和单路降级。
  let hypotheticalDocument = text;
  try {
    const generate = async () => {
      const document = await generateHypotheticalDocument(text, deps);
      logEvent("hyde_document_generated", { knowledgeBaseId, documentChars: document.length });
      return document;
    };
    if (deps.embedding) {
      hypotheticalDocument = deps.queryCache
        ? await deps.queryCache.run("hyde", [deps.llm.modelId(), text], generate)
        : await generate();
    }
  } catch (generationError) {
    logEvent(
      "hyde_generation_failed",
      {
        knowledgeBaseId,
        errorCode: describeErrorCode(generationError),
        fallback: "hybrid",
      },
      "warn",
    );
    const hybrid = await hybridSearch(text, knowledgeBaseId, options);
    let reason: string = DEGRADATION_REASONS.HYDE_FALLBACK_TO_HYBRID;
    if (hybrid.degraded && hybrid.degradationReason) {
      // 保留 hybrid 自身降级原因，同时保证包含 HYDE_FALLBACK_TO_HYBRID。
      reason = `${DEGRADATION_REASONS.HYDE_FALLBACK_TO_HYBRID}+${hybrid.degradationReason}`;
    }
    return {
      mode: "hyde",
      queryUsed: text,
      hits: hybrid.hits,
      degraded: true,
      degradationReason: reason,
    };
  }

  // ---- 第 2 步：真实 query 做 BM25 + 假设文档做 Dense（source='hyde_dense'） ----
  const routeOptions: SearchExecOptions = {
    deps,
    topK: prefetchK,
    candidateK: prefetchK,
    allowBm25Fallback: options.allowBm25Fallback,
  };
  const [bm25Settled, denseSettled] = await Promise.allSettled([
    bm25Search(text, knowledgeBaseId, routeOptions),
    denseSearch(hypotheticalDocument, knowledgeBaseId, {
      ...routeOptions,
      source: "hyde_dense",
    }),
  ]);

  return combineRouteOutcomes({
    mode: "hyde",
    queryUsed: text,
    knowledgeBaseId,
    options,
    bm25: toRouteOutcome(bm25Settled),
    dense: toRouteOutcome(denseSettled),
    denseSource: "hyde_dense",
    reasons: {
      denseFailed: DEGRADATION_REASONS.HYDE_DENSE_FAILED,
      bm25Failed: DEGRADATION_REASONS.HYDE_BM25_FAILED,
    },
  });
}
