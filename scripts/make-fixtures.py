#!/usr/bin/env python3
"""生成 tests/fixtures/ 下的解析/切分测试夹具。

用法（在仓库根目录）：python3 scripts/make-fixtures.py

依赖（仅开发侧夹具生成，不是应用运行依赖）：
- python-docx
- PyMuPDF (pymupdf)
- Pillow

生成的合法样例（e2e 会扫描并上传）：
- sample.pdf   2 页 PDF，含中文/英文、标题行、元数据；使用嵌入的 Arial Unicode 字体保证
               文本层可抽取（不使用系统内置 CJK 字体，它们可能缺少 ToUnicode 映射）。
- sample.docx  标题（h1/h2）、段落、表格、项目符号/编号列表，含 core 元数据。
- sample.md / sample.txt / *.txt 编码样例。
非法/边界样例命名含 invalid/corrupt/encrypt/fake/broken/truncat 之一，e2e 会跳过：
- invalid-scanned.pdf     只有图片、无文本层 → NO_EXTRACTABLE_TEXT（不支持 OCR）
- invalid-empty.pdf       0 字节 PDF → DOCUMENT_PARSE_FAILED
- encrypted.pdf            AES-256 加密 → DOCUMENT_PARSE_FAILED
- corrupt.pdf              截断 PDF → DOCUMENT_PARSE_FAILED
- fake.pdf                 纯文本改名 .pdf → UNSUPPORTED_FILE_TYPE
- invalid-not-a-docx.docx  普通 zip 改名 .docx → UNSUPPORTED_FILE_TYPE
- empty.txt / binary.txt
"""
from __future__ import annotations

import io
import zipfile
from pathlib import Path

import docx
import pymupdf
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "tests" / "fixtures"

FONT_CANDIDATES = [
    "/Library/Fonts/Arial Unicode.ttf",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
]


def find_cjk_font() -> str:
    for candidate in FONT_CANDIDATES:
        if Path(candidate).exists():
            return candidate
    raise SystemExit(
        "未找到可嵌入的中文字体（Arial Unicode / Hiragino Sans GB / STHeiti）。"
        "请在 macOS 上运行，或修改 FONT_CANDIDATES 后重试。"
    )


def write_docx(path: Path) -> None:
    document = docx.Document()
    document.core_properties.title = "研发规范测试文档"
    document.core_properties.author = "测试作者"

    document.add_heading("第一章 总则", level=1)
    document.add_paragraph(
        "本规范用于说明文档解析与切分的基本要求。系统应保留标题、段落与表格的可读文本，不得丢失中文标点。"
    )
    document.add_heading("1.1 适用范围", level=2)
    paragraph = document.add_paragraph("适用于 ")
    run = paragraph.add_run("PDF、DOCX、TXT 与 Markdown")
    run.bold = True
    paragraph.add_run(" 文档。")
    document.add_paragraph("第一条：上传文件后应自动解析。")
    document.add_paragraph("第二条：解析失败时应给出清晰错误。")

    document.add_heading("1.2 数据表格", level=2)
    table = document.add_table(rows=3, cols=3)
    rows = [
        ["字段", "类型", "说明"],
        ["chunkIndex", "number", "从 0 开始的序号"],
        ["text", "string", "片段正文"],
    ]
    for r, row in enumerate(rows):
        for c, value in enumerate(row):
            table.cell(r, c).text = value

    document.add_heading("第二章 列表", level=1)
    document.add_paragraph("支持以下列表形式：", style="List Bullet")
    document.add_paragraph("有序列表第一条", style="List Number")
    document.add_paragraph("有序列表第二条", style="List Number")
    document.add_paragraph("结束语：以上要求应在测试中覆盖。")

    document.add_heading("2.1 补充说明", level=2)
    document.add_paragraph(
        "切分时应先按标题与段落形成候选片段，超过上限的段落再按句子边界切分。"
        "单句超过上限时，必须按真实 token 窗口切分，不得用字符数冒充 token 数。"
        "overlap 只取 token 尾部，且不能产生只有重叠、没有新内容的 chunk。"
    )
    document.save(str(path))


def draw_pdf_page(page: pymupdf.Page, lines: list[tuple[str, float]], font_path: str) -> None:
    """按 (文本, 字号) 顺序逐行写入；中文使用嵌入字体 F0，保证 ToUnicode 可抽取。"""
    y = 70.0
    for text, size in lines:
        page.insert_text((50, y), text, fontsize=size, fontname="F0", fontfile=font_path)
        y += size * 1.9


def write_pdfs(out: Path, font_path: str) -> None:
    # ---- 合法样例 PDF：2 页，中文 + 英文，带元数据 ----
    pdf = pymupdf.open()
    page1 = pdf.new_page(width=595, height=842)
    draw_pdf_page(
        page1,
        [
            ("文档解析与切分规范", 20),
            ("第一章 总则", 14),
            (
                "本规范用于说明文档解析与切分的基本要求。系统应保留标题、段落与表格的可读文本，不得丢失中文标点。",
                11,
            ),
            ("English text is also supported by the parser. The chunker must respect token limits.", 11),
            ("本页用于验证 PDF 文本抽取、页码保留与首尾段落。", 11),
        ],
        font_path,
    )
    page2 = pdf.new_page(width=595, height=842)
    draw_pdf_page(
        page2,
        [
            ("第二章 跨页内容", 16),
            ("第二页正文包含中文标点，例如：分号；顿号、句号。跨页 chunk 应记录 pageStart 和 pageEnd。", 11),
            ("本页用于验证 PDF 文本抽取、页码保留与跨页切分。", 11),
        ],
        font_path,
    )
    pdf.set_metadata(
        {
            "title": "文档解析与切分测试",
            "author": "解析测试",
            "subject": "RAG fixture",
            "creator": "scripts/make-fixtures.py",
            "producer": "PyMuPDF",
        }
    )
    # 嵌入的 Arial Unicode 字体约 23 MB；子集化到实际使用的字形，样例 PDF 才能远小于
    # 上传上限（避免 e2e 上传时触发 FILE_TOO_LARGE）。子集化后 ToUnicode 映射仍保留。
    try:
        pdf.subset_fonts(verbose=False)
    except Exception as error:  # pragma: no cover - 旧版 PyMuPDF 可能无此方法
        print(f"warning: subset_fonts unavailable: {error}")
    pdf.save(str(out / "sample.pdf"))
    pdf.close()

    # ---- 只有图片、没有文本层的 PDF（模拟扫描件）----
    image = Image.new("RGB", (720, 420), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle([20, 20, 700, 400], outline="black", width=3)
    draw.text((60, 110), "SCANNED IMAGE ONLY - NO TEXT LAYER", fill="black")
    draw.text((60, 170), "This page intentionally has no extractable text.", fill="black")
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=40)
    scan = pymupdf.open()
    scan_page = scan.new_page(width=595, height=842)
    scan_page.insert_image(pymupdf.Rect(40, 40, 555, 340), stream=buffer.getvalue())
    scan.save(str(out / "invalid-scanned.pdf"), deflate=True)
    scan.close()

    # ---- AES-256 加密 PDF ----
    enc = pymupdf.open()
    enc_page = enc.new_page()
    enc_page.insert_text((50, 100), "secret content", fontsize=12, fontname="helv")
    enc.save(
        str(out / "encrypted.pdf"),
        encryption=pymupdf.PDF_ENCRYPT_AES_256,
        owner_pw="fixture-owner-password",
        user_pw="fixture-user-password",
    )
    enc.close()

    # ---- 截断 PDF（有 PDF 头，但没有 %%EOF 与完整结构）----
    raw = (out / "sample.pdf").read_bytes()
    (out / "corrupt.pdf").write_bytes(raw[: max(200, len(raw) // 2)])


def write_pdf_extras(out: Path) -> None:
    """与字体无关的非法 PDF fixture。"""
    (out / "fake.pdf").write_bytes(
        "这不是 PDF，而是纯文本文件。\nThis is plain text renamed to .pdf.\n".encode("utf-8")
    )
    (out / "invalid-empty.pdf").write_bytes(b"")


def write_docx_extras(out: Path) -> None:
    with zipfile.ZipFile(out / "invalid-not-a-docx.docx", "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("hello.txt", "not a word document")
        zf.writestr("[Content_Types].xml", "<?xml version='1.0'?><Types/>")


def write_text_fixtures(out: Path) -> None:
    (out / "sample.txt").write_text(
        "文档解析与切分测试\n\n"
        "这是第一段中文正文，用于测试 TXT 解析。系统应保留中文标点：逗号、句号。"
        "同时保留 English words 与数字 12345。\n\n"
        "第二段包含多个句子。第一句说明背景；第二句给出步骤：先解析，再切分。最后一句是结束语！\n\n"
        "- 列表项一\n- 列表项二\n",
        encoding="utf-8",
    )
    (out / "sample-utf16le.txt").write_bytes(
        "\ufeffUTF-16 编码的中文文本。\n\n第二段：编码测试成功！\n".encode("utf-16-le")
    )
    (out / "sample-utf16be.txt").write_bytes(
        b"\xfe\xff"
        + "UTF-16BE 编码的中文文本。\n\n第二段：大端序测试成功！\n".encode("utf-16-be")
    )
    (out / "sample-gb18030.txt").write_bytes(
        "GB18030 编码的中文文本。\n\n第二段：解码回退测试成功！\n".encode("gb18030")
    )
    (out / "sample-utf8-bom.txt").write_bytes(
        b"\xef\xbb\xbf" + "带 BOM 的 UTF-8 文本。\n\n第二段：BOM 应被去除。\n".encode("utf-8")
    )
    (out / "empty.txt").write_bytes(b"")
    (out / "binary.txt").write_bytes(b"\x00\x01\x00\x02\x03hello\x00world\x00\x7f" * 4)
    # 既不是合法 UTF-8、也不是合法 GB18030 的字节序列 → DOCUMENT_PARSE_FAILED。
    (out / "invalid-encoding.txt").write_bytes(b"\xff\xff\xff\xff\xfe\xfe\xfe\xfe")

    markdown_lines = [
        "# 项目说明",
        "",
        "这是一个用于测试 Markdown 解析与标题栈的示例文档。",
        "",
        "## 安装步骤",
        "",
        "请先安装依赖，然后运行测试。安装过程不需要网络。",
        "",
        "### 注意事项",
        "",
        "- 保留原文标题结构",
        "- 不得丢失中文标点",
        "",
        "## 使用方式",
        "",
        "```ts",
        "// 代码中的 # 不是标题",
        "# 代码围栏内的井号不是标题",
        "const value = 1;",
        "```",
        "",
        "最后一段正文用于验证标题栈在二级标题之间正确切换。",
        "",
        "# 附录",
        "",
        "附录正文：以上内容仅用于测试。",
        "",
    ]
    (out / "sample.md").write_text("\n".join(markdown_lines), encoding="utf-8")


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    font_path = find_cjk_font()
    write_docx(OUT / "sample.docx")
    write_pdfs(OUT, font_path)
    write_pdf_extras(OUT)
    write_docx_extras(OUT)
    write_text_fixtures(OUT)
    names = sorted(p.name for p in OUT.iterdir() if p.is_file())
    print(f"wrote {len(names)} fixtures to {OUT}:")
    for name in names:
        print(f"  {name} ({(OUT / name).stat().st_size} bytes)")


if __name__ == "__main__":
    main()
