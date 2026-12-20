import { z } from "zod";
import type {
  ChatMessage,
  EvidenceItem,
  GeneratedAnswer,
} from "@/lib/domain/types";
import type { RetrievalDeps } from "@/lib/runtime";
import { AppError } from "@/lib/domain/errors";
import { logEvent } from "@/lib/observability/logger";
import { buildAnswerPrompt, buildRepairPrompt } from "./prompt";
import {
  removeInvalidCitationMarkers,
  validateCitations,
} from "./citations";
import type { LlmEvidenceContext } from "@/lib/providers/types";

export const NO_EVIDENCE_ANSWER = "当前资料中未找到相关内容。";

const answerPayloadSchema = z.object({
  answer: z.string().trim().min(1, "answer 不能为空"),
  citedChunkIds: z.array(z.string()).default([]),
});

type ParsedAnswer = z.infer<typeof answerPayloadSchema>;

/** 容错解析模型输出的 JSON：支持 ```json 围栏与前后解释文字。 */
export function parseJsonLoose(raw: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, error: "empty_output" };
  }
  let text = raw.trim().replace(/^\uFEFF/, "");
  const fence = text.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  if (fence) text = fence[1].trim();

  const tryParse = (candidate: string): { ok: true; value: unknown } | null => {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return { ok: true, value };
      }
      return null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(text);
  if (direct) return direct;

  // 从第一个 { 到最后一个 } 尝试；再尝试逐个平衡括号片段。
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) {
    const slice = tryParse(text.slice(first, last + 1));
    if (slice) return slice;
  }
  for (let start = first; start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = tryParse(text.slice(start, i + 1));
          if (candidate) return candidate;
          break;
        }
      }
    }
    if (first < 0) break;
  }
  return { ok: false, error: "not_json_object" };
}

function parseAnswerPayload(raw: string): { ok: true; value: ParsedAnswer } | { ok: false; error: string } {
  const parsed = parseJsonLoose(raw);
  if (!parsed.ok) return parsed;
  const checked = answerPayloadSchema.safeParse(parsed.value);
  if (!checked.success) return { ok: false, error: "answer_schema_invalid" };
  return { ok: true, value: checked.data };
}

function toLlmEvidence(evidence: EvidenceItem[]): LlmEvidenceContext[] {
  return evidence.map((item) => ({
    citationId: item.citationId,
    chunkId: item.chunkId,
    filename: item.filename,
    ...(item.pageNumber !== undefined ? { pageNumber: item.pageNumber } : {}),
    ...(item.pageStart !== undefined ? { pageStart: item.pageStart } : {}),
    ...(item.pageEnd !== undefined ? { pageEnd: item.pageEnd } : {}),
    text: item.text,
  }));
}

/**
 * 基于证据生成答案（结构化输出）：
 * 1) 无 evidence：直接返回固定文案，不调用 LLM（不编造）。
 * 2) 首次解析失败 -> 最多一次格式修复；仍失败则 AppError("ANSWER_GENERATION_FAILED")。
 * 3) 引用校验失败 -> 最多一次引用修复；仍失败则移除未授权标记并标注 citationValidationFailed=true。
 * 4) 模型失败/超时会向上抛 AppError，不返回未校验内容。
 */
export async function generateGroundedAnswer(
  question: string,
  evidence: EvidenceItem[],
  history: ChatMessage[],
  deps: RetrievalDeps,
): Promise<GeneratedAnswer> {
  if (evidence.length === 0) {
    return { answer: NO_EVIDENCE_ANSWER, citedChunkIds: [] };
  }
  const llm = deps.llm;
  if (!llm) {
    throw new AppError(
      "MODEL_NOT_CONFIGURED",
      "尚未配置 LLM 服务，无法生成回答。请在页面右上角「API 设置」中配置 LLM 后重试。",
      { retryable: false },
    );
  }

  const llmEvidence = toLlmEvidence(evidence);
  const assertAnswerLength = (text: string): void => {
    if (text.length > deps.config.rag.maxAnswerChars) {
      throw new AppError(
        "ANSWER_GENERATION_FAILED",
        "模型输出超过允许的回答长度上限，已拒绝保存。",
        { retryable: false },
      );
    }
  };
  const commonOptions = {
    temperature: deps.config.rag.temperature,
    maxTokens: deps.config.rag.maxCompletionTokens,
    json: true,
  } as const;

  let repaired = false;
  let raw: string;
  try {
    raw = await llm.complete(buildAnswerPrompt(question, evidence, history), {
      ...commonOptions,
      task: "answer",
      context: {
        task: "answer",
        question,
        history,
        evidence: llmEvidence,
        originalQuestion: question,
      },
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("ANSWER_GENERATION_FAILED", "模型调用失败，未能生成回答。", {
      retryable: true,
      cause: error,
    });
  }

  let parsed = parseAnswerPayload(raw);

  // 格式修复（最多一次）。
  if (!parsed.ok) {
    repaired = true;
    try {
      raw = await llm.complete(
        buildRepairPrompt({
          question,
          evidence,
          history,
          previousOutput: raw,
          problem: "invalid_json",
        }),
        {
          ...commonOptions,
          task: "repair",
          context: {
            task: "repair",
            question,
            history,
            evidence: llmEvidence,
            originalQuestion: question,
          },
        },
      );
      parsed = parseAnswerPayload(raw);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("ANSWER_GENERATION_FAILED", "模型调用失败，未能生成回答。", {
        retryable: true,
        cause: error,
      });
    }
  }
  if (!parsed.ok) {
    throw new AppError(
      "ANSWER_GENERATION_FAILED",
      "模型输出无法解析为有效的结构化答案，格式修复后仍失败。",
      { retryable: true },
    );
  }
  assertAnswerLength(parsed.value.answer);

  let validation = validateCitations(
    parsed.value.answer,
    parsed.value.citedChunkIds,
    evidence,
  );

  // 引用修复（最多一次）。
  if (validation.citationValidationFailed) {
    repaired = true;
    try {
      raw = await llm.complete(
        buildRepairPrompt({
          question,
          evidence,
          history,
          previousOutput: raw,
          problem: "invalid_citations",
          invalidCitationIds: validation.invalidCitationIds,
        }),
        {
          ...commonOptions,
          task: "repair",
          context: {
            task: "repair",
            question,
            history,
            evidence: llmEvidence,
            originalQuestion: question,
            invalidCitationIds: validation.invalidCitationIds,
          },
        },
      );
      const reparsed = parseAnswerPayload(raw);
      if (reparsed.ok) {
        const secondValidation = validateCitations(
          reparsed.value.answer,
          reparsed.value.citedChunkIds,
          evidence,
        );
        parsed = reparsed;
        validation = secondValidation;
      }
    } catch (error) {
      logEvent(
        "citation_repair_failed_fallback_strip",
        { error: error instanceof Error ? error.message : String(error) },
        "warn",
      );
    }
  }

  // 引用修复可能返回更长的答案：对修复后的最终文本再执行一次长度上限校验。
  assertAnswerLength(validation.answer);

  if (validation.citationValidationFailed) {
    // 修复后仍有未授权引用：移除非法标记，保留合法引用，并在响应中标注校验失败。
    const cleanedAnswer = removeInvalidCitationMarkers(validation.answer, evidence);
    assertAnswerLength(cleanedAnswer);
    const revalidated = validateCitations(
      cleanedAnswer,
      validation.citedChunkIds,
      evidence,
    );
    logEvent(
      "citation_validation_failed_after_repair",
      {
        invalidCount: validation.invalidCitationIds.length,
        validCount: revalidated.citedChunkIds.length,
      },
      "warn",
    );
    return {
      answer: cleanedAnswer,
      citedChunkIds: revalidated.citedChunkIds,
      invalidCitationIds: validation.invalidCitationIds,
      citationValidationFailed: true,
      repaired,
    };
  }

  return {
    answer: validation.answer.trim(),
    citedChunkIds: validation.citedChunkIds,
    ...(repaired ? { repaired: true } : {}),
  };
}
