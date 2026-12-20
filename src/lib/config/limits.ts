/**
 * 全部 UI 输入范围、API schema 与服务端参数校验共用同一组约束。
 * 修改这里即可同时约束前端控件、Zod schema 与环境变量加载。
 */

export const SEARCH_LIMITS = {
  topK: { min: 1, max: 20, default: 5 },
  candidateK: { min: 1, max: 100, default: 20 },
  queryMaxChars: 1000,
  questionMaxChars: 2000,
  kbNameMaxChars: 80,
  conversationTitleMaxChars: 80,
  rewriteHistoryMessages: { min: 0, max: 20, default: 6 },
  rewriteHistoryTokenBudget: { min: 100, max: 8000, default: 1500 },
  rewriteMaxOutputTokens: { min: 64, max: 2000, default: 300 },
  hydeMaxOutputTokens: { min: 64, max: 2000, default: 400 },
  evidenceTokenBudget: { min: 200, max: 32000, default: 6000 },
  llmMaxOutputTokens: { min: 128, max: 8000, default: 1200 },
  llmTemperature: { min: 0, max: 2, default: 0.1 },
  rrfK: { min: 1, max: 1000, default: 60 },
  rrfWeight: { min: 0, max: 10, default: 1 },
  bm25: {
    k1Min: 0,
    k1Max: 5,
    k1Default: 1.2,
    bMin: 0,
    bMax: 1,
    bDefault: 0.75,
  },
  chunk: {
    maxTokensMin: 100,
    maxTokensMax: 4000,
    maxTokensDefault: 800,
    overlapTokensDefault: 100,
    /** overlap 必须严格小于 maxTokens；这里额外要求不超过上限的一半。 */
    overlapMaxRatio: 0.5,
  },
  embedding: {
    batchSizeMin: 1,
    batchSizeMax: 128,
    batchSizeDefault: 32,
    concurrencyMax: 8,
    concurrencyDefault: 2,
  },
  upload: {
    maxBytesDefault: 20 * 1024 * 1024,
    maxBytesLimit: 200 * 1024 * 1024,
    allowedExtensions: [".pdf", ".docx", ".txt", ".md", ".markdown"] as readonly string[],
  },
  jsonBodyMaxBytes: 256 * 1024,
  multipartOverheadBytes: 256 * 1024,
  maxConversationMessages: 500,
  maxAnswerChars: 12000,
  maxRewriteChars: 600,
  maxHydeChars: 2000,
  quoteMaxChars: 320,
  maxMessageSeq: 100000,
} as const;

export const RETRIEVAL_MODES = ["bm25", "dense", "hybrid", "hyde"] as const;

export type RetrievalModeLiteral = (typeof RETRIEVAL_MODES)[number];

/** 索引任务阶段，供 UI 展示进度。 */
export const PROGRESS_STAGES = [
  "queued",
  "parsing",
  "chunking",
  "embedding",
  "indexing",
  "activating",
  "completed",
] as const;

export type ProgressStage = (typeof PROGRESS_STAGES)[number];
