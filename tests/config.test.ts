import { describe, expect, it } from "vitest";
import path from "node:path";
import { getModelStatus, loadConfig } from "@/lib/config";
import { AppError, errorEnvelope, ERROR_HTTP_STATUS } from "@/lib/domain/errors";
import { validateSearchOptions } from "@/lib/retrieval/options";

describe("loadConfig：默认值、provider 解析与校验", () => {
  it("空环境使用文档约定的默认值", () => {
    const config = loadConfig({});
    expect(config.dataDir).toBe(path.resolve(process.cwd(), "data"));
    expect(config.chunk.maxTokens).toBe(800);
    expect(config.chunk.overlapTokens).toBe(100);
    expect(config.retrieval.defaultTopK).toBe(5);
    expect(config.retrieval.maxTopK).toBe(20);
    expect(config.retrieval.candidateK).toBe(20);
    expect(config.retrieval.bm25K1).toBe(1.2);
    expect(config.retrieval.bm25B).toBe(0.75);
    expect(config.retrieval.rrfK).toBe(60);
    expect(config.retrieval.rrfWeightBm25).toBe(1);
    expect(config.retrieval.rrfWeightDense).toBe(1);
    expect(config.rewrite.historyMessages).toBe(6);
    expect(config.rewrite.historyTokenBudget).toBe(1500);
    expect(config.rag.evidenceTokenBudget).toBe(6000);
    expect(config.embedding.batchSize).toBe(32);
    expect(config.embedding.provider).toBe("none");
    expect(config.llm.provider).toBe("none");
    expect(config.maxUploadBytes).toBe(20 * 1024 * 1024);
  });

  it("有 API key + model 时自动视为 openai-compatible；缺任一则未配置", () => {
    const auto = loadConfig({
      LLM_API_KEY: "sk-test",
      LLM_MODEL: "gpt-x",
      EMBEDDING_API_KEY: "sk-emb",
      EMBEDDING_MODEL: "emb-x",
    });
    expect(auto.llm.provider).toBe("openai-compatible");
    expect(auto.llm.configured).toBe(true);
    expect(auto.embedding.provider).toBe("openai-compatible");
    expect(auto.embedding.configured).toBe(true);

    const half = loadConfig({ LLM_API_KEY: "sk-test" });
    expect(half.llm.provider).toBe("none");
    expect(half.llm.configured).toBe(false);
    expect(getModelStatus(half).llm.configured).toBe(false);
    expect(getModelStatus(half).warnings.some((w) => w.includes("LLM"))).toBe(true);
  });

  it("显式 mock 时无需密钥，且 status 明确标记 mockMode", () => {
    const config = loadConfig({
      LLM_PROVIDER: "mock",
      EMBEDDING_PROVIDER: "mock",
    });
    expect(config.llm.provider).toBe("mock");
    expect(config.embedding.provider).toBe("mock");
    expect(config.embedding.model).toBe("mock-hash-embedding-v1");
    expect(config.llm.model).toBe("mock-demo-llm-v1");
    const status = getModelStatus(config);
    expect(status.mockMode).toBe(true);
    expect(status.llm.mock).toBe(true);
    expect(status.embedding.mock).toBe(true);
    expect(status.warnings.some((w) => w.includes("mock"))).toBe(true);
  });

  it("显式 none 即使有 key 也不启用", () => {
    const config = loadConfig({
      LLM_PROVIDER: "none",
      LLM_API_KEY: "sk-test",
      LLM_MODEL: "gpt-x",
    });
    expect(config.llm.provider).toBe("none");
    expect(config.llm.configured).toBe(false);
  });

  it("文本模式关闭时能配置 minDenseScore；默认 null", () => {
    expect(loadConfig({}).retrieval.minDenseScore).toBeNull();
    expect(loadConfig({ MIN_DENSE_SCORE: "0.25" }).retrieval.minDenseScore).toBe(0.25);
    expect(() => loadConfig({ MIN_DENSE_SCORE: "2" })).toThrowError(AppError);
  });

  it("非法参数抛 INVALID_CONFIG（overlap >= max、b 越界、权重全 0、未知 provider）", () => {
    expect(() => loadConfig({ CHUNK_MAX_TOKENS: "100", CHUNK_OVERLAP_TOKENS: "100" })).toThrowError(
      expect.objectContaining({ code: "INVALID_CONFIG" }),
    );
    expect(() => loadConfig({ BM25_B: "1.5" })).toThrowError(
      expect.objectContaining({ code: "INVALID_CONFIG" }),
    );
    expect(() =>
      loadConfig({ RRF_WEIGHT_BM25: "0", RRF_WEIGHT_DENSE: "0" }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
    expect(() => loadConfig({ LLM_PROVIDER: "unknown" })).toThrowError(
      expect.objectContaining({ code: "INVALID_CONFIG" }),
    );
    expect(() => loadConfig({ CHUNK_MAX_TOKENS: "abc" })).toThrowError(
      expect.objectContaining({ code: "INVALID_CONFIG" }),
    );
    expect(() => loadConfig({ CHUNK_MAX_TOKENS: "50" })).toThrowError(
      expect.objectContaining({ code: "INVALID_CONFIG" }),
    );
  });

  it("非法 provider baseUrl → INVALID_CONFIG（loadConfig 阶段即暴露）", () => {
    expect(() =>
      loadConfig({
        LLM_PROVIDER: "openai-compatible",
        LLM_API_KEY: "sk-test",
        LLM_MODEL: "gpt-x",
        LLM_BASE_URL: "not a url",
      }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
    expect(() =>
      loadConfig({ EMBEDDING_BASE_URL: "ftp://example.com/v1" }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
    expect(
      loadConfig({ LLM_BASE_URL: "https://example.com/v1/" }).llm.baseUrl,
    ).toBe("https://example.com/v1");
  });

  it("支持自定义 chunk / rrf / topK 参数", () => {
    const config = loadConfig({
      CHUNK_MAX_TOKENS: "500",
      CHUNK_OVERLAP_TOKENS: "50",
      RRF_K: "10",
      RRF_WEIGHT_BM25: "2",
      RRF_WEIGHT_DENSE: "0.5",
      RETRIEVAL_DEFAULT_TOP_K: "3",
      RETRIEVAL_MAX_TOP_K: "10",
      RETRIEVAL_CANDIDATE_K: "15",
    });
    expect(config.chunk.maxTokens).toBe(500);
    expect(config.chunk.overlapTokens).toBe(50);
    expect(config.retrieval.rrfK).toBe(10);
    expect(config.retrieval.rrfWeightBm25).toBe(2);
    expect(config.retrieval.rrfWeightDense).toBe(0.5);
    expect(config.retrieval.defaultTopK).toBe(3);
    expect(config.retrieval.maxTopK).toBe(10);
    expect(config.retrieval.candidateK).toBe(15);
  });
});

describe("validateSearchOptions（§12 / §23）", () => {
  const config = loadConfig({});

  it("默认 mode=hybrid、topK=5、candidateK>=topK", () => {
    const opts = validateSearchOptions({}, config);
    expect(opts.mode).toBe("hybrid");
    expect(opts.topK).toBe(5);
    expect(opts.candidateK).toBe(20);
    expect(opts.rewriteEnabled).toBe(false);
    expect(opts.allowBm25Fallback).toBe(false);
  });

  it("topK 大于 candidateK 时候选数被抬升到 topK", () => {
    const opts = validateSearchOptions({ topK: 18 }, config);
    expect(opts.topK).toBe(18);
    expect(opts.candidateK).toBe(20);
    const opts2 = validateSearchOptions({ topK: 20, candidateK: 5 }, config);
    expect(opts2.candidateK).toBe(20);
  });

  it("未知 mode / 越界 topK / NaN / 非整数 抛 INVALID_REQUEST", () => {
    expect(() => validateSearchOptions({ mode: "foo" }, config)).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(() => validateSearchOptions({ topK: 0 }, config)).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(() => validateSearchOptions({ topK: 999 }, config)).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(() => validateSearchOptions({ topK: Number.NaN }, config)).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(() => validateSearchOptions({ topK: 2.5 }, config)).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });
});

describe("错误 envelope", () => {
  it("包含 code/message/retryable/requestId，不泄露内部信息", () => {
    const envelope = errorEnvelope(
      new AppError("INDEX_MODEL_MISMATCH", "请重建索引", { retryable: false }),
      "req_123",
    );
    expect(envelope).toEqual({
      error: {
        code: "INDEX_MODEL_MISMATCH",
        message: "请重建索引",
        retryable: false,
        requestId: "req_123",
      },
    });
    expect(ERROR_HTTP_STATUS.INDEX_MODEL_MISMATCH).toBe(409);
    expect(ERROR_HTTP_STATUS.MODEL_NOT_CONFIGURED).toBe(503);
    expect(ERROR_HTTP_STATUS.FILE_TOO_LARGE).toBe(413);
  });

  it("未知异常映射为 INTERNAL_ERROR，且不暴露原始 message", () => {
    const envelope = errorEnvelope(new Error("secret stack /Users/x"), "req_x");
    expect(envelope.error.code).toBe("INTERNAL_ERROR");
    expect(envelope.error.message).not.toContain("secret");
    expect(envelope.error.message).not.toContain("/Users/");
    expect(envelope.error.requestId).toBe("req_x");
  });

  it("相关必需错误码都有 HTTP 状态映射", () => {
    const required = [
      "INVALID_REQUEST",
      "FILE_TOO_LARGE",
      "UNSUPPORTED_FILE_TYPE",
      "DOCUMENT_PARSE_FAILED",
      "NO_EXTRACTABLE_TEXT",
      "DOCUMENT_NOT_FOUND",
      "KNOWLEDGE_BASE_NOT_FOUND",
      "CONVERSATION_NOT_FOUND",
      "MODEL_NOT_CONFIGURED",
      "MODEL_TIMEOUT",
      "MODEL_RATE_LIMITED",
      "EMBEDDING_FAILED",
      "INDEX_MODEL_MISMATCH",
      "SEARCH_FAILED",
      "INDEX_FAILED",
      "CITATION_VALIDATION_FAILED",
      "INTERNAL_ERROR",
    ] as const;
    for (const code of required) {
      expect(ERROR_HTTP_STATUS[code], code).toBeGreaterThan(0);
    }
  });
});
