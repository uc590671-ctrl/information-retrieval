import type {
  Citation,
  CitationValidationResult,
  EvidenceItem,
} from "@/lib/domain/types";
import { getActiveChunksWithFilenamesByIds } from "@/lib/storage/chunkRepo";
import { SEARCH_LIMITS } from "@/lib/config/limits";

const CITATION_MARKER_RE = /\[((?:C\d+)(?:\s*[,，]\s*C\d+)*)\]/g;

function normalizeId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 引用校验：
 * - 只接受本次 evidence 中存在的 chunkId 或 citationId；
 * - 同时扫描回答正文中的 [C1] 标记，未知标记记为无效；
 * - 返回的 citedChunkIds 按 evidence 顺序排列（仅有效项）；
 * - 任何未知引用都会令 citationValidationFailed=true（调用方决定是否修复一次）。
 */
export function validateCitations(
  answer: string,
  citedChunkIds: string[],
  evidence: EvidenceItem[],
): CitationValidationResult {
  const byChunkId = new Map(evidence.map((item) => [item.chunkId, item]));
  const byCitationId = new Map(evidence.map((item) => [item.citationId, item]));
  const validChunkIds = new Set<string>();
  const invalid: string[] = [];

  for (const raw of citedChunkIds ?? []) {
    const id = normalizeId(raw);
    if (!id) continue;
    if (byChunkId.has(id)) {
      validChunkIds.add(id);
    } else if (byCitationId.has(id)) {
      validChunkIds.add(byCitationId.get(id)!.chunkId);
    } else {
      invalid.push(id);
    }
  }

  const answerText = typeof answer === "string" ? answer : "";
  for (const match of answerText.matchAll(CITATION_MARKER_RE)) {
    const ids = match[1].split(/[,，]/).map((s) => s.trim());
    for (const citationId of ids) {
      if (byCitationId.has(citationId)) {
        validChunkIds.add(byCitationId.get(citationId)!.chunkId);
      } else {
        invalid.push(citationId);
      }
    }
  }

  const uniqueInvalid = [...new Set(invalid)];
  const orderedValid = evidence
    .filter((item) => validChunkIds.has(item.chunkId))
    .map((item) => item.chunkId);

  return {
    answer: answerText,
    citedChunkIds: orderedValid,
    invalidCitationIds: uniqueInvalid,
    citationValidationFailed: uniqueInvalid.length > 0,
  };
}

/**
 * 移除回答中不在 evidence 中的 [Cx] 引用标记（修复重试仍失败后使用）。
 * 合法标记保持不变；无效标记直接删除，不改变正文其他内容。
 */
export function removeInvalidCitationMarkers(
  answer: string,
  evidence: EvidenceItem[],
): string {
  const validCitationIds = new Set(evidence.map((item) => item.citationId));
  return answer.replace(CITATION_MARKER_RE, (whole, group: string) => {
    const ids = group.split(/[,，]/).map((s) => s.trim());
    const kept = ids.filter((id) => validCitationIds.has(id));
    return kept.length > 0 ? `[${kept.join(", ")}]` : "";
  });
}

function codepointLength(text: string): number {
  return Array.from(text).length;
}

function codepointSlice(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.slice(0, maxChars).join("");
}

/**
 * 生成引用摘录：必须确实出自该 chunk；超长时在句边界/空白处截断并加省略号。
 */
export function makeQuote(text: string, maxChars: number = SEARCH_LIMITS.quoteMaxChars): string {
  const trimmed = text.trim();
  if (codepointLength(trimmed) <= maxChars) return trimmed;
  const chars = Array.from(trimmed);
  const head = chars.slice(0, maxChars - 1).join("");
  // 尽量在句末/换行处截断，保持摘录是原文前缀。
  let cut = -1;
  for (let i = head.length - 1; i >= Math.floor(head.length * 0.55); i -= 1) {
    if ("。！？!?；;\n".includes(head[i])) {
      cut = i + 1;
      break;
    }
  }
  if (cut <= 0) {
    const lastSpace = head.lastIndexOf(" ");
    cut = lastSpace > Math.floor(head.length * 0.55) ? lastSpace : head.length;
  }
  const excerpt = head.slice(0, cut).trimEnd();
  return `${excerpt}…`;
}

export interface BuildCitationOptions {
  knowledgeBaseId?: string;
  /** 本次 evidence：用于保留 C1/C2 的 citationId 映射与顺序。 */
  evidence?: EvidenceItem[];
}

/**
 * 引用元数据只从服务端存储的 active chunk 与文档行生成：
 * 文件名、页码、quote 均不采信模型输出。
 */
export function buildCitationObjects(
  validatedChunkIds: string[],
  options: BuildCitationOptions = {},
): Citation[] {
  if (validatedChunkIds.length === 0) return [];
  const rows = getActiveChunksWithFilenamesByIds(
    validatedChunkIds,
    options.knowledgeBaseId,
  );
  const rowMap = new Map(rows.map((r) => [r.chunk.id, r]));
  const evidenceMap = new Map((options.evidence ?? []).map((e) => [e.chunkId, e]));
  const citations: Citation[] = [];

  for (const chunkId of validatedChunkIds) {
    const row = rowMap.get(chunkId);
    if (!row) continue;
    const { chunk, filename } = row;
    const evidence = evidenceMap.get(chunkId);
    const citation: Citation = {
      citationId: evidence?.citationId ?? `C${citations.length + 1}`,
      chunkId: chunk.id,
      documentId: chunk.documentId,
      filename,
      // 只从活动原文取摘录。已消重的开头不应再次出现在引用卡片里。
      quote: makeQuote(evidence?.text && chunk.text.includes(evidence.text) ? evidence.text : chunk.text),
    };
    if (chunk.pageNumber !== undefined) citation.pageNumber = chunk.pageNumber;
    if (chunk.pageStart !== undefined) citation.pageStart = chunk.pageStart;
    if (chunk.pageEnd !== undefined) citation.pageEnd = chunk.pageEnd;
    citations.push(citation);
  }
  return citations;
}
