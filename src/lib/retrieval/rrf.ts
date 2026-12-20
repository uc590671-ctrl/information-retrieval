import { AppError } from "@/lib/domain/errors";
import type { SearchHit, SearchSource } from "@/lib/domain/types";

/**
 * Reciprocal Rank Fusion（§7、§23）。
 *
 *   rrfScore(d) = Σ_s weight_s / (rrfK + rank_s(d))
 *
 * - 每个来源列表先按 chunkId 去重，只保留最高排名（smallest rank）；
 *   输入 `hit.rank` 优先，缺失/非法时回退为数组顺序（1 起）；
 * - 只融合在输入列表中出现过的 chunk，不凭空加入；
 * - 输出每个 chunk 一条，`source = "hybrid"`，`sourceRanks` / `sourceScores`
 *   保留各路原始排名与原始分数；
 * - 按 rrfScore 降序，tie-break：documentId 升序 → chunkIndex 升序 → chunkId；
 * - `rrfK >= 1`，权重必须非负有限且不能全为 0。
 */

export interface RrfResultList {
  source: SearchSource;
  hits: SearchHit[];
}

export interface RrfOptions {
  rrfK: number;
  /** 未提供的来源默认权重为 1（"无权重时两来源权重相同"）。 */
  weights?: Partial<Record<SearchSource, number>>;
  /** 可选：融合后截断到 topK（重排 rank 从 1 开始）。 */
  topK?: number;
}

const KNOWN_SOURCES: readonly SearchSource[] = ["bm25", "dense", "hyde_dense"];

function invalid(message: string): AppError {
  return new AppError("INVALID_REQUEST", message);
}

function compareHits(a: SearchHit, b: SearchHit): number {
  if (b.score !== a.score) return b.score - a.score;
  const docA = a.chunk.documentId;
  const docB = b.chunk.documentId;
  if (docA !== docB) return docA < docB ? -1 : 1;
  if (a.chunk.chunkIndex !== b.chunk.chunkIndex) return a.chunk.chunkIndex - b.chunk.chunkIndex;
  if (a.chunk.id !== b.chunk.id) return a.chunk.id < b.chunk.id ? -1 : 1;
  return 0;
}

interface SourceContribution {
  rank: number;
  score: number;
}

interface FusedEntry {
  chunk: SearchHit["chunk"];
  filename: string;
  contributions: Partial<Record<SearchSource, SourceContribution>>;
}

export function reciprocalRankFusion(
  resultLists: Array<{ source: SearchSource; hits: SearchHit[] }>,
  options: RrfOptions,
): SearchHit[] {
  if (!Array.isArray(resultLists)) {
    throw invalid("RRF 的 resultLists 必须是数组。");
  }
  if (
    !options ||
    typeof options.rrfK !== "number" ||
    !Number.isFinite(options.rrfK) ||
    options.rrfK < 1
  ) {
    throw invalid("rrfK 必须是大于等于 1 的有限数字。");
  }
  const rrfK = options.rrfK;

  const providedWeights = options.weights ?? {};
  if (
    typeof providedWeights !== "object" ||
    providedWeights === null ||
    Array.isArray(providedWeights)
  ) {
    throw invalid("RRF weights 必须是以来源名为键的对象。");
  }
  const weights = new Map<SearchSource, number>();
  for (const source of KNOWN_SOURCES) weights.set(source, 1);
  for (const [key, value] of Object.entries(providedWeights)) {
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw invalid(`RRF 来源 ${key} 的权重必须是非负有限数字。`);
    }
    weights.set(key as SearchSource, value);
  }

  // 权重不能全 0：按实际参与融合的来源检查（若无列表则检查全部已知来源）。
  const participating = new Set<SearchSource>();
  for (const list of resultLists) {
    if (list && typeof list.source === "string") participating.add(list.source);
  }
  const sourcesToCheck =
    participating.size > 0 ? Array.from(participating) : [...KNOWN_SOURCES];
  if (sourcesToCheck.every((source) => (weights.get(source) ?? 1) === 0)) {
    throw invalid("RRF 各来源权重不能全部为 0。");
  }

  let limit: number | undefined;
  if (options.topK !== undefined) {
    if (
      typeof options.topK !== "number" ||
      !Number.isFinite(options.topK) ||
      options.topK < 0
    ) {
      throw invalid("RRF topK 必须是非负有限数字。");
    }
    limit = Math.floor(options.topK);
  }

  const entries = new Map<string, FusedEntry>();

  for (const list of resultLists) {
    if (!list || !Array.isArray(list.hits)) continue;
    const source = list.source;

    // 先对单路按 chunkId 去重：同一 chunk 只取最高排名（最小 rank）。
    const perSource = new Map<string, { rank: number; score: number; hit: SearchHit }>();
    list.hits.forEach((hit, index) => {
      if (!hit || !hit.chunk || typeof hit.chunk.id !== "string" || hit.chunk.id === "") return;
      const rank =
        typeof hit.rank === "number" && Number.isFinite(hit.rank) && hit.rank >= 1
          ? hit.rank
          : index + 1;
      const score =
        typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0;
      const previous = perSource.get(hit.chunk.id);
      if (!previous || rank < previous.rank) {
        perSource.set(hit.chunk.id, { rank, score, hit });
      }
    });

    for (const [chunkId, item] of perSource) {
      let entry = entries.get(chunkId);
      if (!entry) {
        entry = {
          chunk: item.hit.chunk,
          filename: item.hit.filename,
          contributions: {},
        };
        entries.set(chunkId, entry);
      }
      const existing = entry.contributions[source];
      // 同一来源出现在多个列表（或重复）时，只保留最高排名对应的贡献。
      if (!existing || item.rank < existing.rank) {
        entry.contributions[source] = { rank: item.rank, score: item.score };
      }
    }
  }

  const fusedHits: SearchHit[] = [];
  for (const [chunkId, entry] of entries) {
    let fusedScore = 0;
    const sourceRanks: Partial<Record<SearchSource, number>> = {};
    const sourceScores: Partial<Record<SearchSource, number>> = {};
    for (const source of Object.keys(entry.contributions) as SearchSource[]) {
      const contribution = entry.contributions[source];
      if (!contribution) continue;
      sourceRanks[source] = contribution.rank;
      sourceScores[source] = contribution.score;
      const weight = weights.get(source) ?? 1;
      fusedScore += weight / (rrfK + contribution.rank);
    }
    if (!Number.isFinite(fusedScore)) continue;
    fusedHits.push({
      chunk: entry.chunk,
      filename: entry.filename,
      score: fusedScore,
      rank: 0, // 排序后统一分配
      source: "hybrid",
      sourceRanks,
      sourceScores,
    });
  }

  fusedHits.sort(compareHits);
  const limited = limit === undefined ? fusedHits : fusedHits.slice(0, limit);
  for (let i = 0; i < limited.length; i += 1) limited[i].rank = i + 1;
  return limited;
}
