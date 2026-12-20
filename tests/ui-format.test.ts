import { describe, expect, it } from "vitest";
import {
  degradationLabel,
  warningLabel,
  NO_EVIDENCE_ANSWER_TEXT,
} from "@/components/format";

describe("UI pure helpers（§15）", () => {
  it("degradationLabel 支持 '+' 组合原因并逐个翻译", () => {
    const label = degradationLabel(
      "QUERY_REWRITE_FALLBACK_ORIGINAL+HYBRID_DENSE_FAILED_BM25_ONLY",
    );
    expect(label).toContain("Query rewrite");
    expect(label).toContain("BM25");
    expect(label).not.toContain("+HYBRID");
    expect(degradationLabel(undefined)).toBeNull();
  });

  it("warningLabel 覆盖证据预算/引用校验/生成期间文档被删等代码", () => {
    expect(warningLabel("CITATION_VALIDATION_FAILED")).not.toContain("提示：CITATION");
    expect(warningLabel("EVIDENCE_REMOVED_DURING_GENERATION")).toContain("删除");
    expect(warningLabel("SOME_UNKNOWN_CODE")).toContain("SOME_UNKNOWN_CODE");
  });

  it("无证据固定文案与后端一致", () => {
    expect(NO_EVIDENCE_ANSWER_TEXT).toBe("当前资料中未找到相关内容。");
  });
});
