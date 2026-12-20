import { z } from "zod";
import { SEARCH_LIMITS, RETRIEVAL_MODES } from "@/lib/config/limits";
import type { ProviderKind } from "@/lib/config";
import type {
  Citation,
  DocumentSummary,
  KnowledgeBase,
  MessageRetrievalMeta,
  ModelStatus,
  RetrievalMode,
  SearchHitSource,
  SearchSource,
} from "@/lib/domain/types";

/** ---------------- 请求 schema（运行时校验 + 类型推导） ---------------- */

export const retrievalModeSchema = z.enum(RETRIEVAL_MODES);

export const createKnowledgeBaseSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "知识库名称不能为空")
      .max(SEARCH_LIMITS.kbNameMaxChars, `知识库名称最多 ${SEARCH_LIMITS.kbNameMaxChars} 个字符`),
  })
  .strict();

export const searchRequestSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1, "检索问题不能为空")
      .max(SEARCH_LIMITS.queryMaxChars, `检索问题最多 ${SEARCH_LIMITS.queryMaxChars} 个字符`),
    mode: retrievalModeSchema.default("hybrid"),
    topK: z
      .number()
      .int("topK 必须是整数")
      .min(SEARCH_LIMITS.topK.min, `topK 最小为 ${SEARCH_LIMITS.topK.min}`)
      .max(SEARCH_LIMITS.topK.max, `topK 最大为 ${SEARCH_LIMITS.topK.max}`)
      .optional(),
    rewriteEnabled: z.boolean().optional().default(false),
    conversationId: z.string().trim().min(1).max(120).optional(),
    allowBm25Fallback: z.boolean().optional().default(false),
  })
  .strict();

export const chatRequestSchema = z
  .object({
    question: z
      .string()
      .trim()
      .min(1, "问题不能为空")
      .max(SEARCH_LIMITS.questionMaxChars, `问题最多 ${SEARCH_LIMITS.questionMaxChars} 个字符`),
    conversationId: z.string().trim().min(1).max(120).optional(),
    mode: retrievalModeSchema.default("hybrid"),
    topK: z
      .number()
      .int("topK 必须是整数")
      .min(SEARCH_LIMITS.topK.min, `topK 最小为 ${SEARCH_LIMITS.topK.min}`)
      .max(SEARCH_LIMITS.topK.max, `topK 最大为 ${SEARCH_LIMITS.topK.max}`)
      .optional(),
    rewriteEnabled: z.boolean().optional().default(false),
    allowBm25Fallback: z.boolean().optional().default(false),
  })
  .strict();

export const createConversationSchema = z
  .object({
    title: z.string().trim().min(1).max(SEARCH_LIMITS.conversationTitleMaxChars).optional(),
  })
  .strict();

const modelProviderSettingsInputSchema = z
  .object({
    provider: z.enum(["openai-compatible", "mock", "none"]),
    baseUrl: z
      .string()
      .trim()
      .max(2048, "Base URL 过长")
      .refine((value) => !/[\r\n]/.test(value), "Base URL 不能包含换行"),
    model: z
      .string()
      .trim()
      .max(200, "模型名过长")
      .refine((value) => !/[\r\n]/.test(value), "模型名不能包含换行"),
    apiKey: z
      .string()
      .trim()
      .max(8192, "API Key 过长")
      .refine((value) => !/[\r\n]/.test(value), "API Key 不能包含换行")
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.provider !== "openai-compatible") return;
    if (!value.model) {
      ctx.addIssue({ code: "custom", path: ["model"], message: "请填写模型名" });
    }
    if (!value.baseUrl) {
      ctx.addIssue({ code: "custom", path: ["baseUrl"], message: "请填写 Base URL" });
      return;
    }
    try {
      const url = new URL(value.baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        ctx.addIssue({
          code: "custom",
          path: ["baseUrl"],
          message: "Base URL 必须是 http:// 或 https:// 地址",
        });
      }
    } catch {
      ctx.addIssue({
        code: "custom",
        path: ["baseUrl"],
        message: "Base URL 必须是合法的 http(s) 地址",
      });
    }
  });

const modeEvidenceTokenBudgetsInputSchema = z
  .object({
    bm25: z
      .number()
      .int()
      .min(SEARCH_LIMITS.evidenceTokenBudget.min)
      .max(SEARCH_LIMITS.evidenceTokenBudget.max),
    dense: z
      .number()
      .int()
      .min(SEARCH_LIMITS.evidenceTokenBudget.min)
      .max(SEARCH_LIMITS.evidenceTokenBudget.max),
    hybrid: z
      .number()
      .int()
      .min(SEARCH_LIMITS.evidenceTokenBudget.min)
      .max(SEARCH_LIMITS.evidenceTokenBudget.max),
    hyde: z
      .number()
      .int()
      .min(SEARCH_LIMITS.evidenceTokenBudget.min)
      .max(SEARCH_LIMITS.evidenceTokenBudget.max),
  })
  .strict();

const tokenBudgetSettingsInputSchema = z
  .object({
    llmMaxOutputTokens: z
      .number()
      .int()
      .min(SEARCH_LIMITS.llmMaxOutputTokens.min)
      .max(SEARCH_LIMITS.llmMaxOutputTokens.max),
    llmTemperature: z
      .number()
      .min(SEARCH_LIMITS.llmTemperature.min)
      .max(SEARCH_LIMITS.llmTemperature.max),
    evidenceTokenBudget: z
      .number()
      .int()
      .min(SEARCH_LIMITS.evidenceTokenBudget.min)
      .max(SEARCH_LIMITS.evidenceTokenBudget.max),
    modeEvidenceTokenBudgets: modeEvidenceTokenBudgetsInputSchema,
    hydeMaxOutputTokens: z
      .number()
      .int()
      .min(SEARCH_LIMITS.hydeMaxOutputTokens.min)
      .max(SEARCH_LIMITS.hydeMaxOutputTokens.max),
    rewriteHistoryMessages: z
      .number()
      .int()
      .min(SEARCH_LIMITS.rewriteHistoryMessages.min)
      .max(SEARCH_LIMITS.rewriteHistoryMessages.max),
    rewriteHistoryTokenBudget: z
      .number()
      .int()
      .min(SEARCH_LIMITS.rewriteHistoryTokenBudget.min)
      .max(SEARCH_LIMITS.rewriteHistoryTokenBudget.max),
    rewriteMaxOutputTokens: z
      .number()
      .int()
      .min(SEARCH_LIMITS.rewriteMaxOutputTokens.min)
      .max(SEARCH_LIMITS.rewriteMaxOutputTokens.max),
  })
  .strict();

const retrievalTuningSettingsInputSchema = z
  .object({
    defaultTopK: z
      .number()
      .int()
      .min(SEARCH_LIMITS.topK.min)
      .max(SEARCH_LIMITS.topK.max),
    candidateK: z
      .number()
      .int()
      .min(SEARCH_LIMITS.candidateK.min)
      .max(SEARCH_LIMITS.candidateK.max),
    rrfK: z
      .number()
      .int()
      .min(SEARCH_LIMITS.rrfK.min)
      .max(SEARCH_LIMITS.rrfK.max),
    rrfWeightBm25: z
      .number()
      .min(SEARCH_LIMITS.rrfWeight.min)
      .max(SEARCH_LIMITS.rrfWeight.max),
    rrfWeightDense: z
      .number()
      .min(SEARCH_LIMITS.rrfWeight.min)
      .max(SEARCH_LIMITS.rrfWeight.max),
    bm25K1: z
      .number()
      .min(SEARCH_LIMITS.bm25.k1Min)
      .max(SEARCH_LIMITS.bm25.k1Max),
    bm25B: z
      .number()
      .min(SEARCH_LIMITS.bm25.bMin)
      .max(SEARCH_LIMITS.bm25.bMax),
    bm25StopwordsEnabled: z.boolean(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.rrfWeightBm25 === 0 && value.rrfWeightDense === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["rrfWeightBm25"],
        message: "BM25 与 Dense 的 RRF 权重不能同时为 0",
      });
    }
  });

export const updateModelSettingsSchema = z
  .object({
    llm: modelProviderSettingsInputSchema,
    embedding: modelProviderSettingsInputSchema,
    tokenBudgets: tokenBudgetSettingsInputSchema.optional(),
    retrieval: retrievalTuningSettingsInputSchema.optional(),
  })
  .strict();

export const idParamSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9_-]+$/, "ID 参数格式非法");

export type CreateKnowledgeBaseInput = z.infer<typeof createKnowledgeBaseSchema>;
export type SearchRequest = z.infer<typeof searchRequestSchema>;
export type ChatRequest = z.infer<typeof chatRequestSchema>;
export type CreateConversationInput = z.infer<typeof createConversationSchema>;
export type ModelProviderSettingsInput = z.infer<typeof modelProviderSettingsInputSchema>;
export type TokenBudgetSettingsDTO = z.infer<typeof tokenBudgetSettingsInputSchema>;
export type RetrievalTuningSettingsDTO = z.infer<typeof retrievalTuningSettingsInputSchema>;
export type UpdateModelSettingsRequest = z.infer<typeof updateModelSettingsSchema>;

/** ---------------- 响应 DTO ---------------- */

export type { DocumentSummary, ModelStatus };

export interface KnowledgeBaseDTO extends KnowledgeBase {
  documentCount: number;
  completedDocumentCount: number;
  conversationCount: number;
}

export interface ListKnowledgeBasesResponse {
  knowledgeBases: KnowledgeBaseDTO[];
}

export interface ListDocumentsResponse {
  documents: DocumentSummary[];
}

export interface UploadDocumentResponse {
  documentId: string;
  /** 新上传为 queued；内容/幂等去重时返回既有文档的当前状态。 */
  status: "queued" | "processing" | "completed" | "failed" | "deleting";
  deduplicated: boolean;
}

export interface RetryDocumentResponse {
  documentId: string;
  status: "queued";
}

export interface ReindexDocumentResponse {
  documentId: string;
  jobId: string;
  queued: boolean;
  alreadyUpToDate: boolean;
}

export interface DeleteDocumentResponse {
  documentId: string;
  deleted: boolean;
}

export interface SearchHitDTO {
  chunkId: string;
  documentId: string;
  filename: string;
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  text: string;
  score: number;
  rank: number;
  source: SearchHitSource;
  sourceRanks?: Partial<Record<SearchSource, number>>;
  sourceScores?: Partial<Record<SearchSource, number>>;
}

export interface RewriteInfo {
  requested: boolean;
  applied: boolean;
  originalQuery: string;
  reason?: string;
}

export interface SearchResponse {
  mode: RetrievalMode;
  queryUsed: string;
  degraded: boolean;
  degradationReason?: string;
  hits: SearchHitDTO[];
  rewrite?: RewriteInfo;
  traceId?: string | null;
  mockMode?: boolean;
}

export interface ChatResponse {
  conversationId: string;
  answer: string;
  citations: Citation[];
  retrieval: {
    mode: RetrievalMode;
    queryUsed: string;
    degraded: boolean;
    degradationReason?: string;
    hitCount: number;
  };
  rewrite?: RewriteInfo;
  warnings?: string[];
  traceId?: string | null;
  mockMode?: boolean;
}

export interface ConversationSummaryDTO {
  id: string;
  knowledgeBaseId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface ListConversationsResponse {
  conversations: ConversationSummaryDTO[];
}

export interface ConversationMessageDTO {
  id: string;
  conversationId: string;
  seq: number;
  role: "user" | "assistant";
  content: string;
  status: "ok" | "failed";
  citations: Citation[];
  retrieval: MessageRetrievalMeta | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
}

export interface GetConversationResponse {
  conversation: ConversationSummaryDTO;
  messages: ConversationMessageDTO[];
}

export interface CreateConversationResponse {
  conversation: ConversationSummaryDTO;
}

export interface DeleteConversationResponse {
  conversationId: string;
  deleted: boolean;
}

export interface StatusResponse {
  models: ModelStatus;
  limits: {
    topK: { min: number; max: number; default: number };
    modes: readonly string[];
    chunk: { maxTokens: number; overlapTokens: number };
    tokenizer: string;
    rrfK: number;
    bm25: { k1: number; b: number };
    evidenceTokenBudget: number;
    rewriteHistoryMessages: number;
  };
  retrievalDefaults: {
    mode: RetrievalMode;
    topK: number;
    rewriteEnabled: boolean;
  };
}

export interface ModelProviderSettingsDTO {
  provider: ProviderKind;
  configured: boolean;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeySource: "provider" | "openai-fallback" | null;
}

export interface ModelSettingsResponse {
  llm: ModelProviderSettingsDTO;
  embedding: ModelProviderSettingsDTO;
  tokenBudgets: TokenBudgetSettingsDTO;
  retrieval: RetrievalTuningSettingsDTO;
  models: ModelStatus;
}

export interface ErrorResponse {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    requestId: string;
  };
}
