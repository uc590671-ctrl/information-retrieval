<div align="center">
  <img src="src/app/icon.svg" width="80" alt="RAG 问答">
  <h1>DocRAG · RAG 问答</h1>
  <p><strong>Ask a question across your files. Open each citation to check the original passage.</strong></p>
  <p><a href="https://github.com/uc590671-ctrl/information-retrieval/releases/latest">Download for Mac</a> · <a href="#run-from-source">Run from source</a> · <a href="README.md">简体中文</a></p>
</div>

![The workspace showing an answer with two expanded citations from different files](docs/images/workspace.jpg)

A field manual says when the observation team leaves. The duty log says where to meet. Drop both into one knowledge base and ask for the time and place. Select **C1** or **C2** to see which file supports each part of the answer. For text-based PDFs, citations include page numbers when available.

DocRAG runs as a macOS app or as a local web app. SQLite stores the index and conversations on your machine. You can connect separate OpenAI-compatible services for embeddings and chat, or explore the workflow offline with the built-in mock providers.

## Try it on macOS

1. Download `DocRAG-0.1.0-macos-arm64.pkg` from [Releases](https://github.com/uc590671-ctrl/information-retrieval/releases/latest). The installer includes Node.js and requires **Apple silicon and macOS 14 or later**.
2. Install and open **RAG 问答** from Applications. The installer has no Apple Developer ID signature or notarization. macOS may block it. The release includes checksums and you can also build from source.
3. In **设置 → 模型与 API**, choose **Mock 演示** for both providers and save. To change the interface language, open **设置 → 通用与语言**.
4. Create a knowledge base, upload the [two sample files](docs/demo/), and wait for indexing. Ask **蓝湾观测队在哪里集合，什么时候出发？** in Hybrid mode to reproduce the screenshot.

The screenshots use fictional data. Mock mode uses deterministic vectors and quotes matching passages. For semantic retrieval and generated answers, configure your own Chat Completions and Embeddings endpoints. Rebuild indexes when you change embedding models or dimensions.

## Run from source

Use Node.js 24 or newer and npm.

```bash
git clone https://github.com/uc590671-ctrl/information-retrieval.git
cd information-retrieval
npm ci
npm run dev -- -H 127.0.0.1
```

Open [the workspace](http://127.0.0.1:3000). Configure providers in the app or use the [environment template](.env.example). This is a single-user app with no authentication. Keep it on loopback.

## Inspect the retrieval pipeline

- **Import** text-based PDFs, DOCX, TXT, and Markdown files up to 20 MB each by default. Scanned pages need OCR before import.
- **Choose how to search.** BM25 looks for exact terms, Dense compares vectors, and Hybrid combines both rankings with reciprocal rank fusion. HyDE generates a hypothetical passage to guide retrieval. Only passages from your files can be cited.
- **Check a miss.** Run the search debugger to inspect snippets, scores and per-source ranks before generating an answer. Adjust the number of results or enable query rewriting for follow-up questions.
- **Set a separate evidence budget for each mode.** The prompt builder removes repeated boundaries between overlapping passages from the same file and page range. The service checks citations against the active index before returning an answer.

![Evidence token budgets for BM25, Dense, Hybrid and HyDE](docs/images/budget.jpg)

In a [replay of 374 questions](运行结果报告.md) from a single document, the updated prompt and evidence compression reduced mean first-answer input from **4,671 to 3,756 tokens** with fixed Hybrid top-five rankings and a 4,000-token evidence budget. The same 333 questions retained a complete reference quote. This measures input length and evidence retention. Answer quality was outside the evaluation.

## Where data goes

The standalone app uses `~/Library/Application Support/RAG 问答/`. Source builds use `./data/` by default. API keys are stored in a local `.env` file. Remote providers receive content needed for their tasks, including document chunks, questions, relevant excerpts and sometimes recent messages. Review endpoints before importing sensitive materials. No model weights or credentials ship with the app.

## Development

Run `npm run typecheck`, `npm test`, `npm run build` and `npm run e2e` to check a change. On an Apple silicon Mac with Swift 6 command-line tools, run `npm run package:mac` and `npm run test:pkg` to build and test the installer.

See the [technical guide](docs/GUIDE.md), [retrieval evaluation](experiments/retrieval-eval-2026-12-19/report.md) and [algorithm notes](函数与算法规格.md) in Chinese. When [reporting an issue](https://github.com/uc590671-ctrl/information-retrieval/issues), include the version, operating system, retrieval mode and a sanitized example.

**License status** · The source is public. No open-source license has been selected for this release. Third-party components retain their respective licenses.
