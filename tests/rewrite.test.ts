import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEGRADATION_REASONS } from "@/lib/domain/degradation";
import { AppError } from "@/lib/domain/errors";
import type { ChatMessage, RewriteResult } from "@/lib/domain/types";
import {
  extractFirstJsonObject,
  prepareRetrievalQuery,
  rewriteQuery,
  selectRecentHistory,
  validateRewrite,
} from "@/lib/retrieval/rewrite";
import type { HistoryMessage } from "@/lib/retrieval";
import {
  makeDeps,
  makeLlmStub,
  setupRetrievalTestEnv,
  type LlmStub,
  type RetrievalTestEnv,
} from "./retrievalFixtures";

let env: RetrievalTestEnv;

beforeAll(() => {
  env = setupRetrievalTestEnv();
});

afterAll(() => {
  env.cleanup();
});

const u = (content: string, status?: string): HistoryMessage => ({
  role: "user",
  content,
  ...(status !== undefined ? { status } : {}),
});
const a = (content: string, status?: string): HistoryMessage => ({
  role: "assistant",
  content,
  ...(status !== undefined ? { status } : {}),
});

function rewritePayload(value: unknown): string {
  return JSON.stringify(value);
}

function checkRewrite(
  candidate: string,
  original: string,
  opts?: { maxChars?: number },
): RewriteResult {
  return validateRewrite(
    { rewrittenQuery: candidate, shouldUseHistory: false },
    original,
    opts,
  );
}

function expectFallback(
  result: RewriteResult,
  original: string,
  issuePrefix: string,
): void {
  expect(result.validationFailed).toBe(true);
  expect(result.validationIssue).toBeTruthy();
  expect(result.validationIssue?.startsWith(issuePrefix)).toBe(true);
  expect(result.rewrittenQuery).toBe(original);
}

function promptOf(llm: LlmStub): string {
  return llm.calls[0].messages.map((message) => message.content).join("\n");
}

// ===========================================================================
// selectRecentHistory
// ===========================================================================

describe("selectRecentHistory", () => {
  const sixMessages: ChatMessage[] = [
    u("u1"),
    a("a1"),
    u("u2"),
    a("a2"),
    u("u3"),
    a("a3"),
  ];

  it("按时间保留最近 maxMessages 条（顺序保持升序，以 user 开头、assistant 结尾）", () => {
    expect(selectRecentHistory(sixMessages, { maxMessages: 2, tokenBudget: 1000 })).toEqual([
      { role: "user", content: "u3" },
      { role: "assistant", content: "a3" },
    ]);
    expect(selectRecentHistory(sixMessages, { maxMessages: 4, tokenBudget: 1000 })).toEqual([
      { role: "user", content: "u2" },
      { role: "assistant", content: "a2" },
      { role: "user", content: "u3" },
      { role: "assistant", content: "a3" },
    ]);
    // 取最近 5 条会先得到 a1 开头的序列 → 去掉开头孤立 assistant。
    expect(selectRecentHistory(sixMessages, { maxMessages: 5, tokenBudget: 1000 })).toEqual([
      { role: "user", content: "u2" },
      { role: "assistant", content: "a2" },
      { role: "user", content: "u3" },
      { role: "assistant", content: "a3" },
    ]);
    expect(selectRecentHistory(sixMessages, { maxMessages: 6, tokenBudget: 1000 })).toEqual(
      sixMessages,
    );
  });

  it("去掉开头孤立 assistant 与末尾孤立 user（不把当前问题/未回答提问当历史）", () => {
    const history: ChatMessage[] = [
      { role: "assistant", content: "孤立的助手开场" },
      u("问题一"),
      a("回答一"),
      u("当前问题（未回答）"),
    ];
    expect(selectRecentHistory(history, { maxMessages: 10, tokenBudget: 1000 })).toEqual([
      { role: "user", content: "问题一" },
      { role: "assistant", content: "回答一" },
    ]);

    // 只有孤立 assistant → []；只有末尾 user → []。
    expect(
      selectRecentHistory([{ role: "assistant", content: "只有助手" }], {
        maxMessages: 10,
        tokenBudget: 1000,
      }),
    ).toEqual([]);
    expect(
      selectRecentHistory([u("未回答的问题")], { maxMessages: 10, tokenBudget: 1000 }),
    ).toEqual([]);
  });

  it("status 过滤：只保留 status='ok'；system 与空白内容被排除", () => {
    const history: HistoryMessage[] = [
      { role: "system", content: "SYSTEM_INTERNAL_PROMPT" },
      u("q1", "ok"),
      a("BAD_ANSWER", "failed"),
      u("q2", "ok"),
      a("a2", "ok"),
      { role: "user", content: "   " },
      u("q3", "failed"),
    ];
    const selected = selectRecentHistory(history, { maxMessages: 20, tokenBudget: 1000 });
    expect(selected).toEqual([
      { role: "user", content: "q1" },
      { role: "user", content: "q2" },
      { role: "assistant", content: "a2" },
    ]);
    expect(selected.some((m) => m.content.includes("SYSTEM_INTERNAL_PROMPT"))).toBe(false);
    expect(selected.some((m) => m.content.includes("BAD_ANSWER"))).toBe(false);
    expect(selected.some((m) => m.content.trim() === "")).toBe(false);
    // 返回的消息不带 status 等额外字段。
    expect(selected.every((m) => Object.keys(m).sort().join(",") === "content,role")).toBe(true);
  });

  it("tokenBudget：从末尾向前累积，超预算的更早消息被排除（保留最近完整消息）", () => {
    const history: ChatMessage[] = [
      u("first question here"), // 3 tokens
      a("first answer here"), // 3 tokens
      u("second question"), // 2 tokens
      a("second answer"), // 2 tokens
    ];
    // 预算 4：只容得下 u2(2)+a2(2)。
    expect(selectRecentHistory(history, { maxMessages: 10, tokenBudget: 4 })).toEqual([
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
    ]);
    // 预算 6：u2+a2+a1 = 7 > 6 → 仍只保留最近一组。
    expect(selectRecentHistory(history, { maxMessages: 10, tokenBudget: 6 })).toEqual([
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
    ]);
    // 预算 7：可容纳 a1+u2+a2，但再往前 u1 会超 → [a1,u2,a2] → 去掉开头助手 → [u2,a2]。
    expect(selectRecentHistory(history, { maxMessages: 10, tokenBudget: 7 })).toEqual([
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
    ]);
    // 预算足够 → 全部保留。
    expect(selectRecentHistory(history, { maxMessages: 10, tokenBudget: 100 })).toEqual(
      history,
    );
    // 预算极小：先保留最新 1 条（assistant），随后按"以 user 开头"裁剪 → []，
    // 不会返回以 assistant 开头的非法历史。
    expect(selectRecentHistory(history, { maxMessages: 10, tokenBudget: 0 })).toEqual([]);
  });

  it("maxMessages<=0 / 空输入 → []；不修改入参", () => {
    expect(selectRecentHistory(sixMessages, { maxMessages: 0, tokenBudget: 1000 })).toEqual([]);
    expect(selectRecentHistory([], { maxMessages: 6, tokenBudget: 1000 })).toEqual([]);
    const snapshot = JSON.parse(JSON.stringify(sixMessages));
    const selected = selectRecentHistory(sixMessages, { maxMessages: 2, tokenBudget: 1000 });
    expect(sixMessages).toEqual(snapshot);
    // 返回的是副本，修改返回值不影响入参。
    selected[0].content = "changed";
    expect(sixMessages[4].content).toBe("u3");
  });
});

// ===========================================================================
// validateRewrite
// ===========================================================================

describe("validateRewrite：合法改写", () => {
  it("保留数字/型号/专有名词的合理改写通过，且不改写 score/rank 等字段", () => {
    const original = "2024年GPT-4的发布价格是多少？";
    const candidate = "GPT-4 2024年发布价格";
    const result = validateRewrite(
      { rewrittenQuery: candidate, shouldUseHistory: true, rationale: "补足上下文" },
      original,
    );
    expect(result.validationFailed).toBeUndefined();
    expect(result.validationIssue).toBeUndefined();
    expect(result.rewrittenQuery).toBe(candidate);
    expect(result.shouldUseHistory).toBe(true);
    expect(result.rationale).toBe("补足上下文");
  });

  it("改写结果等于原问题视为合法（不因长度/格式拒绝）", () => {
    const same = checkRewrite("它是什么？", "它是什么？");
    expect(same.validationFailed).toBeUndefined();
    expect(same.rewrittenQuery).toBe("它是什么？");

    // 包含数字/型号/否定词的原问题原样返回也不应失败。
    const tricky = "2024年哪些型号不支持离线导出？";
    const sameTricky = checkRewrite(tricky, tricky);
    expect(sameTricky.validationFailed).toBeUndefined();
    expect(sameTricky.rewrittenQuery).toBe(tricky);

    // 即使原问题超过 600 字符，原样返回也合法。
    const long = "长".repeat(700) + "？";
    const sameLong = checkRewrite(long, long);
    expect(sameLong.validationFailed).toBeUndefined();
    expect(sameLong.rewrittenQuery).toBe(long);
  });

  it("600 字符边界：<=600 通过，>600 → too_long 回退原问题", () => {
    const ok = checkRewrite("问".repeat(600), "问题");
    expect(ok.validationFailed).toBeUndefined();

    const tooLong = checkRewrite("问".repeat(601), "问题");
    expectFallback(tooLong, "问题", "too_long");
    // 自定义 maxChars（validateRewrite 可选第三参）。
    const tight = checkRewrite("问题解决方法", "问题", { maxChars: 3 });
    expectFallback(tight, "问题", "too_long");
    expect(checkRewrite("问题解决", "问题", { maxChars: 4 }).validationFailed).toBeUndefined();
  });

  it("真实合理的扩写（补足指代、保留实体）通过", () => {
    const result = checkRewrite("光合作用是什么？", "它是什么？");
    expect(result.validationFailed).toBeUndefined();
    expect(result.rewrittenQuery).toBe("光合作用是什么？");

    const result2 = checkRewrite(
      "Redis 缓存 10 分钟 的配置方法",
      "如何用 Redis 缓存 10 分钟？",
    );
    expect(result2.validationFailed).toBeUndefined();

    const result3 = checkRewrite("配置 TypeScript strict 模式的方法", "如何配置 TypeScript 的 strict 模式？");
    expect(result3.validationFailed).toBeUndefined();
  });
});

describe("validateRewrite：保守校验与回退", () => {
  it("空/空白 → empty，回退原问题并标记 validationFailed", () => {
    expectFallback(checkRewrite("", "原问题"), "原问题", "empty");
    expectFallback(checkRewrite("   \t\n ", "原问题"), "原问题", "empty");
    expect(checkRewrite("", "原问题").shouldUseHistory).toBe(false);
  });

  it("数字/日期未保留 → missing_number（含日期、小数）", () => {
    expectFallback(checkRewrite("2024年营收是多少", "2023年营收是多少？"), "2023年营收是多少？", "missing_number");
    expect(checkRewrite("2023年营收是多少", "2023年营收是多少？").validationFailed).toBeUndefined();

    // 日期 token "2024-01-01" 必须原样保留。
    expectFallback(
      checkRewrite("2024年1月1日发生了什么", "2024-01-01 发生了什么？"),
      "2024-01-01 发生了什么？",
      "missing_number",
    );
    expect(
      checkRewrite("2024-01-01 发生了什么？", "2024-01-01 发生了什么？").validationFailed,
    ).toBeUndefined();

    // 小数 3.5 不能变成 3。
    expectFallback(checkRewrite("增长了3倍", "增长了3.5倍"), "增长了3.5倍", "missing_number");
    expect(checkRewrite("增长了3.5倍", "增长了3.5倍").validationFailed).toBeUndefined();
  });

  it("拉丁词/型号（长度>=2）未保留 → missing_latin_term；单字母不强制", () => {
    // 保留数字 16 与 Pro，但丢掉 iPhone → 命中 missing_latin_term。
    const err = checkRewrite("苹果手机 16 Pro 发布时间", "iPhone 16 Pro 的发布时间");
    expectFallback(err, "iPhone 16 Pro 的发布时间", "missing_latin_term");
    expect(err.validationIssue).toContain("iphone");

    // 校验优先级：latin 先于 number —— 同时丢失 iPhone 与数字 16 时归因 missing_latin_term。
    const bothMissing = checkRewrite("苹果手机发布时间", "iPhone 16 Pro 的发布时间");
    expectFallback(bothMissing, "iPhone 16 Pro 的发布时间", "missing_latin_term");
    expect(
      checkRewrite("iPhone 16 Pro 发布时间", "iPhone 16 Pro 的发布时间").validationFailed,
    ).toBeUndefined();

    // 型号中的连字符必须保留。
    expectFallback(checkRewrite("GPT 4o 支持什么", "GPT-4o 支持什么？"), "GPT-4o 支持什么？", "missing_latin_term");
    expect(checkRewrite("GPT-4o 支持什么", "GPT-4o 支持什么？").validationFailed).toBeUndefined();

    // 单字母（如 a、B）不强制保留。
    expect(checkRewrite("配置方法", "a 的配置方法").validationFailed).toBeUndefined();

    // 严格口径：原问题中所有长度≥2 的拉丁 token（含 what/is 等英文功能词）都必须保留。
    const ragErr = checkRewrite("RAG 是什么", "What is RAG?");
    expectFallback(ragErr, "What is RAG?", "missing_latin_term");
    expect(ragErr.validationIssue).toContain("what");
    expect(
      checkRewrite("What is RAG?", "What is RAG?").validationFailed,
    ).toBeUndefined();
    // 英文实体/术语丢失同样被拒。
    expectFallback(checkRewrite("它是什么", "What is RAG?"), "What is RAG?", "missing_latin_term");
  });

  it("引号内实体未保留 → missing_quote_entity", () => {
    const original = "“星河计划”的目标是什么？";
    expectFallback(checkRewrite("星河项目的目标", original), original, "missing_quote_entity");
    expect(checkRewrite("星河计划的目标", original).validationFailed).toBeUndefined();

    const quoted = '"Project X" 的负责人是谁？';
    expect(
      checkRewrite("Project X 的负责人是谁", quoted).validationFailed,
    ).toBeUndefined();
    // 保留 latin 词但丢掉引号内的完整实体（缺 x）→ 触发 missing_quote_entity。
    expectFallback(
      checkRewrite("Project 的负责人是谁", quoted),
      quoted,
      "missing_quote_entity",
    );
  });

  it("否定词未保留 → missing_negation（中英文）", () => {
    const zh = "哪些材料不支持离线导出？";
    const zhErr = checkRewrite("哪些材料支持离线导出", zh);
    expectFallback(zhErr, zh, "missing_negation");
    expect(zhErr.validationIssue).toContain("不支持");
    expect(checkRewrite("哪些材料不支持离线导出", zh).validationFailed).toBeUndefined();

    const en = "Which models do not support offline mode?";
    expectFallback(
      checkRewrite("Which models support offline mode", en),
      en,
      "missing_negation",
    );
    expect(
      checkRewrite("Which models do not support offline mode", en).validationFailed,
    ).toBeUndefined();

    // without / except 等英文否定同样要求保留。
    const without = "How to export data without network?";
    expectFallback(
      checkRewrite("How to export data with network", without),
      without,
      "missing_negation",
    );
    expect(
      checkRewrite("How to export data without network", without).validationFailed,
    ).toBeUndefined();
  });

  it("比较条件未保留 → missing_constraint", () => {
    const zh = "收入超过100万的公司有哪些？";
    const err = checkRewrite("收入100万的公司有哪些", zh);
    expectFallback(err, zh, "missing_constraint");
    expect(err.validationIssue).toContain("超过");
    expect(checkRewrite("收入超过100万的公司", zh).validationFailed).toBeUndefined();

    const en = "Companies with more than 100 employees";
    expectFallback(
      checkRewrite("Companies with 100 employees", en),
      en,
      "missing_constraint",
    );
  });

  it("多段 / 列表 / 回答段落标记 → 保守拒绝", () => {
    const original = "如何配置缓存？";
    expectFallback(checkRewrite("配置缓存\n第一点说明", original), original, "multi_paragraph");
    expectFallback(checkRewrite("1. 配置缓存 2. 重启服务", original), original, "list_marker");
    expectFallback(checkRewrite("- 配置缓存", original), original, "list_marker");
    expectFallback(checkRewrite("答案：配置缓存", original), original, "answer_marker");
    expectFallback(checkRewrite("根据资料，配置缓存的方法", original), original, "answer_marker");
    expectFallback(checkRewrite("```配置缓存```", original), original, "answer_marker");
    expectFallback(checkRewrite("# 配置缓存", original), original, "answer_marker");
    expect(checkRewrite("配置缓存的方法", original).validationFailed).toBeUndefined();
  });

  it("不抛错：脏输入/缺失字段都返回回退结果", () => {
    const nullResult = validateRewrite(null as unknown as RewriteResult, "原问题");
    expect(nullResult.validationFailed).toBe(true);
    expect(nullResult.rewrittenQuery).toBe("原问题");

    const numericQuery = validateRewrite(
      { rewrittenQuery: 123 } as unknown as RewriteResult,
      "原问题",
    );
    expect(numericQuery.validationFailed).toBe(true);
    expect(numericQuery.validationIssue).toBe("invalid_result");

    const undef = validateRewrite(
      undefined as unknown as RewriteResult,
      undefined as unknown as string,
    );
    expect(undef.validationFailed).toBe(true);
    expect(undef.rewrittenQuery).toBe("");

    // 任何输入都不应 throw。
    expect(() =>
      validateRewrite({} as RewriteResult, "原问题"),
    ).not.toThrow();
    expect(() =>
      validateRewrite(
        { rewrittenQuery: "x", shouldUseHistory: "yes" } as unknown as RewriteResult,
        "原问题",
      ),
    ).not.toThrow();
  });

  it("回退结果固定为 fail-closed：rewrittenQuery=原问题、validationFailed、issue、shouldUseHistory=false", () => {
    const original = "2023年营收是多少？";
    const result = validateRewrite(
      { rewrittenQuery: "2024年营收是多少", shouldUseHistory: true, rationale: "猜测" },
      original,
    );
    expect(result).toEqual({
      rewrittenQuery: original,
      shouldUseHistory: false,
      validationFailed: true,
      validationIssue: "missing_number:2023",
    });
  });
});

// ===========================================================================
// extractFirstJsonObject / rewriteQuery
// ===========================================================================

describe("extractFirstJsonObject", () => {
  it("支持纯 JSON、```json 围栏、前后解释性文字、字符串内花括号与转义", () => {
    expect(extractFirstJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(extractFirstJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractFirstJsonObject("结果如下：{\"a\":1} 希望有帮助")).toEqual({ a: 1 });
    expect(extractFirstJsonObject('{"q":"比较 {A} 与 \\"B\\" 的区别"}')).toEqual({
      q: '比较 {A} 与 "B" 的区别',
    });
    expect(extractFirstJsonObject("no json here")).toBeUndefined();
    expect(extractFirstJsonObject("{broken")).toBeUndefined();
  });
});

describe("rewriteQuery", () => {
  const history: ChatMessage[] = [
    { role: "user", content: "介绍一下光合作用" },
    { role: "assistant", content: "光合作用是植物利用光能合成有机物的过程。" },
  ];

  it("LLM 未配置 → MODEL_NOT_CONFIGURED", async () => {
    await expect(
      rewriteQuery("它是什么？", history, makeDeps(undefined, { llm: null })),
    ).rejects.toMatchObject({ code: "MODEL_NOT_CONFIGURED" });
  });

  it("合法 JSON → 解析为 RewriteResult，并正确传 task/json/context/temperature", async () => {
    const llm = makeLlmStub(() =>
      rewritePayload({
        rewrittenQuery: "  光合作用是什么？  ",
        shouldUseHistory: true,
        rationale: "补足指代",
      }),
    );
    const deps = makeDeps(undefined, { llm });
    const result = await rewriteQuery("它是什么？", history, deps);

    expect(result).toEqual({
      rewrittenQuery: "光合作用是什么？",
      shouldUseHistory: true,
      rationale: "补足指代",
    });
    expect(llm.calls).toHaveLength(1);
    const call = llm.calls[0];
    expect(call.options?.task).toBe("rewrite");
    expect(call.options?.json).toBe(true);
    expect(call.options?.temperature).toBe(deps.config.llm.temperature);
    expect(call.options?.context?.question).toBe("它是什么？");
    expect(call.options?.context?.originalQuestion).toBe("它是什么？");
    expect(call.options?.context?.history).toEqual(history);
    // system 提示要求严格 JSON 且不允许回答/加事实；user 消息含历史与当前问题。
    expect(call.messages[0].role).toBe("system");
    expect(call.messages[0].content).toContain("JSON");
    expect(call.messages[0].content).toContain("rewrittenQuery");
    expect(call.messages[0].content).toContain("shouldUseHistory");
    expect(call.messages[1].role).toBe("user");
    expect(call.messages[1].content).toContain("介绍一下光合作用");
    expect(call.messages[1].content).toContain("光合作用是植物利用光能合成有机物的过程。");
    expect(call.messages[1].content).toContain("它是什么？");
  });

  it("支持 ```json 围栏与前后说明文字；rationale 可缺省", async () => {
    const fenced = makeLlmStub(
      () => '```json\n{"rewrittenQuery":"光合作用是什么","shouldUseHistory":false}\n```',
    );
    const r1 = await rewriteQuery("它是什么？", history, makeDeps(undefined, { llm: fenced }));
    expect(r1.rewrittenQuery).toBe("光合作用是什么");
    expect(r1.shouldUseHistory).toBe(false);
    expect("rationale" in r1).toBe(false);

    const prose = makeLlmStub(
      () => '好的，结果如下：{"rewrittenQuery":"它指什么","shouldUseHistory":true} 希望有帮助',
    );
    const r2 = await rewriteQuery("它是什么？", history, makeDeps(undefined, { llm: prose }));
    expect(r2.rewrittenQuery).toBe("它指什么");
    expect(r2.shouldUseHistory).toBe(true);
  });

  it("解析失败 / 字段类型错误 / 空改写 → AppError(ANSWER_GENERATION_FAILED)", async () => {
    const badOutputs = [
      "完全不是 JSON",
      "",
      "   ",
      '{"rewrittenQuery": 123, "shouldUseHistory": true}',
      '{"rewrittenQuery": "x"}',
      '{"rewrittenQuery": "x", "shouldUseHistory": "true"}',
      '{"rewrittenQuery": "   ", "shouldUseHistory": true}',
      '{"rewrittenQuery": "x", "shouldUseHistory": true, "rationale": 5}',
    ];
    for (const bad of badOutputs) {
      const llm = makeLlmStub(() => bad);
      try {
        await rewriteQuery("它是什么？", history, makeDeps(undefined, { llm }));
        throw new Error(`expected rewriteQuery to throw for output: ${bad}`);
      } catch (error) {
        expect(error).toBeInstanceOf(AppError);
        expect((error as AppError).code).toBe("ANSWER_GENERATION_FAILED");
      }
    }
  });

  it("不改写语义：返回原始 RewriteResult（不调用 validateRewrite；validationFailed 不出现）", async () => {
    const llm = makeLlmStub(() =>
      rewritePayload({ rewrittenQuery: "完全无关的回答", shouldUseHistory: true }),
    );
    const result = await rewriteQuery("2023年营收是多少？", [], makeDeps(undefined, { llm }));
    expect(result.rewrittenQuery).toBe("完全无关的回答");
    expect(result.validationFailed).toBeUndefined();
  });

  it("LLM 的 AppError 原样抛出；非 AppError 包装为 ANSWER_GENERATION_FAILED", async () => {
    const timeoutLlm = makeLlmStub(() => {
      throw new AppError("MODEL_TIMEOUT", "llm 超时");
    });
    await expect(
      rewriteQuery("问题", history, makeDeps(undefined, { llm: timeoutLlm })),
    ).rejects.toMatchObject({ code: "MODEL_TIMEOUT" });

    const crashLlm = makeLlmStub(() => {
      throw new Error("boom");
    });
    await expect(
      rewriteQuery("问题", history, makeDeps(undefined, { llm: crashLlm })),
    ).rejects.toMatchObject({ code: "ANSWER_GENERATION_FAILED" });
  });

  it("空问题 → INVALID_REQUEST；system 等非法历史不进入 prompt/context", async () => {
    const llm = makeLlmStub(() => rewritePayload({ rewrittenQuery: "x", shouldUseHistory: false }));
    await expect(
      rewriteQuery("   ", history, makeDeps(undefined, { llm })),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(llm.calls).toHaveLength(0);

    const dirtyHistory = [
      { role: "system", content: "SYSTEM_SECRET" },
      { role: "user", content: "u" },
      { role: "assistant", content: "a" },
      { role: "user", content: "   " },
    ] as ChatMessage[];
    const llm2 = makeLlmStub(() => rewritePayload({ rewrittenQuery: "x", shouldUseHistory: true }));
    await rewriteQuery("问题", dirtyHistory, makeDeps(undefined, { llm: llm2 }));
    expect(promptOf(llm2)).not.toContain("SYSTEM_SECRET");
    expect(llm2.calls[0].options?.context?.history).toEqual([
      { role: "user", content: "u" },
      { role: "assistant", content: "a" },
    ]);
  });
});

// ===========================================================================
// prepareRetrievalQuery
// ===========================================================================

describe("prepareRetrievalQuery：开关、无历史与回退", () => {
  const question = "它是什么？";
  const history: ChatMessage[] = [
    { role: "user", content: "介绍一下光合作用" },
    { role: "assistant", content: "光合作用是植物利用光能合成有机物的过程。" },
  ];

  it("rewrite 关闭 → 原问题、rewritten=false、degraded=false，不调用 LLM", async () => {
    const llm = makeLlmStub(() => {
      throw new Error("should not be called");
    });
    const result = await prepareRetrievalQuery(
      question,
      history,
      { rewriteEnabled: false },
      makeDeps(undefined, { llm }),
    );
    expect(result).toEqual({
      originalQuestion: question,
      queryUsed: question,
      rewritten: false,
      degraded: false,
    });
    expect(llm.calls).toHaveLength(0);
  });

  it("无历史 / select 后为空 → 原问题、degraded=false，不调用 LLM（即使 LLM 已配置）", async () => {
    const llm = makeLlmStub(() => rewritePayload({ rewrittenQuery: "改写", shouldUseHistory: true }));
    const deps = makeDeps(undefined, { llm });
    const emptyHistories: Array<HistoryMessage[]> = [
      [],
      [u("只有未回答的问题")], // 末尾孤立 user → 裁剪为空
      [{ role: "assistant", content: "只有助手" }], // 开头孤立 assistant → 裁剪为空
    ];
    for (const h of emptyHistories) {
      const result = await prepareRetrievalQuery(
        question,
        h,
        { rewriteEnabled: true },
        deps,
      );
      expect(result).toEqual({
        originalQuestion: question,
        queryUsed: question,
        rewritten: false,
        degraded: false,
      });
    }
    expect(llm.calls).toHaveLength(0);
  });

  it("有历史但 LLM 未配置 → 原问题 + degraded=true + REWRITE_MODEL_NOT_CONFIGURED", async () => {
    const result = await prepareRetrievalQuery(
      question,
      history,
      { rewriteEnabled: true },
      makeDeps(undefined, { llm: null }),
    );
    expect(result).toEqual({
      originalQuestion: question,
      queryUsed: question,
      rewritten: false,
      degraded: true,
      degradationReason: DEGRADATION_REASONS.REWRITE_MODEL_NOT_CONFIGURED,
    });
  });

  it("合法改写且与原问题不同 → queryUsed=改写结果、rewritten=true、degraded=false", async () => {
    const llm = makeLlmStub(() =>
      rewritePayload({
        rewrittenQuery: "光合作用是什么？",
        shouldUseHistory: true,
        rationale: "补足指代",
      }),
    );
    const result = await prepareRetrievalQuery(
      question,
      history,
      { rewriteEnabled: true },
      makeDeps(undefined, { llm }),
    );
    expect(result).toEqual({
      originalQuestion: question,
      queryUsed: "光合作用是什么？",
      rewritten: true,
      degraded: false,
    });
    expect("degradationReason" in result).toBe(false);
    // LLM 收到的历史来自 selectRecentHistory（ChatMessage[]）。
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].options?.task).toBe("rewrite");
    expect(llm.calls[0].options?.context?.history).toEqual(history);
  });

  it("改写结果等于原问题 → 不视为改写（rewritten=false、degraded=false）", async () => {
    const llm = makeLlmStub(() =>
      rewritePayload({ rewrittenQuery: question, shouldUseHistory: false }),
    );
    const result = await prepareRetrievalQuery(
      question,
      history,
      { rewriteEnabled: true },
      makeDeps(undefined, { llm }),
    );
    expect(result).toEqual({
      originalQuestion: question,
      queryUsed: question,
      rewritten: false,
      degraded: false,
    });
    expect(llm.calls).toHaveLength(1);
  });

  it("校验不通过（数字改变）→ 原问题 + degraded=true + REWRITE_FALLBACK_ORIGINAL", async () => {
    const numericQuestion = "2023年营收是多少？";
    const llm = makeLlmStub(() =>
      rewritePayload({ rewrittenQuery: "2024年营收是多少", shouldUseHistory: true }),
    );
    const result = await prepareRetrievalQuery(
      numericQuestion,
      history,
      { rewriteEnabled: true },
      makeDeps(undefined, { llm }),
    );
    expect(result).toEqual({
      originalQuestion: numericQuestion,
      queryUsed: numericQuestion,
      rewritten: false,
      degraded: true,
      degradationReason: DEGRADATION_REASONS.REWRITE_FALLBACK_ORIGINAL,
    });
  });

  it("LLM 输出无法解析 / 抛 AppError / 抛非 AppError → 原问题 + degraded + REWRITE_FALLBACK_ORIGINAL", async () => {
    const cases: Array<() => LlmStub> = [
      () => makeLlmStub(() => "这不是 JSON"),
      () => makeLlmStub(() => '{"rewrittenQuery":"x"}'),
      () =>
        makeLlmStub(() => {
          throw new AppError("MODEL_TIMEOUT", "llm 超时");
        }),
      () =>
        makeLlmStub(() => {
          throw new Error("boom");
        }),
    ];
    for (const factory of cases) {
      const llm = factory();
      const result = await prepareRetrievalQuery(
        question,
        history,
        { rewriteEnabled: true },
        makeDeps(undefined, { llm }),
      );
      expect(result).toEqual({
        originalQuestion: question,
        queryUsed: question,
        rewritten: false,
        degraded: true,
        degradationReason: DEGRADATION_REASONS.REWRITE_FALLBACK_ORIGINAL,
      });
      expect(llm.calls).toHaveLength(1);
    }
  });

  it("历史中的 failed 消息被过滤；当前问题不会重复进入历史", async () => {
    const dirtyHistory: HistoryMessage[] = [
      u("旧问题", "ok"),
      a("FAILED_ANSWER", "failed"),
      u("新问题", "ok"),
      a("新回答", "ok"),
      u(question), // 若调用方误把当前问题放进 history 末尾 → 应被移除
    ];
    const llm = makeLlmStub(() =>
      rewritePayload({ rewrittenQuery: "光合作用是什么？", shouldUseHistory: true }),
    );
    const result = await prepareRetrievalQuery(
      question,
      dirtyHistory,
      { rewriteEnabled: true },
      makeDeps(undefined, { llm }),
    );
    expect(result.rewritten).toBe(true);
    const prompt = promptOf(llm);
    expect(prompt).not.toContain("FAILED_ANSWER");
    // failed 消息被排除；连续 user 历史按原顺序保留；当前问题不进入历史。
    expect(llm.calls[0].options?.context?.history).toEqual([
      { role: "user", content: "旧问题" },
      { role: "user", content: "新问题" },
      { role: "assistant", content: "新回答" },
    ]);
    // 当前问题仅在【当前问题】段落出现一次。
    expect(prompt.split(question).length - 1).toBe(1);
  });

  it("可选配置生效：maxHistoryMessages 限制历史条数；maxQueryChars 参与改写长度上限", async () => {
    const longHistory: ChatMessage[] = [
      u("第一个旧问题"),
      a("第一个旧回答"),
      u("第二个旧问题"),
      a("第二个旧回答"),
    ];
    const llm = makeLlmStub(() =>
      rewritePayload({ rewrittenQuery: "第二个旧问题是什么", shouldUseHistory: true }),
    );
    const result = await prepareRetrievalQuery(
      "它呢？",
      longHistory,
      { rewriteEnabled: true, maxHistoryMessages: 2 },
      makeDeps(undefined, { llm }),
    );
    expect(result.rewritten).toBe(true);
    const prompt = promptOf(llm);
    expect(prompt).not.toContain("第一个旧问题");
    expect(prompt).not.toContain("第一个旧回答");
    expect(prompt).toContain("第二个旧问题");
    expect(prompt).toContain("第二个旧回答");

    // maxQueryChars=10：候选改写 11 个字符 → validateRewrite 的 maxChars=min(600,10) → too_long 回退。
    const question2 = "2023年营业收入";
    const llm2 = makeLlmStub(() =>
      rewritePayload({ rewrittenQuery: "2023年营业收入详细说明", shouldUseHistory: true }),
    );
    const tooLongResult = await prepareRetrievalQuery(
      question2,
      history,
      { rewriteEnabled: true, maxQueryChars: 10 },
      makeDeps(undefined, { llm: llm2 }),
    );
    expect(tooLongResult.rewritten).toBe(false);
    expect(tooLongResult.degraded).toBe(true);
    expect(tooLongResult.degradationReason).toBe(
      DEGRADATION_REASONS.REWRITE_FALLBACK_ORIGINAL,
    );
    expect(Array.from(tooLongResult.queryUsed).length).toBeLessThanOrEqual(10);

    // 默认 maxQueryChars=1000 → 同一候选改写通过（11 字符 <= 600）。
    const llm3 = makeLlmStub(() =>
      rewritePayload({ rewrittenQuery: "2023年营业收入详细说明", shouldUseHistory: true }),
    );
    const okResult = await prepareRetrievalQuery(
      question2,
      history,
      { rewriteEnabled: true, maxQueryChars: 1000 },
      makeDeps(undefined, { llm: llm3 }),
    );
    expect(okResult.rewritten).toBe(true);
    expect(okResult.queryUsed).toBe("2023年营业收入详细说明");
    expect(okResult.degraded).toBe(false);
  });
});
