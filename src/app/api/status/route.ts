import type { NextRequest } from "next/server";
import { jsonResponse, runRoute } from "@/lib/api/http";
import { SEARCH_LIMITS, RETRIEVAL_MODES } from "@/lib/config/limits";
import { getRuntimeContext } from "@/lib/runtime";
import { ensureWorker } from "@/lib/jobs/worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return runRoute(request, async () => {
    try {
      ensureWorker();
    } catch {
      // 状态接口不应因 worker 启动失败而失败。
    }
    const { config, modelStatus } = getRuntimeContext();
    return jsonResponse({
      models: modelStatus,
      limits: {
        topK: { ...SEARCH_LIMITS.topK },
        modes: [...RETRIEVAL_MODES],
        chunk: {
          maxTokens: config.chunk.maxTokens,
          overlapTokens: config.chunk.overlapTokens,
        },
        tokenizer: config.chunk.tokenizerName,
        rrfK: config.retrieval.rrfK,
        bm25: { k1: config.retrieval.bm25K1, b: config.retrieval.bm25B },
        evidenceTokenBudget: config.rag.evidenceTokenBudget,
        rewriteHistoryMessages: config.rewrite.historyMessages,
      },
      retrievalDefaults: {
        mode: "hybrid" as const,
        topK: config.retrieval.defaultTopK,
        rewriteEnabled: false,
      },
    });
  });
}
