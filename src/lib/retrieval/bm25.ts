import { AppError, isAppError } from "@/lib/domain/errors";
import type { SearchHit } from "@/lib/domain/types";
import {
  findBm25CandidateChunkIds,
  getBm25CorpusStats,
  getBm25Postings,
} from "@/lib/storage/bm25Store";
import { getActiveChunksWithFilenamesByIds } from "@/lib/storage/chunkRepo";
import type { SearchExecOptions } from "./options";
import { normalizeCandidateK, normalizeTopK } from "./options";
import { tokenizeForBm25, uniqueQueryTerms } from "./tokenize";

/**
 * BM25 关键词检索（§5、§22、§23）。
 *
 * 固定流程：
 *   1. 与索引同一 tokenizer 配置（`tokenizeForBm25` + 可配置停用词）切分 query，
 *      并对查询词项保序去重（不乘 qtf）；
 *   2. FTS5 只用于得到"命中任一 query 词项"的候选 chunk；**不使用** FTS5 的
 *      `bm25()` 分值（其方向/语义与"越大越相关"不一致）；
 *   3. 从 `bm25_postings` / `bm25_docs` / 知识库 corpus stats 计算 Okapi BM25：
 *        IDF(q) = ln(1 + (N - df(q) + 0.5) / (df(q) + 0.5))
 *        score(q, D) = IDF(q) * tf(q,D)*(k1+1) / [tf(q,D) + k1*(1 - b + b*|D|/avgdl)]
 *      N、avgdl 来自 active 版本且 completed 文档的 `bm25_docs`（由存储层过滤）；
 *   4. score > 0；按 score 降序，tie-break：documentId 升序 → chunkIndex 升序；
 *   5. 先按 candidateK 截断候选池，取 chunk+filename 时跳过缺失（已删除/非 active），
 *      最终最多返回 topK 条，rank 从 1 连续编号。
 *
 * 空 query / 纯空白 / 全部被停用词过滤 → 返回 []（不抛错；query 合法性由上层校验）。
 * 存储/分词异常：AppError 原样抛出，其余包装为 `SEARCH_FAILED`。
 */

interface ScoredCandidate {
  chunkId: string;
  documentId: string;
  chunkIndex: number;
  score: number;
}

function computeBm25Scores(
  query: string,
  knowledgeBaseId: string,
  options: SearchExecOptions,
): ScoredCandidate[] {
  const config = options.deps.config;
  const stopwords = config.retrieval.bm25StopwordsEnabled;

  const tokens = tokenizeForBm25(query, undefined, { stopwords });
  const terms = uniqueQueryTerms(tokens);
  if (terms.length === 0) return [];

  const candidateIds = findBm25CandidateChunkIds(knowledgeBaseId, terms);
  if (candidateIds.length === 0) return [];

  const postings = getBm25Postings(knowledgeBaseId, terms, candidateIds);
  if (postings.length === 0) return [];

  const stats = getBm25CorpusStats(knowledgeBaseId);
  const documentCount = stats.documentCount;
  const avgDocLength = stats.avgDocLength;
  if (!(documentCount > 0) || !(avgDocLength > 0) || !Number.isFinite(avgDocLength)) {
    return [];
  }

  const k1 = config.retrieval.bm25K1;
  const b = config.retrieval.bm25B;

  // df(q)：包含词项 q 的候选 chunk 数。FTS5 候选集是所有 query 词项命中的并集，
  // 因此这里的 df 与知识库语料内的真实 df 一致（且已排除非 active/未完成文档）。
  const termSet = new Set(terms);
  const dfByTerm = new Map<string, Set<string>>();
  for (const posting of postings) {
    if (!termSet.has(posting.term)) continue;
    let seen = dfByTerm.get(posting.term);
    if (!seen) {
      seen = new Set<string>();
      dfByTerm.set(posting.term, seen);
    }
    seen.add(posting.chunkId);
  }

  const idfByTerm = new Map<string, number>();
  for (const term of terms) {
    const df = dfByTerm.get(term)?.size ?? 0;
    if (df <= 0) continue;
    idfByTerm.set(term, Math.log(1 + (documentCount - df + 0.5) / (df + 0.5)));
  }

  interface Accumulator {
    documentId: string;
    chunkIndex: number;
    docLen: number;
    score: number;
  }
  const accumulators = new Map<string, Accumulator>();
  for (const posting of postings) {
    const idf = idfByTerm.get(posting.term);
    if (idf === undefined) continue;
    if (!(posting.tf > 0)) continue;
    if (!Number.isFinite(posting.docLen) || posting.docLen <= 0) continue;
    let acc = accumulators.get(posting.chunkId);
    if (!acc) {
      acc = {
        documentId: posting.documentId,
        chunkIndex: posting.chunkIndex,
        docLen: posting.docLen,
        score: 0,
      };
      accumulators.set(posting.chunkId, acc);
    }
    const lengthNorm = 1 - b + b * (posting.docLen / avgDocLength);
    const denominator = posting.tf + k1 * lengthNorm;
    if (!(denominator > 0)) continue;
    acc.score += idf * ((posting.tf * (k1 + 1)) / denominator);
  }

  const scored: ScoredCandidate[] = [];
  for (const [chunkId, acc] of accumulators) {
    if (!Number.isFinite(acc.score) || !(acc.score > 0)) continue;
    scored.push({
      chunkId,
      documentId: acc.documentId,
      chunkIndex: acc.chunkIndex,
      score: acc.score,
    });
  }

  scored.sort((x, y) => {
    if (y.score !== x.score) return y.score - x.score;
    if (x.documentId !== y.documentId) return x.documentId < y.documentId ? -1 : 1;
    if (x.chunkIndex !== y.chunkIndex) return x.chunkIndex - y.chunkIndex;
    return x.chunkId < y.chunkId ? -1 : x.chunkId > y.chunkId ? 1 : 0;
  });
  return scored;
}

async function runBm25Search(
  query: string,
  knowledgeBaseId: string,
  options: SearchExecOptions,
): Promise<SearchHit[]> {
  const topK = normalizeTopK(options.topK);
  if (topK <= 0) return [];
  const candidateK = normalizeCandidateK(options.candidateK, topK);
  if (candidateK <= 0) return [];

  const scored = computeBm25Scores(query, knowledgeBaseId, options);
  if (scored.length === 0) return [];

  // 先按 candidateK 截断候选池；取 chunk 时若发现已失效/缺失则跳过，
  // 由池中后续候选补位，最终最多 topK 条。
  const pool = scored.slice(0, candidateK);
  const chunkPairs = getActiveChunksWithFilenamesByIds(
    pool.map((candidate) => candidate.chunkId),
    knowledgeBaseId,
  );
  const byChunkId = new Map(chunkPairs.map((pair) => [pair.chunk.id, pair]));

  const hits: SearchHit[] = [];
  for (const candidate of pool) {
    const pair = byChunkId.get(candidate.chunkId);
    if (!pair) continue;
    hits.push({
      chunk: pair.chunk,
      filename: pair.filename,
      score: candidate.score,
      rank: hits.length + 1,
      source: "bm25",
    });
    if (hits.length >= topK) break;
  }
  return hits;
}

export async function bm25Search(
  query: string,
  knowledgeBaseId: string,
  options: SearchExecOptions,
): Promise<SearchHit[]> {
  const text = typeof query === "string" ? query : "";
  if (text.trim() === "") return [];
  try {
    return await runBm25Search(text, knowledgeBaseId, options);
  } catch (error) {
    if (isAppError(error)) throw error;
    throw new AppError("SEARCH_FAILED", "BM25 关键词检索失败，请稍后重试。", {
      cause: error,
      retryable: false,
      details: { operation: "bm25Search" },
    });
  }
}

