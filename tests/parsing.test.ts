import { beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectDocumentType,
  detectLanguage,
  extractDocument,
  MAX_DOCUMENT_CHARS,
  MAX_DOCUMENT_PAGES,
  normalizeText,
  PARSER_VERSION,
  validateExtractedContent,
} from "@/lib/parsing";
import type { ExtractedDocument, ExtractedPage } from "@/lib/domain/types";
import { AppError } from "@/lib/domain/errors";

const FIXTURE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fixture = (name: string): string => path.join(FIXTURE_DIR, name);
const fixtureBytes = (name: string): Uint8Array => new Uint8Array(fs.readFileSync(fixture(name)));

/** 同步调用必须抛 AppError；返回该错误以便断言 code / message。 */
function captureAppError(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }
  throw new Error("预期抛出 AppError，但函数正常返回了");
}

async function captureAppErrorAsync(fn: () => Promise<unknown>): Promise<AppError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }
  throw new Error("预期抛出 AppError，但 Promise 正常 resolve 了");
}

function makeDoc(pages: ExtractedPage[], overrides: Partial<ExtractedDocument> = {}): ExtractedDocument {
  return {
    pages,
    metadata: { pageCount: pages.length },
    documentType: "txt",
    parserVersion: PARSER_VERSION,
    ...overrides,
  };
}

describe("PARSER_VERSION", () => {
  it("是非空版本字符串且随解析结果一起返回", () => {
    expect(typeof PARSER_VERSION).toBe("string");
    expect(PARSER_VERSION.length).toBeGreaterThan(0);
  });
});

describe("normalizeText", () => {
  it("统一换行并保留段落边界，不把全文压成一行", () => {
    const input = "标题\r\n\r\n\r\n第一段。  \r\n第二行\r\n\r\n\r\n第三段。";
    const output = normalizeText(input);
    expect(output).toBe("标题\n\n第一段。\n第二行\n\n第三段。");
    expect(output).toContain("\n\n");
    expect(output.split("\n").length).toBeGreaterThan(1);
  });

  it("执行 NFKC，同时保留中文标点与句读（不删除标点）", () => {
    expect(normalizeText("ＡＢＣ１２３，你好！这是（测试）：《书名》。")).toBe(
      "ABC123,你好!这是(测试):《书名》。",
    );
    const out = normalizeText("你好，世界！这是《测试》。分号；顿号、省略……");
    // NFKC 规范了全角标点，但所有句读都仍在，没有被粗暴删除。
    expect(out).toContain("。");
    expect(out).toContain("、");
    expect(out).toContain("《测试》");
    expect(out).toMatch(/[,!;]/);
    expect(out.endsWith("省略......")).toBe(true);
  });

  it("去除不可见控制字符，折叠行内空白，但保留换行与段落空行", () => {
    expect(normalizeText("a\u0000b\u0007c\u200Bd\u200De\uFEFFf\u00ADg\u001bh\u0008i")).toBe(
      "abcdefghi",
    );
    expect(normalizeText("a\t\tb")).toBe("a b");
    expect(normalizeText("a\n\tb")).toBe("a\nb");
    expect(normalizeText("  a   b  \n\n\n\n  c\u00a0\u3000d  ")).toBe("a b\n\nc d");
    expect(normalizeText("第一句。\n\n第二句！")).toBe("第一句。\n\n第二句!");
  });

  it("保留 Markdown 标题 / 列表 / 代码围栏结构", () => {
    const input =
      "# 标题\n\n- 列表一\n- 列表二\n\n```ts\nconst a = 1; // 注释\n```\n\n段落  文本";
    expect(normalizeText(input)).toBe(
      "# 标题\n\n- 列表一\n- 列表二\n\n```ts\nconst a = 1; // 注释\n```\n\n段落 文本",
    );
  });

  it("是幂等的", () => {
    const samples = [
      "标题\r\n\r\n\r\n第一段。  \r\n第二行\r\n\r\n\r\n第三段。",
      "ＡＢＣ１２３，你好！这是（测试）：《书名》。",
      "a\u0000b\u200Bc  d\t\te\n\n\n\nf",
      "  \n\n  空的？  \n\n",
      "# 标题\n\n- 列表一\n\n正文 😀",
      "",
      "   \t\n \u00a0 ",
    ];
    for (const sample of samples) {
      const once = normalizeText(sample);
      expect(normalizeText(once)).toBe(once);
    }
  });

  it("空字符串与纯空白返回空字符串，emoji 不被破坏", () => {
    expect(normalizeText("")).toBe("");
    expect(normalizeText("   \t\n\u00a0\u3000 ")).toBe("");
    expect(normalizeText("emoji 😀🚀 保留")).toBe("emoji 😀🚀 保留");
  });
});

describe("detectLanguage", () => {
  it("识别中文 / 英文 / 未知", () => {
    expect(detectLanguage("这是一段中文文本，用于语言识别测试。")).toBe("zh");
    expect(detectLanguage("This is an English paragraph for language detection.")).toBe("en");
    expect(detectLanguage("")).toBe("unknown");
    expect(detectLanguage("12345 !!!")).toBe("unknown");
  });
});

describe("detectDocumentType", () => {
  it("依据扩展名 + 真实签名识别四种类型（大小写不敏感）", () => {
    expect(detectDocumentType(fixtureBytes("sample.pdf"), "sample.pdf")).toBe("pdf");
    expect(detectDocumentType(fixtureBytes("sample.docx"), "sample.docx")).toBe("docx");
    expect(detectDocumentType(fixtureBytes("sample.txt"), "sample.txt")).toBe("txt");
    expect(detectDocumentType(fixtureBytes("sample.md"), "sample.md")).toBe("markdown");
    expect(detectDocumentType(fixtureBytes("sample.txt"), "NOTES.MD")).toBe("markdown");
    expect(detectDocumentType(fixtureBytes("sample.txt"), "notes.markdown")).toBe("markdown");
    expect(detectDocumentType(fixtureBytes("sample.pdf"), "REPORT.PDF")).toBe("pdf");
  });

  it("未知扩展名 / 无扩展名 → UNSUPPORTED_FILE_TYPE", () => {
    for (const name of ["deck.pptx", "archive.zip", "README", "noext.", "image.png"]) {
      const error = captureAppError(() => detectDocumentType(fixtureBytes("sample.txt"), name));
      expect(error.code).toBe("UNSUPPORTED_FILE_TYPE");
    }
  });

  it("伪装扩展名 → UNSUPPORTED_FILE_TYPE（不信任 MIME，只信签名）", () => {
    const cases: Array<[string, string]> = [
      ["sample.txt", "renamed.pdf"],
      ["sample.txt", "renamed.docx"],
      ["sample.pdf", "renamed.txt"],
      ["sample.pdf", "renamed.md"],
      ["sample.docx", "renamed.pdf"],
      ["sample.docx", "renamed.txt"],
      ["fake.pdf", "fake.pdf"],
      ["invalid-not-a-docx.docx", "not-a-docx.docx"],
    ];
    for (const [source, targetName] of cases) {
      const error = captureAppError(() => detectDocumentType(fixtureBytes(source), targetName));
      expect(error.code, `${source} as ${targetName}`).toBe("UNSUPPORTED_FILE_TYPE");
    }
  });

  it("损坏 / 加密 / 空 PDF → DOCUMENT_PARSE_FAILED", () => {
    const corrupt = captureAppError(() => detectDocumentType(fixtureBytes("corrupt.pdf"), "corrupt.pdf"));
    expect(corrupt.code).toBe("DOCUMENT_PARSE_FAILED");

    const encrypted = captureAppError(() =>
      detectDocumentType(fixtureBytes("encrypted.pdf"), "encrypted.pdf"),
    );
    expect(encrypted.code).toBe("DOCUMENT_PARSE_FAILED");
    expect(encrypted.message).toMatch(/加密/);
    expect(encrypted.message).toMatch(/不支持/);

    const emptyPdf = captureAppError(() =>
      detectDocumentType(fixtureBytes("invalid-empty.pdf"), "empty.pdf"),
    );
    expect(emptyPdf.code).toBe("DOCUMENT_PARSE_FAILED");
  });

  it("空 DOCX / 截断的 zip DOCX → DOCUMENT_PARSE_FAILED", () => {
    const empty = captureAppError(() => detectDocumentType(new Uint8Array(), "empty.docx"));
    expect(empty.code).toBe("DOCUMENT_PARSE_FAILED");

    const zip = fixtureBytes("sample.docx");
    const truncated = zip.subarray(0, Math.floor(zip.length / 3));
    const error = captureAppError(() => detectDocumentType(truncated, "broken.docx"));
    expect(error.code).toBe("DOCUMENT_PARSE_FAILED");

    // OLE 复合文档（旧版 .doc 或加密的 Office 文档）改名 .docx。
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    const oleError = captureAppError(() => detectDocumentType(ole, "legacy.docx"));
    expect(oleError.code).toBe("DOCUMENT_PARSE_FAILED");
    expect(oleError.message).toMatch(/加密|旧版/);
  });

  it("TXT/Markdown：二进制或含 NUL → DOCUMENT_PARSE_FAILED；空文本类型可识别", () => {
    const binary = captureAppError(() => detectDocumentType(fixtureBytes("binary.txt"), "binary.txt"));
    expect(binary.code).toBe("DOCUMENT_PARSE_FAILED");
    expect(detectDocumentType(fixtureBytes("empty.txt"), "empty.txt")).toBe("txt");
    expect(detectDocumentType(fixtureBytes("sample-gb18030.txt"), "sample-gb18030.txt")).toBe("txt");
    expect(detectDocumentType(fixtureBytes("sample-utf16le.txt"), "sample-utf16le.txt")).toBe("txt");
  });
});

describe("extractDocument — PDF", () => {
  let pdf: ExtractedDocument;

  beforeAll(async () => {
    pdf = await extractDocument(fixture("sample.pdf"), "pdf");
  });

  it("按页抽取中文与英文文本，保留 1 起始页码与顺序", () => {
    expect(pdf.documentType).toBe("pdf");
    expect(pdf.parserVersion).toBe(PARSER_VERSION);
    expect(pdf.pages).toHaveLength(2);
    expect(pdf.pages.map((page) => page.pageNumber)).toEqual([1, 2]);

    expect(pdf.pages[0]!.text).toContain("文档解析与切分规范");
    expect(pdf.pages[0]!.text).toContain("第一章 总则");
    expect(pdf.pages[0]!.text).toContain("本规范用于说明文档解析与切分的基本要求");
    expect(pdf.pages[0]!.text).toContain("English text is also supported by the parser.");
    expect(pdf.pages[1]!.text).toContain("第二章 跨页内容");
    expect(pdf.pages[1]!.text).toContain("pageStart 和 pageEnd");
    // 页文本已 normalizeText，且幂等。
    for (const page of pdf.pages) {
      expect(page.text).toBe(normalizeText(page.text));
      expect(page.text.trim().length).toBeGreaterThan(0);
    }
  });

  it("尽力提取 PDF 元数据（标题 / 作者 / 页数 / 语言）", () => {
    expect(pdf.metadata.title).toBe("文档解析与切分测试");
    expect(pdf.metadata.author).toBe("解析测试");
    expect(pdf.metadata.pageCount).toBe(2);
    expect(pdf.metadata.language).toBe("zh");
  });

  it("加密 PDF → DOCUMENT_PARSE_FAILED，消息说明加密且不支持", async () => {
    const error = await captureAppErrorAsync(() => extractDocument(fixture("encrypted.pdf"), "pdf"));
    expect(error.code).toBe("DOCUMENT_PARSE_FAILED");
    expect(error.message).toMatch(/加密/);
    expect(error.message).toMatch(/不支持/);
  });

  it("损坏 / 空 PDF → DOCUMENT_PARSE_FAILED", async () => {
    const corrupt = await captureAppErrorAsync(() => extractDocument(fixture("corrupt.pdf"), "pdf"));
    expect(corrupt.code).toBe("DOCUMENT_PARSE_FAILED");
    const empty = await captureAppErrorAsync(() =>
      extractDocument(fixture("invalid-empty.pdf"), "pdf"),
    );
    expect(empty.code).toBe("DOCUMENT_PARSE_FAILED");
  });

  it("无文本层的扫描 PDF：抽取返回空 pages，validate 抛 NO_EXTRACTABLE_TEXT（提示不支持 OCR）", async () => {
    const scanned = await extractDocument(fixture("invalid-scanned.pdf"), "pdf");
    expect(scanned.documentType).toBe("pdf");
    expect(scanned.pages).toEqual([]);
    expect(scanned.metadata.pageCount).toBe(1);
    expect((scanned.warnings ?? []).join(" ")).toMatch(/扫描|OCR/);

    const error = captureAppError(() => validateExtractedContent(scanned));
    expect(error.code).toBe("NO_EXTRACTABLE_TEXT");
    expect(error.message).toMatch(/扫描/);
    expect(error.message).toMatch(/OCR/);
  });
});

describe("extractDocument — DOCX", () => {
  let docx: ExtractedDocument;

  beforeAll(async () => {
    docx = await extractDocument(fixture("sample.docx"), "docx");
  });

  it("标题转为 # 行，段落空行分隔，列表与表格为可读文本", () => {
    expect(docx.documentType).toBe("docx");
    expect(docx.parserVersion).toBe(PARSER_VERSION);
    expect(docx.pages).toHaveLength(1);

    const page = docx.pages[0]!;
    const text = page.text;

    // 标题行（h1/h2）进入正文，且记录到 page.headings。
    expect(text).toContain("# 第一章 总则");
    expect(text).toContain("## 1.1 适用范围");
    expect(text).toContain("## 1.2 数据表格");
    expect(text).toContain("# 第二章 列表");
    expect(text).toContain("## 2.1 补充说明");
    expect(page.headings).toEqual([
      "第一章 总则",
      "1.1 适用范围",
      "1.2 数据表格",
      "第二章 列表",
      "2.1 补充说明",
    ]);

    // 段落之间空行分隔，标题与正文结构保留。
    expect(text).toContain(
      "本规范用于说明文档解析与切分的基本要求。系统应保留标题、段落与表格的可读文本,不得丢失中文标点。\n\n## 1.1 适用范围",
    );
    // 加粗 run 的文本被正确合并。
    expect(text).toContain("适用于 PDF、DOCX、TXT 与 Markdown 文档。");

    // 表格行：cell | cell。
    expect(text).toContain("字段 | 类型 | 说明");
    expect(text).toContain("chunkIndex | number | 从 0 开始的序号");
    expect(text).toContain("text | string | 片段正文");
    expect(text).toContain("字段 | 类型 | 说明\nchunkIndex | number | 从 0 开始的序号\ntext | string | 片段正文");

    // 列表保留 - / 编号。
    expect(text).toContain("- 支持以下列表形式:");
    expect(text).toContain("1. 有序列表第一条");
    expect(text).toContain("2. 有序列表第二条");
    expect(text).toContain("结束语:以上要求应在测试中覆盖。");

    // 不泄漏 HTML 标签；文本已规范化。
    expect(text).not.toMatch(/<\/?(?:p|h[1-6]|table|tr|td|th|ul|ol|li|strong)\b/);
    expect(text).toBe(normalizeText(text));
  });

  it("DOCX 页码不可得则 pageNumber 不填；元数据含标题 / 作者 / 语言", () => {
    const page = docx.pages[0]!;
    expect(page.pageNumber).toBeUndefined();
    expect("pageNumber" in page).toBe(false);
    expect(docx.metadata.title).toBe("研发规范测试文档");
    expect(docx.metadata.author).toBe("测试作者");
    expect(docx.metadata.language).toBe("zh");
    expect(docx.metadata.pageCount).toBe(1);
  });

  it("伪装/损坏的 DOCX（非 Word zip）→ DOCUMENT_PARSE_FAILED", async () => {
    const error = await captureAppErrorAsync(() =>
      extractDocument(fixture("invalid-not-a-docx.docx"), "docx"),
    );
    expect(error.code).toBe("DOCUMENT_PARSE_FAILED");
  });
});

describe("extractDocument — TXT / Markdown", () => {
  it("UTF-8 TXT：保留中文标点与列表结构，单页无 pageNumber", async () => {
    const doc = await extractDocument(fixture("sample.txt"), "txt");
    expect(doc.documentType).toBe("txt");
    expect(doc.pages).toHaveLength(1);
    expect(doc.pages[0]!.pageNumber).toBeUndefined();
    const text = doc.pages[0]!.text;
    expect(text).toContain("文档解析与切分测试");
    expect(text).toContain("这是第一段中文正文,用于测试 TXT 解析。");
    expect(text).toContain("系统应保留中文标点:逗号、句号。");
    expect(text).toContain("English words 与数字 12345。");
    expect(text).toContain("第二段包含多个句子。");
    expect(text).toContain("- 列表项一\n- 列表项二");
    expect(text).toBe(normalizeText(text));
    expect(doc.metadata.language).toBe("zh");
    expect(doc.metadata.title).toBe("sample");
    expect(doc.metadata.pageCount).toBe(1);
  });

  it("UTF-16LE BOM 文本被正确解码", async () => {
    const doc = await extractDocument(fixture("sample-utf16le.txt"), "txt");
    expect(doc.pages).toHaveLength(1);
    expect(doc.pages[0]!.text).toBe("UTF-16 编码的中文文本。\n\n第二段:编码测试成功!");
    expect(doc.pages[0]!.text).not.toContain("\uFEFF");
    expect((doc.warnings ?? []).join(" ")).not.toMatch(/GB18030/);
  });

  it("UTF-16BE BOM 文本被正确解码", async () => {
    const doc = await extractDocument(fixture("sample-utf16be.txt"), "txt");
    expect(doc.pages).toHaveLength(1);
    expect(doc.pages[0]!.text).toBe("UTF-16BE 编码的中文文本。\n\n第二段:大端序测试成功!");
    expect(doc.pages[0]!.text).not.toContain("\uFEFF");
    expect(doc.metadata.language).toBe("zh");
  });

  it("UTF-8 失败时回退 GB18030，并给出警告", async () => {
    const doc = await extractDocument(fixture("sample-gb18030.txt"), "txt");
    expect(doc.pages).toHaveLength(1);
    expect(doc.pages[0]!.text).toBe("GB18030 编码的中文文本。\n\n第二段:解码回退测试成功!");
    expect((doc.warnings ?? []).join(" ")).toMatch(/GB18030/);
    expect(doc.metadata.language).toBe("zh");
  });

  it("UTF-8 BOM 被去除", async () => {
    const doc = await extractDocument(fixture("sample-utf8-bom.txt"), "txt");
    expect(doc.pages[0]!.text).toBe("带 BOM 的 UTF-8 文本。\n\n第二段:BOM 应被去除。");
    expect(doc.pages[0]!.text.startsWith("带 BOM")).toBe(true);
  });

  it("Markdown 保留原文标题结构，headings 与 title 来自标题", async () => {
    const doc = await extractDocument(fixture("sample.md"), "markdown");
    expect(doc.documentType).toBe("markdown");
    expect(doc.pages).toHaveLength(1);
    const page = doc.pages[0]!;
    const text = page.text;
    expect(text).toContain("# 项目说明");
    expect(text).toContain("## 安装步骤");
    expect(text).toContain("### 注意事项");
    expect(text).toContain("## 使用方式");
    expect(text).toContain("# 附录");
    expect(text).toContain("- 保留原文标题结构\n- 不得丢失中文标点");
    expect(text).toContain(
      "```ts\n// 代码中的 # 不是标题\n# 代码围栏内的井号不是标题\nconst value = 1;\n```",
    );
    expect(page.headings).toEqual(["项目说明", "安装步骤", "注意事项", "使用方式", "附录"]);
    expect(doc.metadata.title).toBe("项目说明");
    expect(doc.metadata.language).toBe("zh");
    expect(doc.pages[0]!.pageNumber).toBeUndefined();
  });

  it("空 TXT → pages 为空，validate 抛 NO_EXTRACTABLE_TEXT（非 PDF 消息）", async () => {
    const doc = await extractDocument(fixture("empty.txt"), "txt");
    expect(doc.pages).toEqual([]);
    const error = captureAppError(() => validateExtractedContent(doc));
    expect(error.code).toBe("NO_EXTRACTABLE_TEXT");
    expect(error.message).toMatch(/空白|为空/);
  });

  it("含 NUL 的二进制 TXT → DOCUMENT_PARSE_FAILED", async () => {
    const error = await captureAppErrorAsync(() => extractDocument(fixture("binary.txt"), "txt"));
    expect(error.code).toBe("DOCUMENT_PARSE_FAILED");
    expect(error.message).toMatch(/二进制|NUL/);
  });

  it("既非 UTF-8 也非 GB18030 的字节 → DOCUMENT_PARSE_FAILED（不静默替换乱码）", async () => {
    const error = await captureAppErrorAsync(() => extractDocument(fixture("invalid-encoding.txt"), "txt"));
    expect(error.code).toBe("DOCUMENT_PARSE_FAILED");
    expect(error.message).toMatch(/编码|UTF-8|GB18030/);
  });

  it("不存在的文件 → DOCUMENT_PARSE_FAILED（不泄露路径）", async () => {
    const error = await captureAppErrorAsync(() =>
      extractDocument(fixture("does-not-exist.txt"), "txt"),
    );
    expect(error.code).toBe("DOCUMENT_PARSE_FAILED");
    expect(error.message).not.toContain(FIXTURE_DIR);
  });
});

describe("validateExtractedContent", () => {
  it("返回规范化后的新文档：空白页被丢弃，页码保留，入参不被修改", () => {
    const input = makeDoc(
      [
        { pageNumber: 1, text: "  Ａ  B \r\n\r\n\r\n  第二段  " },
        { pageNumber: 2, text: "   \u00a0  " },
        { pageNumber: 3, text: "第三段。" },
      ],
      { metadata: { pageCount: 3 } },
    );
    const snapshot = JSON.stringify(input);
    const output = validateExtractedContent(input);

    expect(output).not.toBe(input);
    expect(output.pages).toHaveLength(2);
    expect(output.pages.map((page) => page.pageNumber)).toEqual([1, 3]);
    expect(output.pages[0]!.text).toBe("A B\n\n第二段");
    expect(output.pages[1]!.text).toBe("第三段。");
    expect(output.metadata.pageCount).toBe(3);
    expect(output.metadata.language).toBe("zh");
    expect(output.parserVersion).toBe(PARSER_VERSION);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(output.pages[0]).not.toBe(input.pages[0]);
  });

  it("全部为空白 → NO_EXTRACTABLE_TEXT；扫描 PDF 的消息提及 OCR 与扫描件", () => {
    const plain = captureAppError(() =>
      validateExtractedContent(
        makeDoc([
          { pageNumber: 1, text: " \n\t " },
          { pageNumber: 2, text: "" },
        ]),
      ),
    );
    expect(plain.code).toBe("NO_EXTRACTABLE_TEXT");

    const pdf = captureAppError(() =>
      validateExtractedContent(
        makeDoc([{ pageNumber: 1, text: "  " }], { documentType: "pdf" }),
      ),
    );
    expect(pdf.code).toBe("NO_EXTRACTABLE_TEXT");
    expect(pdf.message).toMatch(/扫描/);
    expect(pdf.message).toMatch(/OCR/);

    const none = captureAppError(() => validateExtractedContent(makeDoc([])));
    expect(none.code).toBe("NO_EXTRACTABLE_TEXT");
  });

  it("页数超过上限 → DOCUMENT_PARSE_FAILED，不静默截断", () => {
    const pages: ExtractedPage[] = Array.from({ length: MAX_DOCUMENT_PAGES + 1 }, (_, index) => ({
      pageNumber: index + 1,
      text: "x",
    }));
    const error = captureAppError(() => validateExtractedContent(makeDoc(pages, { documentType: "pdf" })));
    expect(error.code).toBe("DOCUMENT_PARSE_FAILED");
    expect(error.message).toMatch(/页数/);
    expect(error.message).toContain(String(MAX_DOCUMENT_PAGES));

    // 恰好等于上限是允许的（边界）。
    const boundaryPages: ExtractedPage[] = Array.from({ length: MAX_DOCUMENT_PAGES }, (_, index) => ({
      pageNumber: index + 1,
      text: "x",
    }));
    const boundary = validateExtractedContent(makeDoc(boundaryPages, { documentType: "pdf" }));
    expect(boundary.pages).toHaveLength(MAX_DOCUMENT_PAGES);
  });

  it("字符数超过上限 → DOCUMENT_PARSE_FAILED，不返回截断结果", () => {
    const tooLong = makeDoc([{ pageNumber: 1, text: "a".repeat(MAX_DOCUMENT_CHARS + 1) }]);
    const error = captureAppError(() => validateExtractedContent(tooLong));
    expect(error.code).toBe("DOCUMENT_PARSE_FAILED");
    expect(error.message).toMatch(/字符/);
    expect(error.message).toContain(MAX_DOCUMENT_CHARS.toLocaleString("en-US"));
  });

  it("包含大量无法识别的替换字符 → DOCUMENT_PARSE_FAILED（明显解析异常）", () => {
    const broken = makeDoc([{ text: "\uFFFD".repeat(200) }]);
    const error = captureAppError(() => validateExtractedContent(broken));
    expect(error.code).toBe("DOCUMENT_PARSE_FAILED");
  });

  it("保留已有 metadata / warnings，缺失 pageCount 时补齐", () => {
    const input: ExtractedDocument = {
      pages: [{ text: "Hello world. This is English text for validation." }],
      metadata: { title: "T", language: "en" },
      documentType: "txt",
      parserVersion: "9.9.9-test",
      warnings: ["w1"],
    };
    const output = validateExtractedContent(input);
    expect(output.metadata.title).toBe("T");
    expect(output.metadata.language).toBe("en");
    expect(output.metadata.pageCount).toBe(1);
    expect(output.warnings).toEqual(["w1"]);
    expect(output.parserVersion).toBe("9.9.9-test");
    expect(output.pages[0]!.text).toBe("Hello world. This is English text for validation.");
  });

  it("结构无效（pages 非数组 / 页 text 非字符串）→ DOCUMENT_PARSE_FAILED", () => {
    expect(
      captureAppError(() =>
        validateExtractedContent({ ...makeDoc([]), pages: null } as unknown as ExtractedDocument),
      ).code,
    ).toBe("DOCUMENT_PARSE_FAILED");
    expect(
      captureAppError(() =>
        validateExtractedContent(makeDoc([{ text: 123 } as unknown as ExtractedPage])),
      ).code,
    ).toBe("DOCUMENT_PARSE_FAILED");
  });

  it("合法 fixtures 均可通过 validate 并保持页顺序", async () => {
    const pdf = validateExtractedContent(await extractDocument(fixture("sample.pdf"), "pdf"));
    expect(pdf.pages.map((page) => page.pageNumber)).toEqual([1, 2]);

    const docx = validateExtractedContent(await extractDocument(fixture("sample.docx"), "docx"));
    expect(docx.pages).toHaveLength(1);
    expect(docx.pages[0]!.text).toContain("# 第一章 总则");

    const txt = validateExtractedContent(await extractDocument(fixture("sample.txt"), "txt"));
    expect(txt.pages).toHaveLength(1);
    expect(txt.metadata.language).toBe("zh");
  });
});
