import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetConfigCache } from "@/lib/config";
import {
  sanitizeDisplayFilename,
  validateUpload,
} from "@/lib/services/documentService";
import { AppError } from "@/lib/domain/errors";

const saved: Record<string, string | undefined> = {};
const KEYS = ["DATA_DIR", "MAX_UPLOAD_MB", "LLM_PROVIDER", "EMBEDDING_PROVIDER"];

beforeAll(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  process.env.DATA_DIR = "/tmp/doc-rag-upload-test";
  process.env.MAX_UPLOAD_MB = "1";
  process.env.LLM_PROVIDER = "mock";
  process.env.EMBEDDING_PROVIDER = "mock";
  resetConfigCache();
});

afterAll(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetConfigCache();
});

describe("sanitizeDisplayFilename", () => {
  it("去掉路径、控制字符与非法字符，保留 basename", () => {
    expect(sanitizeDisplayFilename("../../etc/passwd.txt")).toBe("passwd.txt");
    expect(sanitizeDisplayFilename("C:\\Users\\a\\文档.md")).toBe("文档.md");
    expect(sanitizeDisplayFilename("  my\u0000file\u0007.txt  ")).toBe("myfile.txt");
    expect(sanitizeDisplayFilename("a<b>c:d|e?f*.txt")).toBe("a_b_c_d_e_f_.txt");
    expect(sanitizeDisplayFilename(".hidden.txt")).toBe("hidden.txt");
    expect(sanitizeDisplayFilename("a".repeat(500) + ".txt").length).toBeLessThanOrEqual(200);
  });
});

describe("validateUpload", () => {
  it("合法 TXT 返回安全文件名、哈希与候选类型", () => {
    const bytes = new TextEncoder().encode("这是一份测试文档。");
    const result = validateUpload({ filename: "测试 文档.txt", bytes });
    expect(result.displayName).toBe("测试 文档.txt");
    expect(result.extension).toBe(".txt");
    expect(result.candidateType).toBe("txt");
    expect(result.fileHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.safeFilename).toBe(`${result.fileHash.slice(0, 24)}.txt`);
    expect(result.safeFilename).not.toContain("/");
  });

  it("文件过大（> MAX_UPLOAD_MB）抛 FILE_TOO_LARGE", () => {
    const big = new Uint8Array(1024 * 1024 + 1);
    big.fill(0x61);
    expect(() => validateUpload({ filename: "big.txt", bytes: big })).toThrowError(
      expect.objectContaining({ code: "FILE_TOO_LARGE" }),
    );
  });

  it("不支持扩展名 / 伪装文件被拒绝", () => {
    expect(() =>
      validateUpload({ filename: "run.exe", bytes: new Uint8Array([1, 2, 3]) }),
    ).toThrowError(expect.objectContaining({ code: "UNSUPPORTED_FILE_TYPE" }));

    let error: unknown;
    try {
      validateUpload({
        filename: "fake.pdf",
        bytes: new TextEncoder().encode("not a pdf"),
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(AppError);
    expect(["UNSUPPORTED_FILE_TYPE", "DOCUMENT_PARSE_FAILED"]).toContain(
      (error as AppError).code,
    );

    expect(() =>
      validateUpload({ filename: "empty.txt", bytes: new Uint8Array() }),
    ).toThrowError(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it("扩展名大小写不敏感；.markdown 允许", () => {
    const r1 = validateUpload({
      filename: "REPORT.TXT",
      bytes: new TextEncoder().encode("Hello world"),
    });
    expect(r1.extension).toBe(".txt");
    expect(r1.candidateType).toBe("txt");
    const r2 = validateUpload({
      filename: "notes.markdown",
      bytes: new TextEncoder().encode("# 标题\n\n正文"),
    });
    expect(r2.candidateType).toBe("markdown");
  });
});
