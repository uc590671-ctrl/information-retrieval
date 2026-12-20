import { newId, nowIso, queryHash } from "@/lib/domain/ids";
import type { RetrievalMode, SearchHit } from "@/lib/domain/types";
import { getConfig } from "@/lib/config";
import { row, run, parseJsonColumn, asString } from "./db";

/**
 * 检索追踪：只保存 query 哈希与内部 chunk ID / 排名 / 融合参数，默认不保存原始 query
 * 或 prompt 文本。用于调试 Hybrid/HyDE 的来源归因与可复现性核对。
 */
export interface RetrievalTraceInput {
  requestId: string;
  mode: RetrievalMode;
  /** 原始 query（仅用于哈希）；未提供时退回 queryUsed。 */
  originalQuery?: string;
  queryUsed: string;
  hits: SearchHit[];
  candidateK: number;
  topK: number;
  rrfK: number;
  rrfWeightBm25: number;
  rrfWeightDense: number;
  llmModel: string | null;
  embeddingModel: string | null;
  mockMode: boolean;
  degraded: boolean;
  degradationReason?: string;
  citationChunkIds?: string[];
  rerankStatus?: string;
}

export interface RetrievalTrace {
  id: string;
  requestId: string;
  mode: string;
  queryHash: string;
  queryUsedHash: string;
  sourceRanks: unknown;
  rrfParams: Record<string, unknown>;
  modelInfo: Record<string, unknown>;
  degraded: boolean;
  degradationReason: string | null;
  citationChunkIds: string[];
  rerankStatus: string;
  createdAt: string;
}

function buildSourceRanks(hits: SearchHit[]): Record<string, unknown> {
  const bySource: Record<string, Array<Record<string, unknown>>> = {
    bm25: [],
    dense: [],
    hyde_dense: [],
  };
  for (const hit of hits) {
    if (hit.sourceRanks) {
      for (const [source, rank] of Object.entries(hit.sourceRanks)) {
        if (rank === undefined) continue;
        bySource[source] ??= [];
        bySource[source].push({
          chunkId: hit.chunk.id,
          rank,
          sourceScore: hit.sourceScores?.[source as keyof typeof hit.sourceScores],
        });
      }
    }
  }
  return {
    sources: bySource,
    fusion: hits.map((hit) => ({
      chunkId: hit.chunk.id,
      rank: hit.rank,
      score: hit.score,
      source: hit.source,
      sourceRanks: hit.sourceRanks ?? null,
      sourceScores: hit.sourceScores ?? null,
    })),
  };
}

/** 记录检索追踪；trace 关闭时返回 null（不影响检索）。 */
export function recordRetrievalTrace(input: RetrievalTraceInput): string | null {
  let enabled = true;
  try {
    enabled = getConfig().logging.tracesEnabled;
  } catch {
    enabled = false;
  }
  if (!enabled) return null;
  const id = newId("tr");
  try {
    const embeddingModel = input.embeddingModel;
    run(
      `INSERT INTO retrieval_traces
        (id, request_id, mode, query_hash, query_used_hash, source_ranks_json,
         rrf_params_json, model_info_json, degraded, degradation_reason,
         citation_chunk_ids_json, rerank_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.requestId,
      input.mode,
      queryHash(input.originalQuery ?? input.queryUsed),
      queryHash(input.queryUsed),
      JSON.stringify(buildSourceRanks(input.hits)),
      JSON.stringify({
        candidateK: input.candidateK,
        topK: input.topK,
        rrfK: input.rrfK,
        weightBm25: input.rrfWeightBm25,
        weightDense: input.rrfWeightDense,
      }),
      JSON.stringify({
        llmModel: input.llmModel,
        embeddingModel,
        mockMode: input.mockMode,
      }),
      input.degraded ? 1 : 0,
      input.degradationReason ?? null,
      JSON.stringify(input.citationChunkIds ?? []),
      input.rerankStatus ?? "none",
      nowIso(),
    );
    return id;
  } catch {
    // 追踪失败不能影响主流程。
    return null;
  }
}

export function getRetrievalTrace(id: string): RetrievalTrace | undefined {
  const raw = row(`SELECT * FROM retrieval_traces WHERE id = ?`, id);
  if (!raw) return undefined;
  return {
    id: asString(raw.id),
    requestId: asString(raw.request_id),
    mode: asString(raw.mode),
    queryHash: asString(raw.query_hash),
    queryUsedHash: asString(raw.query_used_hash),
    sourceRanks: parseJsonColumn(raw.source_ranks_json, {}),
    rrfParams: parseJsonColumn(raw.rrf_params_json, {}),
    modelInfo: parseJsonColumn(raw.model_info_json, {}),
    degraded: Number(raw.degraded) === 1,
    degradationReason: (raw.degradation_reason as string | null) ?? null,
    citationChunkIds: parseJsonColumn(raw.citation_chunk_ids_json, []),
    rerankStatus: asString(raw.rerank_status),
    createdAt: asString(raw.created_at),
  };
}
