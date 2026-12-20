import { describe, expect, it } from "vitest";
import { getModelStatus, loadConfig } from "@/lib/config";
import {
  mergeEnvFileText,
  modelSettingsView,
} from "@/lib/config/modelSettings";

describe("模型 API 设置：视图与 .env 更新", () => {
  it("只返回是否已保存 Key，绝不把 API Key 回显给浏览器", () => {
    const env = {
      LLM_PROVIDER: "openai-compatible",
      LLM_BASE_URL: "https://llm.example/v1",
      LLM_API_KEY: "sk-llm-secret-value",
      LLM_MODEL: "gpt-x",
      EMBEDDING_PROVIDER: "openai-compatible",
      EMBEDDING_BASE_URL: "https://embed.example/v1",
      EMBEDDING_API_KEY: "sk-embedding-secret-value",
      EMBEDDING_MODEL: "embed-x",
    };
    const view = modelSettingsView(loadConfig(env), env);

    expect(view.llm).toMatchObject({
      provider: "openai-compatible",
      configured: true,
      baseUrl: "https://llm.example/v1",
      model: "gpt-x",
      hasApiKey: true,
      apiKeySource: "provider",
    });
    expect(view.embedding.hasApiKey).toBe(true);
    expect(view.embedding.model).toBe("embed-x");
    expect(JSON.stringify(view)).not.toContain("sk-llm-secret-value");
    expect(JSON.stringify(view)).not.toContain("sk-embedding-secret-value");
  });

  it("只有一路是 mock 时，状态提示只指出那一项", () => {
    const env = {
      LLM_PROVIDER: "openai-compatible",
      LLM_BASE_URL: "https://llm.example/v1",
      LLM_API_KEY: "sk-llm-secret-value",
      LLM_MODEL: "gpt-x",
      EMBEDDING_PROVIDER: "mock",
    };
    const status = getModelStatus(loadConfig(env));

    expect(status.mockMode).toBe(true);
    expect(status.llm.mock).toBe(false);
    expect(status.embedding.mock).toBe(true);
    expect(
      status.warnings.some(
        (warning) => warning.includes("Embedding") && warning.includes("mock"),
      ),
    ).toBe(true);
    expect(status.warnings.some((warning) => warning.includes("LLM 使用 mock"))).toBe(
      false,
    );
  });

  it("识别 OPENAI_API_KEY 回退；mock 模式保留可编辑的 Base URL", () => {
    const env = {
      OPENAI_API_KEY: "sk-fallback",
      LLM_PROVIDER: "mock",
      LLM_BASE_URL: "https://kept.example/v1",
      EMBEDDING_PROVIDER: "mock",
    };
    const view = modelSettingsView(loadConfig(env), env);

    expect(view.llm.hasApiKey).toBe(true);
    expect(view.llm.apiKeySource).toBe("openai-fallback");
    expect(view.llm.baseUrl).toBe("https://kept.example/v1");
    expect(view.models.mockMode).toBe(true);
    expect(view.llm.model).toBe("mock-demo-llm-v1");
  });

  it("只替换指定键，保留注释、其他键和顺序；缺失键追加到末尾", () => {
    const original = [
      "# 注释保留",
      "LLM_PROVIDER=mock",
      "LLM_API_KEY=",
      "OTHER_SETTING=keep-me",
      "",
    ].join("\n");
    const updated = mergeEnvFileText(original, {
      LLM_PROVIDER: "openai-compatible",
      LLM_API_KEY: "sk-a$b",
      LLM_MODEL: "gpt-x",
    });

    expect(updated).toContain("# 注释保留\n");
    expect(updated).toContain('LLM_PROVIDER="openai-compatible"\n');
    expect(updated).toContain('LLM_API_KEY="sk-a\\$b"\n');
    expect(updated).toContain('LLM_MODEL="gpt-x"\n');
    expect(updated).toContain("OTHER_SETTING=keep-me\n");
    expect(updated.endsWith("\n")).toBe(true);
    // 原键位置不变：LLM_PROVIDER 仍在注释后的第一行。
    expect(updated.split("\n")[0]).toBe("# 注释保留");
    expect(updated.split("\n")[1]).toContain("LLM_PROVIDER=");
  });

  it("空文件可创建配置；空值写成 KEY=；# 与空格被安全引用", () => {
    const updated = mergeEnvFileText("", {
      LLM_PROVIDER: "mock",
      LLM_MODEL: "model with space # hash",
      EMBEDDING_API_KEY: "",
    });

    expect(updated).toBe(
      'LLM_PROVIDER="mock"\nLLM_MODEL="model with space # hash"\nEMBEDDING_API_KEY=\n',
    );
  });

  it("支持各搜索模式独立的证据 Token 预算以及 HyDE / Rewrite 输出 Token 上限", () => {
    const env = {
      LLM_PROVIDER: "mock",
      EMBEDDING_PROVIDER: "mock",
      EVIDENCE_TOKEN_BUDGET: "5000",
      BM25_EVIDENCE_TOKEN_BUDGET: "3200",
      DENSE_EVIDENCE_TOKEN_BUDGET: "7000",
      HYBRID_EVIDENCE_TOKEN_BUDGET: "8000",
      HYDE_EVIDENCE_TOKEN_BUDGET: "6400",
      HYDE_MAX_OUTPUT_TOKENS: "512",
      REWRITE_HISTORY_TOKEN_BUDGET: "2000",
      REWRITE_MAX_OUTPUT_TOKENS: "256",
      LLM_MAX_OUTPUT_TOKENS: "2400",
      LLM_TEMPERATURE: "0.25",
    };
    const config = loadConfig(env);
    const view = modelSettingsView(config, env);

    expect(view.tokenBudgets).toEqual({
      llmMaxOutputTokens: 2400,
      llmTemperature: 0.25,
      evidenceTokenBudget: 5000,
      modeEvidenceTokenBudgets: {
        bm25: 3200,
        dense: 7000,
        hybrid: 8000,
        hyde: 6400,
      },
      hydeMaxOutputTokens: 512,
      rewriteHistoryMessages: 6,
      rewriteHistoryTokenBudget: 2000,
      rewriteMaxOutputTokens: 256,
    });
  });

  it("未单独覆盖各模式预算时，默认继承全局 EVIDENCE_TOKEN_BUDGET", () => {
    const env = {
      LLM_PROVIDER: "mock",
      EMBEDDING_PROVIDER: "mock",
      EVIDENCE_TOKEN_BUDGET: "4200",
    };
    const view = modelSettingsView(loadConfig(env), env);

    expect(view.tokenBudgets.modeEvidenceTokenBudgets).toEqual({
      bm25: 4200,
      dense: 4200,
      hybrid: 4200,
      hyde: 4200,
    });
  });
});
