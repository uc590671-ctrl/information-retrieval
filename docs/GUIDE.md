# RAG 问答 · 技术手册

[返回项目首页](../README.md) · [下载桌面版](https://github.com/uc590671-ctrl/information-retrieval/releases/latest)

一个可本地运行的单机文档检索与问答应用：上传 PDF / DOCX / TXT / Markdown 后，系统解析、按 token 切分、建立 BM25 关键词索引与向量索引；你可以用 `bm25`、`dense`、`hybrid`、`hyde` 四种模式检索，并在证据约束下生成带引用（可展开来源卡片）的回答。没有配置模型服务时，应用仍可打开并管理文档，但会明确提示“未配置模型服务”，**不会伪造问答**；另提供确定性 mock 演示模式用于离线走通全流程。

- [函数接口与算法规格](../函数与算法规格.md) · [函数方程与手算示例](../函数方程.md)
- [运行结果报告](../运行结果报告.md) · [检索排名评测](../experiments/retrieval-eval-2026-12-19/report.md)
- 验收对照与已知偏差：[`docs/ACCEPTANCE.md`](./ACCEPTANCE.md)

---

## 1. 功能清单

| 模块 | 已实现内容 |
|---|---|
| 文档管理 | 创建/列出知识库；上传单文件或多文件（UI 批量上传会顺序调用 API）；文档列表（默认最多 500 条）、处理状态与阶段、失败原因；失败重试；重建索引；幂等删除（`deleting` 可重试删除）；内容/幂等键去重（含**并发上传**：写文件后在事务内二次检查，命中既有则复用并删除本次文件） |
| 解析与切分 | PDF（文本层，保留页码）、DOCX（段落/标题/表格可读文本）、TXT、Markdown；UTF-8 安全解码；空白规范化；按标题/段落/句子/超长句 token 窗口切分；800 tokens 上限、100 tokens overlap；`pageStart/pageEnd` 页码范围；按 manifest 稳定生成 chunk ID |
| 4 种检索模式 | `bm25`（自实现 Okapi BM25）、`dense`（精确 cosine 扫描）、`hybrid`（BM25 + dense，RRF 融合）、`hyde`（假设文档 dense + 真实 query BM25，RRF 融合）；Search API 可只看检索结果、返回来源归因与分数 |
| Query rewrite | 可选开关；读取最近 6 条历史（受 1500 token 预算约束）；LLM 输出结构化 JSON；保守语义校验；空/超时/失败/校验不通过都回退原问题并标记降级 |
| HyDE | 改写后的 query → LLM 生成假设文档 → 假设文档做 dense、真实 query 做 BM25 → RRF；假设文档只用于召回，不进入证据/引用；生成失败回退 hybrid |
| RAG 与引用 | 按预算选择完整片段，省略已在同一文档、同页码范围展示的重复首尾。模型按本轮证据编号回答。服务端验证引用、长度和文档有效性，格式与引用各最多修复一次。引用卡片从活动原文提取不超过 320 个码点的摘录。 |
| 索引版本 | 每个文档的索引按 manifest 版本化（`building → active → retired`）；重建先建新版本、成功后原子切换；失败保留旧 active；旧版本在切换前仍可查；重建后清理旧版本 |
| 删除与恢复 | 删除先置 `deleting`（立即从检索/引用/统计排除；文档列表短暂显示 `deleting` 供 UI 反馈/轮询）→ 取消 job → 清理 FTS/BM25/向量/chunks/版本/原文件 → 删除记录；部分失败保留 `deleting` 可重试（UI 的按钮变为“重试删除”）；启动时恢复 running job/processing 文档、清理 building/retired、继续 deleting |
| 错误与状态 | 稳定错误码 + 中文可读说明 + `retryable` + `requestId`；统一 `{ error: { code, message, retryable, requestId } }` envelope；请求/响应 Zod 校验；`x-request-id` 响应头 |
| 可观测性 | 结构化日志（`LOG_LEVEL`，不记录密钥/完整正文/prompt）；`requestId` 贯穿 API → 上传/重试/重建 → `jobs.request_id` → worker/索引/文档服务日志（provider HTTP 与 retrieval combine 日志仍缺，见 §11）；检索追踪 `retrieval_traces`（只存 query 哈希、来源排名、RRF 参数、模型信息、引用 chunk ID）；`GET /api/retrieval-traces/:id` |
| 用户界面 | 单页工作台：知识库导航/创建、批量上传（拖拽/多选）、文档状态轮询、失败重试/重建索引/删除（`deleting` 时可“重试删除”）、会话列表与新建/删除当前会话、聊天区、引用展开卡片、检索设置（模式、topK、rewrite、allowBm25Fallback）、侧栏「设置」→「模型与 API」弹窗（填写 LLM/Embedding 的 Base URL、API Key、模型名，保存后立即生效）、Mock/未配置状态提示、`+` 组合降级原因的逐段中文展示、加载/空/错误状态、响应式布局 |
| mock 演示 | 确定性哈希 embedding、基于 evidence 摘录的确定性 mock LLM；`isMock()` 可在 `/api/status` 与响应 `mockMode` 中看到；UI 在每个页面顶部显示 mock 状态提示 |

> 不在 MVP 范围：OCR、reranker 模型、流式输出、跨 chunk 合并、多进程/分布式 worker、知识库删除/改名、多用户认证、跨会话记忆、网页抓取等。详见 [§11 已知限制](#11-已实现-vs-未实现已知限制)。

---

## 2. 技术栈与关键设计

| 项 | 选型 / 设计 |
|---|---|
| 应用框架 | Next.js 16.5.3（App Router）+ TypeScript 5.9 + React 19；单体应用，API 使用 Next.js Route Handlers，无独立后端 |
| 关系数据 | Node.js 内置 `node:sqlite`（`DatabaseSync`，WAL 模式，`foreign_keys=ON`）；无 better-sqlite3 等原生编译依赖 |
| BM25 | **自实现 Okapi BM25**；FTS5 只用于取“命中任一 query 词项的候选 chunk”，不采用 FTS5 的 `bm25()`/`rank` 负值；词频、docLen、df、N、avgdl 来自 `bm25_postings` / `bm25_docs` 与 active 版本 |
| 中文分词 | `Intl.Segmenter(locale, { granularity: "word" })`（ICU 词典分词）+ NFKC + 拉丁小写 + 可配置停用词；不是按空格切词 |
| 向量检索 | 自定义 `VectorStore` 接口 + SQLite 持久化的 **精确 cosine 扫描**（Float32 BLOB 存储，Float64 计算，`[-1,1]` 直接作为相关度，不做 `1-distance`） |
| Tokenizer | `gpt-tokenizer` 的 `o200k_base`（`countTokens` / `encode`）；chunk 上限、overlap、历史预算、证据预算都用同一真实 token 计量 |
| 文件解析 | `pdf-parse` v2（PDF 文本层/逐页页码）、`mammoth` → HTML → `cheerio`（DOCX 段落/标题/表格/列表转可读文本）、TXT/Markdown 纯文本安全解码（UTF-8/BOM、UTF-16LE、GB18030 回退） |
| 校验 | `zod`（请求 schema + 响应类型推导）；`src/lib/config/limits.ts` 统一前后端范围 |
| 异步索引 | 进程内 worker（`setInterval` 轮询 `WORKER_POLL_MS`，`unref` 不阻塞退出）+ `jobs` 表状态；`jobs.request_id` 记录发起上传/重试/重建的请求（旧库由 `db.ensureMigrations` 自动 `ALTER TABLE` 补列）；重启时恢复 `running→queued`、`processing→queued`，清理 `building`/`retired`，继续清理 `deleting` |
| 错误约定 | 业务层抛 `AppError`（`code`/`message`/`retryable`/`httpStatus`）；API 层 `runRoute` 统一转 error envelope 并记录 `requestId`；纯算法层尽量纯函数，外部 I/O 有超时/有限重试 |
| 索引版本 | `document_index_versions` 表 + manifest 哈希；`building → active → retired`；单文档唯一 active 版本（部分唯一索引保证）；激活事务内同时写 chunks/vectors/BM25/FTS 并校验数量一致 |
| 安全 | 上传大小/扩展名/真实字节签名校验；服务端生成存储文件名（`uploads/<docId>_<sha256(file)[:24]><ext>`，`0600`，`wx`）；文档内容始终作为不可信引用材料包裹并声明；回答只以文本渲染（无 `dangerouslySetInnerHTML`）；日志不写 key/完整正文 |

核心数据流：

```text
上传 → validateUpload → 写原文件 → documents(queued)+jobs(index,queued)
     → worker: parsing → chunking → embedding → indexing(事务) → activating → completed
检索 → [可选 rewrite] → retrieve(mode) → 过滤去重 → 记录 trace
聊天 → 校验/建会话 → 存 user 消息 → 历史/rewrite → retrieve → 过滤去重 → evidence 预算
     → 结构化生成（最多格式修复一次）→ 引用校验（最多引用修复一次）→ 存 assistant 消息
```

---

## 3. 环境要求

如果使用 [macOS 安装包](#macos-桌面版)，只需 Apple 芯片 Mac 和 macOS 14 或更高版本。以下是从源码运行的要求。

- **Node.js 24+**（需要内置 `node:sqlite`；开发与验证环境为 **Node 26.5.0**，npm 11.17.0）。低于 24 的 Node 不保证 `node:sqlite` 可用，本项目未做兼容层。
- npm（项目使用 `package-lock.json`；未使用 pnpm/yarn）。
- 现代浏览器（本地开发使用 `http://127.0.0.1:3000`）。
- 真实模型模式需要可访问的 OpenAI 兼容 Chat Completions 与 Embeddings 服务；离线演示用 mock 模式即可，不联网。

操作系统：macOS / Linux 等能运行 Node 24+ 与 `node:sqlite` 的环境；Windows 未验证。

---

## 4. 快速开始

### 4.1 安装

```bash
npm install
cp .env.example .env
```

`.env` 已在 `.gitignore` 中，不要把真实密钥提交到仓库。

应用启动后，也可以点击侧栏的「设置」→「模型与 API」，在弹窗中分别填写 LLM 与 Embedding 的 Base URL、API Key 和模型名。保存会写回本机 `.env` 并立即生效，无需重启；手动修改 `.env` 后仍需重启应用。

### 4.2 选择运行模式

#### A. 真实模型（OpenAI 兼容 provider）

`.env` 中配置 LLM 与 Embedding（可以指向不同的 endpoint、模型名和 key）：

```dotenv
# LLM（Chat Completions）
LLM_PROVIDER=openai-compatible
LLM_BASE_URL=https://api.openai.com/v1
LLM_API_KEY=sk-你的LLM密钥
LLM_MODEL=gpt-4o-mini

# Embedding（Embeddings）
EMBEDDING_PROVIDER=openai-compatible
EMBEDDING_BASE_URL=https://api.openai.com/v1
EMBEDDING_API_KEY=sk-你的Embedding密钥
EMBEDDING_MODEL=text-embedding-3-small
# 可选：厂商支持时显式指定输出维度；不填则用模型默认维度
# EMBEDDING_DIMENSIONS=1536
```

说明：

- 只有同时提供 `*_API_KEY` 与 `*_MODEL` 才算配置完成（`*_PROVIDER=openai-compatible` 却缺 key 或 model 时，状态显示为未配置）。
- 兼容回退：`LLM_API_KEY`/`EMBEDDING_API_KEY` 为空时回退 `OPENAI_API_KEY`；`LLM_BASE_URL`/`EMBEDDING_BASE_URL` 为空时回退 `OPENAI_BASE_URL`；都没有则默认 `https://api.openai.com/v1`。
- 若服务商支持 `response_format: {type:"json_object"}`，本应用会在需要 JSON 的 LLM 调用中启用；不支持该参数的服务商可能返回 4xx（当前未做自动降级）。
- 更换 `EMBEDDING_MODEL`、维度或 embedding endpoint 对应的模型后，**已有索引不会自动迁移**：Dense/Hybrid/HyDE 会报 `INDEX_MODEL_MISMATCH`，需要对文档执行“重建索引”（或删除后重新上传）。详见 [§7](#7-检索模式语义与降级)。
- 真实模型端到端未在本次交付环境中验证（没有真实 API key）；已验证的是请求构造/响应解析的单元测试与 mock/本地流程。请不要把 mock 或未配置路径的结果当成真实模型能力。

#### B. mock 演示模式（离线、确定性）

复制 `.env.example` 后修改为：

```dotenv
LLM_PROVIDER=mock
EMBEDDING_PROVIDER=mock
LLM_MODEL=mock-demo-llm-v1
EMBEDDING_MODEL=mock-hash-embedding-v1
MOCK_EMBEDDING_DIMENSIONS=384
```

（`LLM_MODEL`/`EMBEDDING_MODEL` 留空时会分别回落到 `mock-demo-llm-v1` / `mock-hash-embedding-v1`；建议显式写成 mock 名称，避免 UI 仍显示真实模型名造成误解。）

**mock 的局限（请务必知悉）**：

- 向量是**确定性哈希占位实现**（词项/汉字二元组哈希到固定维度后 L2 归一化），不是语义 embedding；检索效果只用于验证流程，不代表真实语义召回质量。
- LLM 输出是**确定性占位**：rewrite 回显问题；HyDE 输出固定模板的“假设性说明”；answer/repair 从证据开头摘录 1–2 句并附带证据中的 citationId，不进行真实推理；若问题词项与 evidence 无词项交集，会返回“当前资料中未找到相关内容。”的确定性守卫结果。
- `mockMode=true` 会出现在 `/api/status`、Search/Chat 响应中；UI 顶部有 mock 状态提示。mock 仅用于离线演示与流程验证，**不代表真实模型能力**。

### 4.3 启动

#### macOS 桌面版

**独立安装版**（Apple 芯片，macOS 14 及以上）

双击从 [GitHub Releases](https://github.com/uc590671-ctrl/information-retrieval/releases/latest) 下载的 `.pkg`，或自行构建的 `out/RAG 问答-0.1.0-arm64.pkg`，按系统提示安装，然后从「应用程序」打开「RAG 问答」。应用内置 Node.js，无需启动终端或保留源代码。当前安装包用于本地安装，未使用 Apple Developer ID 签名或公证。

- 默认会在 `~/Library/Application Support/RAG 问答/` 下保存知识库、文档、聊天记录和配置。应用升级时会保留这些资料。
- 在「设置」→「模型与 API」中配置 LLM 和 Embedding。离线体验时可将两项都设为「Mock 演示」。安装包不包含 API 密钥、用户资料或模型权重，真实问答需要可用的模型服务。
- 要继续使用原项目，在菜单栏选择「资料库」→「使用已有项目…」，选中包含 `package.json` 的原项目目录。应用会记住选择并直接读写其中的 `.env` 和 `DATA_DIR`，请保留原目录。选择「切回独立资料库」即可返回默认位置。

在装有 Swift 6 命令行工具和项目依赖的 Apple 芯片 Mac 上执行 `npm run package:mac` 可重新生成安装包。首次构建会从 Node.js 官网下载并校验 arm64 运行时。运行 `npm run test:pkg` 可将安装包解到临时目录，使用包内运行时检查首次启动、文档处理、检索、模拟问答和重启持久化。

**开发版**（与源码目录共用资料）

直接双击 `out/RAG 问答.app`。开发版沿用打包时项目目录里的 `.env` 和 `DATA_DIR`（默认 `data/`）。请保留该目录和本机 Node.js 24+。若系统询问能否访问桌面，请允许应用读取这里的项目。页面外观等浏览器本地偏好在桌面窗口里单独保存。

应用会检查是否已有使用同一数据库的本地问答服务。有则复用，否则启动内置的生产版本，仅监听 `127.0.0.1`，优先使用端口 `37681`。关窗或按 ⌘Q 只关闭应用自己启动的服务。外部模型服务仍按原来的方式运行。开发时请先退出桌面版，再启动 `npm run dev`，避免两个索引任务进程同时操作同一数据库。

更新源码或移动项目后，在 Mac 上用 `npm run build:mac` 重新打包，将生成的 `out/RAG 问答.app` 替换旧版。构建需要 Xcode 命令行工具（Swift 6）和已安装的项目依赖。运行 `npm run test:mac` 可用临时知识库和模拟模型检查打包结果。打包不包含密钥、用户数据或模型权重。

#### 浏览器版

```bash
npm run dev -- -H 127.0.0.1
# 打开 http://127.0.0.1:3000
```

首次启动会按需创建 `DATA_DIR`（默认 `./data`）、`data/app.db` 与 `data/uploads/`；worker 随首次 API 请求（或 `instrumentation.ts` 启动钩子）启动。

生产构建：

```bash
npm run build
npm run start -- -H 127.0.0.1
```

> 端口占用时可用 `npm run dev -- -H 127.0.0.1 -p 3001`。系统无用户认证，请仅监听本机回环地址。

### 4.4 五分钟体验流程

1. 打开 `http://127.0.0.1:3000`，创建一个知识库（例如“产品文档”）。
2. 上传一个 `.txt` / `.md` / `.pdf` / `.docx` 文件；文档先显示 `queued`，轮询到 `processing`（parsing → chunking → embedding → indexing → activating）再到 `completed`。
3. 在检索设置中选择 `bm25`/`dense`/`hybrid`/`hyde`，可调整 `topK`、`rewrite` 开关、`allowBm25Fallback`。
4. 提问（例如文档中确实存在的事实）。回答下方展开引用卡片可看到文件名、页码（可得时）与原文 `quote`；`hybrid`/`hyde` 的结果在 Search API/追踪中可看到来源排名与融合分。
5. 点击“重建索引”验证版本切换；删除文档后再次检索，结果不再包含该文档。
6. （可选）调用 `GET /api/status` 确认 `models`、`mockMode` 与参数范围。

---

## 5. 环境变量

全部默认值/范围来自 `src/lib/config/index.ts` 与 `src/lib/config/limits.ts`（`.env.example` 与之对应）。**非法值会让配置加载直接抛 `INVALID_CONFIG`（HTTP 500），不会静默使用半截参数**；手动修改 `.env` 后需重启进程。运行中可在页面侧栏「设置」→「模型与 API」填写并保存（立即生效并写回 `.env`）。布尔值接受 `true/false/1/0/yes/no/on/off`（大小写不敏感）。

### 5.1 数据与上传

| 变量 | 默认 | 取值范围 / 说明 |
|---|---:|---|
| `DATA_DIR` | `./data` | 数据根目录（相对当前工作目录解析；建议绝对路径）。其下为 `app.db`（含 `-wal`/`-shm`）与 `uploads/`。服务端配置，前端不可传路径 |
| `MAX_UPLOAD_MB` | `20` | 1–200（整数/小数均可，换算后向下取整并再与 200 MiB 上限取小）。服务端按请求实际字节数校验 |
| `WORKER_POLL_MS` | `800` | 50–60000，整数。后台 worker 轮询 queued job 间隔（ms） |

### 5.2 切分（单位为 `gpt-tokenizer` `o200k_base` 的真实 token）

| 变量 | 默认 | 取值范围 / 说明 |
|---|---:|---|
| `CHUNK_MAX_TOKENS` | `800` | 100–4000，整数。chunk 最大 token 数 |
| `CHUNK_OVERLAP_TOKENS` | `100` | 0–`CHUNK_MAX_TOKENS-1` 的整数，且必须 `≤ floor(CHUNK_MAX_TOKENS × 0.5)`；否则启动报配置错误 |

### 5.3 检索与融合

| 变量 | 默认 | 取值范围 / 说明 |
|---|---:|---|
| `RETRIEVAL_DEFAULT_TOP_K` | `5` | 1–20，整数；请求未传 `topK` 时使用 |
| `RETRIEVAL_MAX_TOP_K` | `20` | 不小于 `RETRIEVAL_DEFAULT_TOP_K`、≤20；请求 `topK` 的硬上限 |
| `RETRIEVAL_CANDIDATE_K` | `20` | 1–100，整数；单路预取候选数（请求实际使用 `max(RETRIEVAL_CANDIDATE_K, topK)`）。若显式配置小于 `RETRIEVAL_MAX_TOP_K`，加载时仅产生 warning |
| `BM25_K1` | `1.2` | 0–5 |
| `BM25_B` | `0.75` | 0–1 |
| `BM25_STOPWORDS_ENABLED` | `true` | 是否启用内置中英文停用词表；索引与查询使用同一开关。该开关会进入 manifest 的 `bm25TokenizerVersion`（后缀 `;stopwords=on\|off`），切换后旧索引不再被视为最新 → 执行“重建索引”即可，不会返回 `alreadyUpToDate` |
| `RRF_K` | `60` | 1–1000，整数；`rrfScore = Σ weight_s / (k + rank_s)` |
| `RRF_WEIGHT_BM25` | `1.0` | 0–10；Hybrid/HyDE 中 BM25 路权重 |
| `RRF_WEIGHT_DENSE` | `1.0` | 0–10；Hybrid 的 dense 路 / HyDE 的 `hyde_dense` 路权重。与 `RRF_WEIGHT_BM25` 不能同时为 0 |
| `MIN_DENSE_SCORE` | 空（关闭） | 留空=不启用阈值；否则为 `[-1,1]` 的 cosine 相关度下限，保留 `score >= 阈值` 的结果（仅 dense 路，含 HyDE 的 `hyde_dense` 路；不作用于 BM25/RRF 融合分） |
| `RETRIEVAL_CACHE_TTL_SECONDS` | `180` | 进程内查询缓存的有效秒数，范围 0–3,600。设为 0 关闭。仅复用查询向量、通过校验的改写与 HyDE 扩写 |
| `RETRIEVAL_TRACES_ENABLED` | `true` | 是否写入 `retrieval_traces` 并在 Search/Chat 响应返回 `traceId`（关闭后 `traceId=null`） |

### 5.4 对话 / rewrite / 证据预算

| 变量 | 默认 | 取值范围 / 说明 |
|---|---:|---|
| `REWRITE_HISTORY_MESSAGES` | `6` | 0–20，整数；最多选取的历史消息条数（消息条，不是“轮”） |
| `REWRITE_HISTORY_TOKEN_BUDGET` | `1500` | 100–8000，整数。先选最近的有效消息，整理首尾不完整的对话后可能为空 |
| `EVIDENCE_TOKEN_BUDGET` | `6000` | 200–32000，整数。按压缩前的证据正文计算，系统指令、来源字段、历史与问题另计 |
| `BM25_EVIDENCE_TOKEN_BUDGET`、`DENSE_EVIDENCE_TOKEN_BUDGET`、`HYBRID_EVIDENCE_TOKEN_BUDGET`、`HYDE_EVIDENCE_TOKEN_BUDGET` | 继承全局预算 | 各模式可独立设置，范围 200–32000 |
| `REWRITE_MAX_OUTPUT_TOKENS` / `HYDE_MAX_OUTPUT_TOKENS` | `300` / `400` | 分别限制查询改写和 HyDE 的模型输出，各为 64–2000 |
| `LLM_MAX_OUTPUT_TOKENS` | `1200` | 128–8000，整数；作为 Chat Completions 的 `max_tokens` 上限（同时用作回答生成的 `maxTokens`） |
| `LLM_TEMPERATURE` | `0.1` | 0–2；rewrite/HyDE/answer 调用使用的温度（Provider 可透传） |

### 5.5 Provider（LLM 与 Embedding 可分别配置）

| 变量 | 默认 | 取值范围 / 说明 |
|---|---|---|
| `LLM_PROVIDER` | 未设置时自动推断 | `openai-compatible` \| `mock` \| `none`（亦接受 `openai`/`compatible`/`off` 等别名）。未设置时：同时有 API key 与 model → `openai-compatible`；否则 `none`。显式设置 `openai-compatible` 但缺 key/model 时**有效 provider 为 `none`** 并给出 warning |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | 未设置时回退 `OPENAI_BASE_URL`。**非 mock 时必须是合法 `http://`/`https://` URL**（尾部斜杠会去掉）；非法（如 `not a url`、`ftp://…`）→ 启动/加载配置即 `INVALID_CONFIG`（500），不会等到调用 provider 才失败。mock provider 不校验（内部 `mock://local`） |
| `LLM_API_KEY` | 空 | 未设置时回退 `OPENAI_API_KEY`；不得提交真实密钥 |
| `LLM_MODEL` | 空 | 真实模式必填；mock 时留空回落 `mock-demo-llm-v1` |
| `LLM_TIMEOUT_MS` | `60000` | 1000–600000，整数 |
| `LLM_MAX_RETRIES` | `2` | 0–8，整数；可重试错误（超时/429/5xx 等）的有限指数退避 + 抖动重试次数 |
| `EMBEDDING_PROVIDER` | 未设置时自动推断 | 同 `LLM_PROVIDER` 语义，独立配置 |
| `EMBEDDING_BASE_URL` | `https://api.openai.com/v1` | 未设置时回退 `OPENAI_BASE_URL`。同 `LLM_BASE_URL`：非 mock 必须是合法 `http(s)` URL（去掉尾斜杠），否则 `INVALID_CONFIG` |
| `EMBEDDING_API_KEY` | 空 | 未设置时回退 `OPENAI_API_KEY` |
| `EMBEDDING_MODEL` | 空 | 真实模式必填；mock 时留空回落 `mock-hash-embedding-v1` |
| `EMBEDDING_DIMENSIONS` | 空 | 1–8192 的整数；可选，厂商支持时指定输出维度。**一旦修改会影响兼容性判定，需要重建索引**。mock 模式下若设置则优先于 `MOCK_EMBEDDING_DIMENSIONS` |
| `EMBEDDING_BATCH_SIZE` | `32` | 1–128，整数；embedding 批大小。批过大（413/400 或匹配“批量过大/too large”等）会递归对半拆批，最小到 1 条 |
| `EMBEDDING_CONCURRENCY` | `2` | 1–8，整数；同时进行的 embedding 批数上限 |
| `EMBEDDING_TIMEOUT_MS` | `30000` | 1000–600000，整数 |
| `EMBEDDING_MAX_RETRIES` | `3` | 0–8，整数 |
| `OPENAI_API_KEY` | 空 | 仅作 `LLM_API_KEY` / `EMBEDDING_API_KEY` 的回退（两者各自未设置时才回退） |
| `OPENAI_BASE_URL` | 空 | 仅作 `LLM_BASE_URL` / `EMBEDDING_BASE_URL` 的回退 |
| `MOCK_EMBEDDING_DIMENSIONS` | `384` | 8–4096，整数；`EMBEDDING_PROVIDER=mock` 且未设置 `EMBEDDING_DIMENSIONS` 时的向量维度 |

### 5.6 日志

| 变量 | 默认 | 取值范围 / 说明 |
|---|---|---|
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error`。日志为 JSON 行，不记录 API key、完整 prompt、上传正文或完整聊天历史 |

### 5.7 未配置模型时的行为

- `/api/status` 的 `models.llm.configured` / `models.embedding.configured` 为 `false`，`models.warnings` 给出“尚未配置 LLM 服务…”/“尚未配置 Embedding 服务…”；UI 顶部显示未配置提示。
- 仍可创建知识库、查看文档列表、删除文档；**上传后索引会失败**并标记为 `failed`（`error.code=MODEL_NOT_CONFIGURED`），重试按钮可用（配置后重试）。
- `bm25` 检索本身不需要模型（但需要有成功建立的索引）；`dense`/`hybrid`/`hyde` 会在需要 embedding 或 LLM 时返回 `MODEL_NOT_CONFIGURED`（HTTP 503）；`hyde` 未配置 LLM 时**直接报错，不回退 hybrid**（这是显式规则，避免把“未配置”伪装成降级成功）。
- `chat` 无检索命中时返回固定文案“当前资料中未找到相关内容。”，不调用 LLM；有命中但未配置 LLM 时返回 `MODEL_NOT_CONFIGURED`，不会伪造回答。
- mock 是显式的 `LLM_PROVIDER=mock` / `EMBEDDING_PROVIDER=mock`，不是“未配置时的默认伪装”。

---

## 6. 数据目录、上传文件与删除行为

### 6.1 数据目录

```text
$DATA_DIR/
├── app.db              # SQLite（knowledge_bases/documents/chunks/vectors/bm25_*/jobs/messages/...）
├── app.db-wal          # WAL（运行中可能存在）
├── app.db-shm
└── uploads/
    └── <docId>_<sha256(file)[:24]><ext>   # 原文件，0600，服务端生成
```

- 上传文件**只保存在 `DATA_DIR/uploads/`**；存储名由服务端生成：`<documentId>_<fileHash 前 24 位十六进制><扩展名>`，用 `flag: "wx"` 独占创建、模式 `0600`。客户端提供的 MIME/文件名只用于展示与候选类型，**不用于磁盘路径**；展示文件名经清洗（去路径分隔符/控制字符/过长截断）。
- 数据库与向量/BM25 数据也在 `DATA_DIR/app.db`，无外部向量库、无额外目录。当前索引 chunk 的原文件支持 `pdf/docx/txt/md/markdown` 扩展名，实际类型还会用文件签名/解析器识别。
- 知识库/文档/会话均可通过 API 操作；**没有**独立于业务的“一键清空”API。

### 6.2 清空全部数据

先停止应用，再删除数据目录（`data/` 已在 `.gitignore` 中）：

```bash
# 确认 DATA_DIR 指向你要删的目录后再执行
rm -rf ./data
# 或者仅清数据库与上传文件：
rm -rf ./data/app.db ./data/app.db-wal ./data/app.db-shm ./data/uploads
```

重启后会重新创建空 schema 与 `uploads/`。也可以把 `DATA_DIR` 指向一个全新的目录。**请先停进程再删**，避免正在写入的 SQLite/WAL 留下损坏文件。

### 6.3 删除文档（`DELETE /api/documents/:id`）

顺序（`deletionService.deleteDocument`）：

1. 文档存在则把 `status` 原子置为 `deleting` → **所有检索/引用/统计立即把它排除**（`vectors`、`bm25`、`chunk` 查询都 JOIN `documents.status='completed'` 与 active 版本；`chunkCount` 只统计 completed）。**文档列表仍会短暂显示 `deleting` 状态**，供 UI 反馈/轮询（列表需要展示“清理中”）；删除完成后记录移除。
2. 取消该文档所有 `queued`/`running` job（`cancelled`）；正在运行的 worker 在下一个阶段检查点（`assertJobStillValid`）或激活事务内发现状态/attempt 变化后中止，不再写入。
3. 在一个事务内清理该文档**全部索引版本**关联数据：`chunk_fts`、`bm25_postings`、`bm25_docs`、`vectors`、`chunks`、`document_index_versions`。
4. 删除原文件（仅当路径被校验位于 `DATA_DIR/uploads/` 内；否则拒绝并记录日志）。
5. 删除 `documents` 记录。

其他语义：

- **幂等**：文档不存在（或已删完）时返回 `{ documentId, deleted: false }`；重复删除不报错。并发两次 `DELETE` 可能都返回 `deleted:true`（清理本身幂等、结果正确；属可接受的幂等语义）。
- **部分失败**：若中途失败，文档保持 `deleting`，返回 `INTERNAL_ERROR`（`retryable: true`）并提示重试；再次调用 `DELETE` 或重启（worker 启动恢复 `cleanupDeletingDocuments`）会继续清理。`deleting` 文档仍会短暂出现在文档列表中（`status: "deleting"`），但**立即从检索、引用与统计中排除**；清理成功即删除记录。UI 对 `deleting` 文档的按钮变为「重试删除」（可清理卡住的 deleting），删除失败提示也可直接重试。
- **会话历史中的旧引用不随之改写**：`messages.citations_json` 是回答生成时的快照（`citationId`、`chunkId`、文件名、页码、`quote`）。删除文档后，**新检索/新回答**不会命中该文档；但会话里旧 assistant 消息的 `quote`/文件名仍按历史原样显示（不会变成“引用失效”占位，也不会重新指向新 chunk）。这是有意保留的历史事实，不是孤儿向量。
- 删除**不**清理会话（`conversations`/`messages`），也不清理检索追踪（trace 只持有 chunk ID 哈希与排名；`citationChunkIds` 可能指向已删除 chunk，属于历史记录）。
- 删除后可在文档列表点“删除”；`deleting` 状态或删除失败时显示「重试删除」（幂等）；UI 对失败会给出错误提示；不会出现“删了还能被检索”的窗口（`deleting` 查询过滤）。

---

## 7. 检索模式语义与降级

> 公式、手算示例、来源字段与 tie-break 的严格定义见 [`函数方程.md`](../函数方程.md) §4–§7。这里给出可操作层面的语义。

### 7.1 四种模式

| 模式 | 做什么 | 返回 `source` | `queryUsed` |
|---|---|---|---|
| `bm25` | 同一分词器切 query → 保序去重 → FTS5 取候选 → 自实现 Okapi BM25 打分 → 取 topK | `bm25` | 原问题，或 rewrite 后的 query（若启用且成功） |
| `dense` | `embedQuery(query)` → 与知识库 active 向量精确 cosine → 可选 `MIN_DENSE_SCORE` 过滤 → 取 topK | `dense` | 同上（dense 用改写后的 query） |
| `hybrid` | **并行** BM25(query) 与 Dense(query)（各预取 `max(candidateK, topK)` 条）→ 按 chunkId 取各自最高排名 → RRF → 截 topK | `hybrid`（两路成功）；降级时为 `bm25` 或 `dense` | 同上 |
| `hyde` | 可选 rewrite 之后：LLM 生成假设文档 → **并行** Dense(假设文档, `hyde_dense`) 与 BM25(真实 query) → RRF → 截 topK；假设文档只作向量查询、**绝不进入 hits/evidence** | `hybrid`（两路成功）；降级时为 `bm25` 或 `hyde_dense` | 同上（始终是真实检索 query，不是假设文档） |

- 所有模式返回 `{ mode, queryUsed, hits, degraded, degradationReason? }`；`SearchResponse` 还包含 `rewrite`、`traceId`、`mockMode`。
- `hybrid` / `hyde` 两路都成功时：融合分 `rrfScore(d)=Σ_s w_s/(k+rank_s(d))`，`k=RRF_K`（默认 60），`w_bm25=RRF_WEIGHT_BM25`；Hybrid 的 dense 路权重 `RRF_WEIGHT_DENSE`，HyDE 的 `hyde_dense` 路同样用 `RRF_WEIGHT_DENSE`。每个 chunk 只保留一条 hit，`source='hybrid'`，`sourceRanks`/`sourceScores` 记录两路原始排名与原始分数（BM25 分、cosine 分）。
- `topK`：最终返回条数（默认 5，最大 20）。`candidateK`：单路预取池（默认 20，最大 100；实际 `max(config.candidateK, topK)`）。Hybrid/HyDE 单路先取 `max(candidateK, topK)` 条再融合；单路降级时截到 `topK` 并重排 rank。
- `MIN_DENSE_SCORE` 不作用于 BM25/RRF 融合分；阈值过滤在 dense 路内、排序前进行（保留 `>= MIN_DENSE_SCORE`）。
- Tie-break（所有模式统一）：`score` 降序 → `documentId` 升序 → `chunkIndex` 升序 → `chunkId` 升序（最后一项仅在极端相同时兜底）。`rank` 从 1 连续编号。
- 空/纯空白 query：校验层（API）返回 `INVALID_REQUEST`；算法层（`retrieve` 等）统一返回空 `hits`、`degraded=false`，不调用 provider。全停用词 query 的 BM25 返回 `[]`、`degraded=false`。
- 查询无命中不是错误：`hits=[]`、`degraded=false`；Search 返回空列表，Chat 无命中时返回固定“当前资料中未找到相关内容。”。
- 每个候选在最终命中前会再次校验“active 版本 + `documents.status='completed'` + 当前知识库”；已删除/已退役的 chunk 会被跳过。

### 7.2 Query rewrite

顺序：**先 rewrite，再检索**（HyDE 则在 rewrite 之后生成假设文档）。只有 `rewriteEnabled=true` 时才会调用 LLM：

1. 读取历史：Chat 读取本请求开始前该会话的 `status='ok'` 消息；Search 会在传入 `conversationId` 时读取该会话历史（须属于本知识库，否则 `CONVERSATION_NOT_FOUND`）。
2. 历史选择（`selectRecentHistory`）：仅 user/assistant、非空白（并过滤非 `ok` 消息）→ 从最新往前取，最多 `REWRITE_HISTORY_MESSAGES`（默认 6）条且总 token ≤ `REWRITE_HISTORY_TOKEN_BUDGET`（默认 1500）；**至少保留最新 1 条**（即使单条超预算）；最后保证以 user 开头、去掉末尾孤立 user。
3. 无有效历史或当前知识库没有活动片段时，沿用原问题，跳过改写。
4. 有历史但 LLM 未配置 → 不调用，回退原问题；`degraded=true`，原因 `QUERY_REWRITE_MODEL_NOT_CONFIGURED`。
5. 调用 LLM 输出严格 JSON：`{ "rewrittenQuery": string, "shouldUseHistory": boolean, "rationale"?: string }`（解析容错：去围栏、取首个平衡 JSON 对象）。`rationale` 仅内部使用，不向用户展示。
6. `validateRewrite` 保守校验（不通过就回退原问题）：非空；长度 ≤ `min(600, SEARCH_LIMITS.queryMaxChars)`；单段（不含换行），不含列表/答案段落/代码块/标题标记；保留原问题中**所有否定词、明确比较条件、引号内实体、长度≥2 的拉丁词/型号、数字/日期 token**（按此顺序检查，先命中者即回退原因；英文否定/比较词本身也是拉丁词，所以否定/比较先判；英文功能词同样按“拉丁词”要求保留）；改写等于原问题视为合法；任何不确定一律回退。
7. 失败/超时/空输出/解析失败/校验失败 → 回退原问题；`degraded=true`，原因 `QUERY_REWRITE_FALLBACK_ORIGINAL`（校验失败时 `RewriteInfo.reason` 也可见）；不阻断检索。
8. 改写成功且与原问题不同 → `queryUsed=改写结果`，`rewritten=true`，`degraded=false`；`rewrite` 字段为 `{requested, applied, originalQuery, reason?}`。若改写等于原问题 → `applied=false`、不降级。

`Query rewrite` 与 `HyDE` 的先后（`searchService` / `chatService` 先 `prepareRetrievalQuery`，再把 `prepared.queryUsed` 交给 `retrieve`）：

```text
question → (rewriteEnabled? selectHistory → rewrite → validate → queryUsed=R) → retrieve(R)
HyDE: R → LLM 假设文档 H → 并行[ Dense(H), BM25(R) ] → RRF
```

**HyDE 的 BM25 使用实际检索问题 `R`，Dense 使用假设文档 `H`。** 假设文档仅用于向量召回。空库或没有可用向量服务时跳过扩写，未配置 LLM 的非空 HyDE 请求仍返回 `MODEL_NOT_CONFIGURED`。

Search 和 Chat 在同一运行实例内按配置、知识库、任务和输入复用查询变换。改写还会匹配本轮选中的历史。每次检索重新读取活动索引并排序。日志 `cacheHits` 记录本次复用的任务名，具体条件见[函数规格第 5 节](../函数与算法规格.md)。

> 注意：`shouldUseHistory` 只作为模型结构化输出被解析与校验，当前实现不据此额外调整历史/查询（历史选择已在调用前完成）。

### 7.3 降级原因码

`degraded=true` 时 `degradationReason` 是稳定常量；多个原因按发生顺序用 `+` 去重连接（例如 `QUERY_REWRITE_FALLBACK_ORIGINAL+HYBRID_DENSE_FAILED_BM25_ONLY`）。

| 原因码 | 触发条件 | 结果 |
|---|---|---|
| `QUERY_REWRITE_FALLBACK_ORIGINAL` | rewrite 调用失败/超时/输出解析失败/`validateRewrite` 不通过 | 回退原问题检索；`degraded=true` |
| `QUERY_REWRITE_MODEL_NOT_CONFIGURED` | `rewriteEnabled=true`、有有效历史，但 LLM 未配置 | 回退原问题；`degraded=true`；**不**抛错 |
| `HYDE_FALLBACK_TO_HYBRID` | HyDE 生成假设文档失败（非 LLM 未配置；LLM 未配置直接抛 `MODEL_NOT_CONFIGURED`） | 改走 `hybridSearch(queryUsed)`；mode 仍为 `hyde`；`degraded=true`；若 hybrid 自身也降级则用 `+` 追加其原因 |
| `HYBRID_DENSE_FAILED_BM25_ONLY` | Hybrid 中 dense 路失败（不是 `INDEX_MODEL_MISMATCH`），BM25 成功 | 返回 BM25-only 结果（`source='bm25'`），`degraded=true` |
| `HYBRID_BM25_FAILED_DENSE_ONLY` | Hybrid 中 BM25 失败，dense 成功 | 返回 Dense-only（`source='dense'`），`degraded=true` |
| `HYDE_DENSE_FAILED_BM25_ONLY` | HyDE 的 dense(假设文档) 路失败（非 mismatch），BM25 成功 | 返回 BM25-only（`source='bm25'`），`degraded=true` |
| `HYDE_BM25_FAILED_HYDE_DENSE_ONLY` | HyDE 的 BM25 失败，HyDE dense 成功 | 返回 `hyde_dense`-only（`source='hyde_dense'`），`degraded=true` |
| `INDEX_MODEL_MISMATCH_BM25_FALLBACK` | embedding 与 active 索引模型/维度不兼容，且请求显式 `allowBm25Fallback=true`，BM25 成功 | Dense 模式：mode 仍 `dense`，hits 为 `source='bm25'`；Hybrid/HyDE：BM25-only；`degraded=true` |

其他错误行为（不降级，直接报错）：

| 场景 | 行为 |
|---|---|
| `bm25` 模式失败 | 直接抛错（`SEARCH_FAILED` 等），**不会**回退 Dense |
| `dense` 模式失败（普通错误） | 直接抛错，**不会**回退 BM25（是否因 `allowBm25Fallback` 例外见下） |
| `hybrid` 两路都失败 | 若有 `INDEX_MODEL_MISMATCH` 优先抛它，否则抛 `SEARCH_FAILED` |
| `hyde` 假设文档生成失败，且回退的 hybrid 也失败 | 正常抛错（`INDEX_MODEL_MISMATCH` 优先于 `SEARCH_FAILED`） |
| `hyde` 的 LLM 未配置 | 直接抛 `MODEL_NOT_CONFIGURED`（**不**回退 hybrid） |
| `dense` 模式 `INDEX_MODEL_MISMATCH` 且 `allowBm25Fallback=false` | 抛 `INDEX_MODEL_MISMATCH`（409，消息含“重建索引”），**不会**因为 BM25 能跑就静默回退 |
| `hybrid`/`hyde` 向量路 `INDEX_MODEL_MISMATCH` 且 `allowBm25Fallback=false` | 即使 BM25 成功，也抛 `INDEX_MODEL_MISMATCH`；若显式 `allowBm25Fallback=true` 则 BM25-only（`INDEX_MODEL_MISMATCH_BM25_FALLBACK`） |
| `hybrid`/`hyde` 向量路 `INDEX_MODEL_MISMATCH` 且 `allowBm25Fallback=true`，但 BM25 也失败 | 抛 `INDEX_MODEL_MISMATCH`（保留最可操作错误） |

**`allowBm25Fallback` 的精确语义**：请求布尔参数（默认 `false`；Search 与 Chat 请求都支持，UI 有对应开关）。它**只**控制“embedding 模型/维度与 active 索引不兼容（`INDEX_MODEL_MISMATCH`）”这一种情况是否允许回退为 BM25-only：

- 对 `dense`：`allowBm25Fallback=true` 才在 mismatch 时改跑 BM25（结果 `mode='dense'`、hits.source='bm25'、`degraded=true`、原因 `INDEX_MODEL_MISMATCH_BM25_FALLBACK`）；普通 dense 错误不触发该回退。
- 对 `hybrid`/`hyde`：vector 路 mismatch 且 `allowBm25Fallback=true` → 若 BM25 成功则返回 BM25-only + `INDEX_MODEL_MISMATCH_BM25_FALLBACK`；为 `false` 时 mismatch 直接抛出。**普通**单路失败（超时、5xx、embedding 调用失败等）在 hybrid/hyde 中按上表自动降级，不受该参数控制。
- 对 `bm25`：无影响。
- 回退结果会在响应与 trace 中留下 `degraded`/`degradationReason`/`source`；UI 显示降级提示。Search 顶层 `mode` 仍保持请求的模式（不会改成 `bm25`）。

### 7.4 `INDEX_MODEL_MISMATCH` 与修复

兼容性谓词（dense 路）：

- 知识库内**所有** active 索引版本（且文档 `completed`）的 `embeddingModel` 必须一致、`embeddingDimensions` 必须一致；
- 且必须与当前 embedding provider 的 `modelId()` 完全相等、与查询向量维度相等（provider 未声明维度时以实际 `embedQuery` 返回长度为准）。

任一不满足（包括“维度相同但模型名不同”、知识库内多模型/多维度混用）→ `INDEX_MODEL_MISMATCH`（HTTP 409，`retryable=false`，消息提示“重建索引”），不会当作普通网络错误吞掉。检查在调用 `embedQuery` 前先用 provider 声明值预检，拿到向量后再次校验。另外，若 provider 声明了 `dimensions()` 但实际 `embedQuery` 返回的向量长度与声明不一致 → 抛 `EMBEDDING_FAILED`（`retryable=false`，提示检查 embedding 模型/维度配置），不会带着错误维度继续查而静默返回空结果。

修复步骤（任选其一）：

1. 在文档列表中对相应**每个**文档点“重建索引”（`POST /api/documents/:id/reindex`），worker 会用当前 embedding 配置生成新版本（新 manifest）；全部重建后即可 Dense/Hybrid/HyDE。注意：只重建一个文档时，知识库内若仍有其他 active 旧模型文档，仍会 mismatch。
2. 删除旧文档后用当前配置重新上传并索引。
3. 若只是临时想用关键词检索：`bm25` 模式不受影响；或显式勾选 `allowBm25Fallback`（会返回 `degraded=true` 与原因码）。

若新配置连向量维度都变了：新索引按新维度建立；全库 active 版本一致性校验仍要求所有文档维度相同，因此需要让知识库内所有文档都重建到新配置（或新建一个知识库重新上传）。

### 7.5 页面上的检索设置

UI 侧提供：检索模式（BM25 / Dense / Hybrid / HyDE）、`topK`（范围来自 `/api/status` 的 `limits.topK`，默认 5）、Query rewrite 开关、允许 BM25 回退开关，以及 mock/未配置模型状态提示。工作台的临时检索选项会在刷新后重置。通过设置中心保存的默认检索模式与模型参数可以保留。`rewriteEnabled` 关闭时不会调用 rewrite 步骤；关闭 rewrite 不影响 HyDE 使用假设文档。

---

## 8. 索引版本与重建

### 8.1 版本与 manifest

每个文档的索引是一个版本（`document_index_versions`），通过 `manifest` 唯一标识构建输入：

```json
{
  "documentId": "doc_…",
  "fileHash": "SHA-256(原始文件字节)",
  "parserVersion": "…",
  "chunkerVersion": "…",
  "chunkConfigHash": "…",
  "tokenizerVersion": "…",
  "bm25TokenizerVersion": "nfkc+intl-segmenter+lower+stopwords-v1;stopwords=on",
  "embeddingModel": "…",
  "embeddingDimensions": 1536,
  "manifestHash": "SHA-256(按 key 排序的 key=value 行)[:32]"
}
```

- 版本 ID：`iv_ + SHA256(documentId + "|" + manifestHash)[:24]`；chunk ID：`chk_ + SHA256(documentId + "|" + manifestHash + "|" + chunkIndex)[:24]`。同一 manifest 重跑可复现。
- 状态：`building → active → retired`；单文档最多一个 `active`（`uq_div_active_per_doc` 部分唯一索引保证）。
- 一个版本的行只归属于一个 `indexVersionId`；chunks/vectors/bm25/fts 全带 `index_version_id`，检索 SQL JOIN 只读 `state='active'` 的版本，**不会混拼版本**。
- 构建/重建期间读取只看到旧 active 版本；新版本在事务提交前处于 `building`，对查询不可见。

### 8.2 重建（`POST /api/documents/:id/reindex`、UI“重建索引”、`npm run reindex`）

- **UI**：文档列表里“重建索引”按钮（仅 `completed` 文档可用；进行中/失败有对应状态与提示）。
- **API**：`POST /api/documents/:id/reindex` → 通常 `202 { documentId, jobId, queued: true, alreadyUpToDate: false }`；若当前 active manifest 已与当前配置一致则 `200 { documentId, jobId: "", queued: false, alreadyUpToDate: true }`，不建 job。可能错误：`DOCUMENT_NOT_FOUND` 404、`CONFLICT` 409（非 `completed` 或已有进行中 job）、`MODEL_NOT_CONFIGURED` 503（未配置 embedding）。
- **CLI**（`scripts/reindex.ts`）：`npm run reindex -- [--doc <documentId>]... [--kb <knowledgeBaseId>]... [--list]`；不传 `--doc/--kb` 时重建所有知识库的 `completed` 文档；`--list` 只列出不重建。脚本使用与 Web 相同的 service/worker，会等待队列空闲并输出每个文档结果（详见 `--help`）。
- 重建流程：分配新的 `attemptId`（`bindDocumentAttempt`，文档仍 `completed`）→ 入队 `rebuild` job → worker 用**当前配置**读取原文件、重新解析/切分/embedding → 生成新 manifest/version → 事务内写数据、校验数量、旧 active 置 `retired`、新版本置 `active` → 提交后清理旧版本（失败只记日志）。
- **重建期间旧版本可查**：新版本在 `building` 时对查询不可见，旧 active 持续服务；激活事务提交后才切换。
- **失败保留旧版本**：重建失败时事务回滚，旧 active 与文档 `completed` 状态不变；仅 job 标 `failed`；清理残留 `building`（启动恢复也会清）；错误写入 job 的 `error_code/error_message` 与日志。首次索引（`index` job）失败才会把文档标 `failed`。
- **`alreadyUpToDate` 判定**：文档 `completed`、无进行中 job、embedding provider 已配置、存在 active 版本，且 active manifest 的 `fileHash`、`parserVersion`、`chunkerVersion`、`chunkConfigHash`、`tokenizerVersion`、`bm25TokenizerVersion`（含当前停用词开关后缀 `;stopwords=on|off`）、`embeddingModel` 与当前一致，并且（provider 声明了维度时）`embeddingDimensions` 一致。满足即 `alreadyUpToDate=true`。注意：**不会**实际重新 embed 来判断，因此若远端模型同名但权重已变，不会感知。
- 对同一 manifest 已存在 `active`/`building`/`retired` 版本的情况：worker 会复用 active（不再重算 embedding，只完成状态/任务），清理残留后重建；已有新 manifest 时 manifestHash 不同，生成新版本。
- 为什么重建：修改了 `CHUNK_MAX_TOKENS`/`CHUNK_OVERLAP_TOKENS`、tokenizer 版本、解析器版本、`BM25_STOPWORDS_ENABLED`（`manifest.bm25TokenizerVersion` 带 `;stopwords=on|off` 后缀），或 `EMBEDDING_MODEL`/`EMBEDDING_DIMENSIONS`/embedding endpoint 模型。以上任一变化都会使 `alreadyUpToDate` 为 false 或触发兼容性错误，按“重建索引”即可。若重建后仍有知识库内其它文档使用旧模型，Dense/Hybrid/HyDE 仍会因库内 active 模型不一致报 `INDEX_MODEL_MISMATCH`，需把该知识库所有文档都重建到同一 embedding 配置。

### 8.3 状态机、attempt 与恢复

```text
                 ┌──────────────────────────────────────────────┐
                 ▼                                              │
(上传) queued ──claim──▶ processing ──成功事务──▶ completed ──reindex──▶ (重建中 completed)
                            │                         │
                            └──失败──▶ failed ──retry──▶ queued
任意非 deleting 状态 ──delete──▶ deleting ──清理完成──▶ (记录删除)
```

- `queued → processing`：`claimQueuedDocumentForProcessing` 条件更新（`status='queued' AND attempt_id=?`）。
- `processing → completed`：只在激活事务内、新版本成为 active 的同一事务中写入（`markDocumentCompleted` 要求 `status='processing' AND attempt_id=?`）。
- `processing/queued → failed`：仅当 attempt 仍匹配；首次索引失败 worker 调用 `markDocumentFailed`。
- `failed → queued`：`retry` 分配**新** `attemptId`，旧 attempt 的 job/worker 不能再改状态（条件写入 `attempt_id=?`）。
- `completed → completed + 新 attempt`：reindex 调用 `bindDocumentAttempt` 换 attempt（状态保持 completed）；重建 job 检查 attempt 与 `completed`。
- `* → deleting`：`markDocumentDeleting` 条件更新；删除后任何旧 attempt 的 worker 都会在检查点/事务中因 `attemptId` 不匹配或 `deleting` 中止（`IndexingAbortedError` → job cancelled）。删除完成后记录被删，旧 job 不可再创建新 active 版本。
- **崩溃恢复**（worker 首次启动，`recoverOnce`，幂等）：`running` job → `queued`；`processing` 文档 → `queued`（保留原 attempt，重新执行）；清理所有 `building` 版本（含其 chunks/vectors/BM25/FTS）；清理所有 `retired` 版本；继续清理 `deleting` 文档（含其 job cancel 与文件删除）。`completed` 文档 + active 版本不受影响。恢复步骤若抛错：本次 tick **不认领任何 job**，`recovered` 复位为 false，下个 tick 重试（需等下次轮询/触发；不会带着半恢复状态消费队列）。
- 任务阶段：`queued → parsing → chunking → embedding → indexing → activating → completed`（`PROGRESS_STAGES`；失败为 `failed`，取消为 `cancelled`）。`documents.progress_stage` 仅在 `index` 任务中更新；重建期间文档仍为 `completed`，阶段写入 job 的 `progress_stage`。
- 版本清理：激活事务提交后清理旧 `retired`（失败只记 warn；crash 后启动恢复 `purgeRetiredVersions` 兜底）；`building` 版本由启动恢复清理；`purgeIndexVersion` 在一个事务内删 FTS/BM25/向量/chunks/版本行，幂等。孤儿风险详见 ACCEPTANCE。

---

## 9. API 参考

所有路由位于 `src/app/api/**/route.ts`，`runtime = "nodejs"`，`dynamic = "force-dynamic"`。所有响应带 `x-request-id` 与 `Cache-Control: no-store`。请求 JSON 体上限 `256 KiB`（`256*1024` 字节；`content-length` 与实际字节双重校验，超限 413）；路径 ID 必须匹配 `^[A-Za-z0-9_-]+$` 且 ≤120 字符。请求 schema 为 Zod **strict**：多余字段会被拒绝（`INVALID_REQUEST`）。

### 9.1 错误响应

统一格式（`errorEnvelope`，所有失败响应）：

```json
{
  "error": {
    "code": "MODEL_NOT_CONFIGURED",
    "message": "尚未配置 LLM 服务。请点击页面侧栏「设置」→「模型与 API」，填写 API Key、模型名和 Base URL。",
    "retryable": false,
    "requestId": "req_…"
  }
}
```

`code` 为稳定错误码；`message` 为用户可读说明（不含密钥/堆栈/内部路径）；`retryable` 提示是否可重试；`requestId` 同时出现在 `x-request-id` 响应头。HTTP 状态映射与完整错误码表见 [`函数方程.md` §10](../函数方程.md#api-errors)。常见：`400 INVALID_REQUEST`、`404 *_NOT_FOUND`、`409 INDEX_MODEL_MISMATCH`/`CONFLICT`、`413 FILE_TOO_LARGE`、`415 UNSUPPORTED_FILE_TYPE`、`422 DOCUMENT_PARSE_FAILED`/`NO_EXTRACTABLE_TEXT`、`429 MODEL_RATE_LIMITED`、`502` provider 失败、`503 MODEL_NOT_CONFIGURED`、`504 MODEL_TIMEOUT`、`500 INDEX_FAILED`/`INTERNAL_ERROR`。

### 9.2 端点总表

| 方法 | 路径 | 请求 | 成功响应（关键字段） |
|---|---|---|---|
| GET | `/api/knowledge-bases` | — | `200 { knowledgeBases: KnowledgeBaseDTO[] }`（含 `documentCount`、`completedDocumentCount`、`conversationCount`） |
| POST | `/api/knowledge-bases` | JSON `{ name }`（1–80 字符） | `201 KnowledgeBaseDTO` |
| GET | `/api/knowledge-bases/:id/documents` | query `limit?`(1–500，默认 **500**)、`offset?`(≥0) | `200 { documents: DocumentSummary[] }`（含 `deleting` 状态；>500 条需 offset/limit，UI 无分页/加载更多，见 §11） |
| POST | `/api/knowledge-bases/:id/documents` | `multipart/form-data`，字段 `file`（单文件）；可选 header `Idempotency-Key` | `202 { documentId, status: "queued", deduplicated: false }`；幂等/重复内容命中时 `202 { documentId, status, deduplicated: true }` |
| GET | `/api/documents/:id` | — | `200 { document: DocumentSummary }` |
| DELETE | `/api/documents/:id` | — | `200 { documentId, deleted: boolean }`（不存在 → `deleted:false`，幂等） |
| POST | `/api/documents/:id/retry` | —（无 body） | `202 { documentId, status: "queued" }`；仅 `failed` 文档，否则 `409 CONFLICT` |
| POST | `/api/documents/:id/reindex` | —（无 body） | `202 { documentId, jobId, queued: true, alreadyUpToDate: false }`；已是最新 → `200 { documentId, jobId: "", queued: false, alreadyUpToDate: true }` |
| POST | `/api/knowledge-bases/:id/search` | JSON `{ query, mode?, topK?, rewriteEnabled?, conversationId?, allowBm25Fallback? }` | `200 SearchResponse`（见 9.3） |
| POST | `/api/knowledge-bases/:id/chat` | JSON `{ question, conversationId?, mode?, topK?, rewriteEnabled?, allowBm25Fallback? }` | `200 ChatResponse`（见 9.4） |
| GET | `/api/knowledge-bases/:id/conversations` | — | `200 { conversations: ConversationSummaryDTO[] }` |
| POST | `/api/knowledge-bases/:id/conversations` | 可选 JSON `{ title? }`（可空 body；title 1–80 字符） | `201 { conversation: ConversationSummaryDTO }` |
| GET | `/api/conversations/:id` | — | `200 { conversation: ConversationSummaryDTO, messages: ConversationMessageDTO[] }` |
| DELETE | `/api/conversations/:id` | — | `200 { conversationId, deleted: boolean }`（幂等） |
| GET | `/api/status` | — | `200 StatusResponse`（`models`（含 `mockMode`、`warnings`）、`limits`、`retrievalDefaults`；结构见 9.5） |
| GET | `/api/model-settings` | — | `200 ModelSettingsResponse`（`llm` / `embedding` 的 provider、baseUrl、model、configured、hasApiKey、apiKeySource；以及 `models`）。不会回显 API Key |
| PUT | `/api/model-settings` | JSON `{ llm: { provider, baseUrl, model, apiKey? }, embedding: { … } }` | `200 ModelSettingsResponse`；写回 `.env` 并立即生效。`apiKey` 省略或为空时保持已保存的 Key |
| GET | `/api/retrieval-traces/:id` | — | `200 { trace: RetrievalTrace }`；不存在 → `404 TRACE_NOT_FOUND` |

未提供：知识库删除/改名、文档改名/下载、会话改名、流式、`GET /api/knowledge-bases/:id`。

### 9.3 Search 请求/响应

请求：

```json
{
  "query": "问题或查询（1–1000 字符，trim 后非空）",
  "mode": "hybrid",
  "topK": 5,
  "rewriteEnabled": false,
  "conversationId": "conv_…（可选；必须属于当前 KB）",
  "allowBm25Fallback": false
}
```

- `mode` 默认 `hybrid`；`topK` 缺省用 `RETRIEVAL_DEFAULT_TOP_K`（5），允许 `[1, RETRIEVAL_MAX_TOP_K]` 的整数（配置上限默认 20）；`rewriteEnabled`、`allowBm25Fallback` 默认 `false`。Search **不保存**消息、不调用答案生成。
- 传 `conversationId` 时仅用于读取历史做 rewrite（需会话归属本知识库）。`candidateK` 不接受请求传入，由服务端配置与 `topK` 计算（`max(RETRIEVAL_CANDIDATE_K, topK)`）。

响应 `SearchResponse`：

```json
{
  "mode": "hybrid",
  "queryUsed": "实际检索 query（可能是 rewrite 结果）",
  "degraded": false,
  "degradationReason": "（可选）",
  "hits": [
    {
      "chunkId": "chk_…",
      "documentId": "doc_…",
      "filename": "示例.md",
      "pageNumber": 1,
      "pageStart": 1,
      "pageEnd": 2,
      "text": "chunk 原文",
      "score": 0.0325,
      "rank": 1,
      "source": "hybrid",
      "sourceRanks": { "bm25": 1, "dense": 2 },
      "sourceScores": { "bm25": 1.0714, "dense": 0.8 }
    }
  ],
  "rewrite": { "requested": true, "applied": true, "originalQuery": "原问题", "reason": "（可选降级原因）" },
  "traceId": "tr_…（traces 关闭时为 null）",
  "mockMode": false
}
```

- `source` 取值：`bm25`、`dense`、`hyde_dense`、`hybrid`。`sourceRanks`/`sourceScores` 仅在融合结果（`hybrid`）中出现，键为 `bm25` 与 `dense`（Hybrid）或 `bm25` 与 `hyde_dense`（HyDE）。单路结果不带这两项。
- `pageNumber` 仅在 chunk 只落在一页时出现；跨页用 `pageStart`/`pageEnd`；无页码解析的格式可能都没有。
- `hits[].score` 越大越相关；Hybrid/HyDE 为 RRF 融合分；Dense 为 cosine 相关度（[-1,1]）；BM25 为 Okapi BM25 分。
- `rewrite.reason` 与顶层 `degradationReason` 同源（`QUERY_REWRITE_*`）；当 rewrite 失败但检索本身成功时 `degraded=true` 且包含该原因。
- `traceId`：仅 `RETRIEVAL_TRACES_ENABLED=true` 时生成；`GET /api/retrieval-traces/:id` 可取回（不存原始 query/正文/证据文本）。

### 9.4 Chat 请求/响应

请求：

```json
{
  "question": "问题（1–2000 字符，trim 后非空）",
  "conversationId": "conv_…（可选；不传则自动新建会话）",
  "mode": "hybrid",
  "topK": 5,
  "rewriteEnabled": false,
  "allowBm25Fallback": false
}
```

- 不传 `conversationId`：新建会话（标题取问题前 40 个 code points，过长加 `…`）并返回真实 `conversationId`。传了但不存在/不属于本知识库：`CONVERSATION_NOT_FOUND`。
- 流程：先读本请求之前的 ok 消息 → 保存 user 消息 → rewrite（可选）→ 检索 → 过滤去重/截 topK → 无命中固定答复 → 按预算选择整块 → 去除已展示的重复首尾 → 生成（最多一次格式修复 + 最多一次引用修复；修复/清理后再次执行答案长度校验）→ **再次校验 evidence 仍 live** → 引用对象 → 保存 assistant 消息（含 citations 与 retrieval 元数据）→ 返回。

响应 `ChatResponse`：

```json
{
  "conversationId": "conv_…",
  "answer": "回答正文，含 [C1] 等引用标记",
  "citations": [
    {
      "citationId": "C1",
      "chunkId": "chk_…",
      "documentId": "doc_…",
      "filename": "示例.md",
      "pageNumber": 1,
      "pageStart": 1,
      "pageEnd": 1,
      "quote": "已展示证据对应的原文摘录（≤320 code points，超长时截断并加 …）"
    }
  ],
  "retrieval": {
    "mode": "hybrid",
    "queryUsed": "实际检索 query",
    "degraded": false,
    "degradationReason": "（可选）",
    "hitCount": 3
  },
  "rewrite": { "requested": false, "applied": false, "originalQuery": "原问题" },
  "warnings": ["（可选）CITATION_VALIDATION_FAILED / CITATION_SOURCE_MISSING / EVIDENCE_BUDGET_INSUFFICIENT / EVIDENCE_REMOVED_DURING_GENERATION"],
  "traceId": "tr_…",
  "mockMode": false
}
```

- `hitCount` = 过滤去重并截到 `topK` 后、用于证据构建的候选命中数量（**不是** citation 数量；若证据预算不足，`hitCount` 仍可能 >0 而 citations 为空并带 `EVIDENCE_BUDGET_INSUFFICIENT`；生成期间 evidence 被删/切版本导致降级时同样可能 `hitCount>0`、`citations=[]`、`EVIDENCE_REMOVED_DURING_GENERATION`）。
- 无命中：`answer="当前资料中未找到相关内容。"`、`citations=[]`、`hitCount=0`，跳过答案生成。
- 引用修复后仍有非法 `[Cx]`：移除非法标记、保留合法引用，`warnings` 含 `CITATION_VALIDATION_FAILED`；`CITATION_SOURCE_MISSING` 表示引用在检查后被删/失效、最终 `citations.length < citedChunkIds.length`。
- **生成期间 evidence 失效**：`generateGroundedAnswer` 返回后，重新按 evidence 的 chunkId 读取 active+completed 的行；若数量不等（任一 evidence 被删或索引版本切换）→ **丢弃生成答案**，返回 `answer="当前资料中未找到相关内容。"`、`citations=[]`、`warnings=["EVIDENCE_REMOVED_DURING_GENERATION"]`，不返回/不落库任何已删正文（`hitCount` 仍为过滤后命中数；trace 的 `citationChunkIds=[]`）。
- **修复后长度校验**：首次解析后、引用修复后、非法标记清理后都会检查 `answer.length <= maxAnswerChars(12000 UTF-16 code units)`；超限 → `ANSWER_GENERATION_FAILED`（`retryable:false`），不返回未校验内容。
- 失败时：保留已存的 user 消息，并追加一条 `status:"failed"` 的 assistant 占位（`content=""`、`errorCode`/`errorMessage`），不保存半截答案；错误按 envelope 返回。下一轮历史只取 `status="ok"` 的消息。
- 会话消息按 `seq` 递增稳定排序；`rewrite` 只读取本请求开始前已保存的 ok 消息。

### 9.5 文档、状态与会话对象

`DocumentSummary`：

```json
{
  "id": "doc_…", "knowledgeBaseId": "kb_…", "filename": "示例.pdf",
  "mimeType": "application/pdf", "sizeBytes": 12345,
  "status": "completed", "progressStage": "completed",
  "error": null,
  "pageCount": 3, "chunkCount": 12,
  "createdAt": "ISO", "updatedAt": "ISO",
  "latestJob": { "id": "job_…", "type": "index", "status": "completed", "progressStage": "completed",
                 "errorCode": null, "errorMessage": null, "updatedAt": "ISO" }
}
```

- `status`：`queued` | `processing` | `completed` | `failed` | `deleting`（列表接口会返回 `deleting` 供 UI 显示/重试删除）。失败时 `error` 为 `{code,message}`；`chunkCount` 仅 `completed` 时统计 active chunks（其他状态为 0）。
- `latestJob` 可能为 null（极旧数据）；`job.status`：`queued` | `running` | `completed` | `failed` | `cancelled`；`job.type`：`index` | `rebuild`。
- 上传返回 `status` 可能是既有文档当前状态（幂等去重命中时）；新上传必为 `queued`。`Idempotency-Key` 相同会返回同文档（`deduplicated:true`）；同知识库内“同展示文件名 + 同内容 SHA-256 且状态为 queued/processing/completed”也会去重（failed 文档再次上传会新建；也可对该 failed 文档 `retry`）。
- **并发上传**：快速去重检查之后还要写原文件（有 await 窗口）；因此写完文件后会在 `BEGIN IMMEDIATE` 事务内**再次检查**幂等键/同内容 active 文档并创建记录（SQLite 写锁把并发上传串行化）。命中既有 → 删除本次写的文件并返回 `deduplicated:true`；极端唯一约束冲突则按幂等键回读兜底。并发同内容 / 并发同 `Idempotency-Key` 只会建一篇文档（`tests/integration.test.ts` 第 15 项）。

`ConversationSummaryDTO`：`{ id, knowledgeBaseId, title, createdAt, updatedAt, messageCount }`。`ConversationMessageDTO`：`{ id, conversationId, seq, role, content, status, citations, retrieval, errorCode, errorMessage, createdAt }`，`citations` 为生成时快照；`retrieval` 为 `{mode, queryUsed, degraded, degradationReason?, hitCount, traceId?}` 或 `null`。

`StatusResponse`：

```json
{
  "models": {
    "llm": { "provider": "none|mock|openai-compatible", "model": "…|null", "configured": false, "mock": false },
    "embedding": { "provider": "…", "model": "…|null", "configured": false, "mock": false },
    "mockMode": false,
    "warnings": ["…"]
  },
  "limits": {
    "topK": { "min": 1, "max": 20, "default": 5 },
    "modes": ["bm25", "dense", "hybrid", "hyde"],
    "chunk": { "maxTokens": 800, "overlapTokens": 100 },
    "tokenizer": "gpt-o200k",
    "rrfK": 60,
    "bm25": { "k1": 1.2, "b": 0.75 },
    "evidenceTokenBudget": 6000,
    "rewriteHistoryMessages": 6
  },
  "retrievalDefaults": { "mode": "hybrid", "topK": 5, "rewriteEnabled": false }
}
```

`GET /api/retrieval-traces/:id` 的 trace 结构见 [RetrievalTrace 接口](../src/lib/storage/traceRepo.ts)：`id`、`requestId`、`mode`、`queryHash`、`queryUsedHash`、`sourceRanks`（按来源的 chunk/rank/原始分 + 融合列表）、`rrfParams`、`modelInfo`、`degraded`、`degradationReason`、`citationChunkIds`、`rerankStatus`、`createdAt`。**只保存哈希与内部 ID，不保存原始 query、chunk 正文、证据文本或 prompt。**

---

## 10. 测试与质量检查

### 10.1 命令

```bash
npm test            # vitest run（全部单元/集成测试）
npm run typecheck   # tsc --noEmit
npm run eval:tokens # 只读回放已有排名，需要匹配的本地索引
npm run build       # next build（生产构建）
npm run e2e         # tsx scripts/e2e.ts（自起 next dev + 临时 DATA_DIR + mock 的 HTTP 级端到端脚本）
npm run reindex     # tsx scripts/reindex.ts（命令行重建索引；见下文）
```

- 单元/集成测试不访问真实外部模型：使用 mock provider 或注入 stub；涉及 SQLite 的测试使用临时目录/内存库（以 `tests/` 内 fixture 为准）。
- `npm run e2e`（`scripts/e2e.ts`）默认会**自己启动** `next dev`（mock provider 环境、随机端口、临时 `DATA_DIR`），**无需先运行 `npm run dev`**；要求同一个项目目录当前没有别的 `next dev` 在跑（Next 16 的 `.next/dev` 锁；否则报 “Another next dev server is already running”）。它也可以 `E2E_BASE_URL=http://127.0.0.1:3000 npm run e2e` 连已有 mock 服务，但此时会跳过“重启持久化 + embedding 模型不匹配”一段。`E2E_PORT`、`E2E_KEEP_DATA=1` 可选。详见脚本头部注释。
- `npm run reindex -- --help` 查看用法：`--doc <documentId>...`、`--kb <knowledgeBaseId>...`、`--list`；不传 `--doc/--kb` 时重建所有知识库的 `completed` 文档。请尽量避免同时运行 Web 服务（单进程 worker 模型，脚本注释建议同一时刻只跑一个进程）。
- 只用 mock 演示模式（`LLM_PROVIDER=mock` `EMBEDDING_PROVIDER=mock`）即可跑通全部 e2e 检查；真实模型模式未包含在 e2e 中。

### 10.2 检索与输入用量验证

2026-12-22 复核通过 329 项测试、61 项端到端检查、类型检查和生产构建。按 374 道题的历史排名回放，Hybrid 的回答模型平均输入从 4,671 降至 3,756 token，原先命中的 333 道题全部保留标注引文。测试范围、模式对照和复现步骤见[运行结果报告](../运行结果报告.md)。

### 10.3 历史验证记录

> 记录时间：2026-12-17（Asia/Shanghai）；环境：macOS，Node v26.5.0，npm 11.17.0。**无真实 API key**：未对真实 OpenAI/兼容服务做端到端验证；验证覆盖 mock 与单元/本地集成路径。

<!-- VERIFY_RESULTS_START -->
复核时间 2026-12-17；环境 macOS + Node v26.5.0 + npm 11.17.0；**无真实 API key**（mock / 单元与本地集成验证；真实模型端到端未验证）。

| 命令 | 结果 |
|---|---|
| `npx vitest run`（= `npm test`） | **通过：15 个测试文件，314 个测试**（`Test Files 15 passed (15)`，`Tests 314 passed (314)`） |
| `npx tsc --noEmit`（= `npm run typecheck`） | **通过（exit 0，无错误）** |
| `npm run build` | **通过（exit 0，0 warning）**；Next.js 16.5.3 产出 14 条路由（`/`、`/_not-found`、`/icon.svg` + 11 个 API 路由） |
| `npm run e2e`（默认自起 `next dev`） | **通过 61，失败 0，跳过 0**；覆盖第 1–6 段（含重启持久化、`INDEX_MODEL_MISMATCH`、`allowBm25Fallback` 开/关）。日志见 `/tmp/e2e.log`。随机端口 + 临时 DATA_DIR + mock provider |
| `E2E_BASE_URL=… npx tsx scripts/e2e.ts`（连已有 mock 服务） | **通过 56，失败 0**（第 1–5 段，不含重启/mismatch；先对 `next dev` 的 4318 服务跑过一次，后对 `next start` 生产模式 34567 端口冒烟跑过一次，均 56/56） |
| 生产模式冒烟 | `npm run build` 后 `next start`（端口 34567，临时 DATA_DIR）→ `GET /` 200；`E2E_BASE_URL=… npx tsx scripts/e2e.ts` 通过 56/56 |
| `npm run reindex` 实测 | 120/20 配置索引 1 篇 → 改 `CHUNK_MAX_TOKENS=100/20` 运行：输出“已排队重建”并成功 completed（新 manifest 生效）；同配置再跑：“已是最新 manifest，无需重建”；`--list`、`--help` 正常 |
| UI 自测（ui-dev 报告，非仓库脚本） | Playwright headless Chromium 在 mock 服务完成上传/轮询/失败重试/重建/删除/聊天/引用展开/rewrite 调试/移动端 390×844 无横向溢出等；无 console/page error（仅有预期的 mock 502 资源日志）。本轮新增 UI 纯函数测试 `tests/ui-format.test.ts`（3）覆盖 `+` 组合降级原因、新 warning 码、无证据固定文案 |

分文件测试数：`bm25` 11、`chunking` 32、`config` 14、`embedding` 15、`hybrid` 11、`hyde` 21、`integration` 15、`parsing` 40、`providers` 41、`rag` 23、`retrieval` 39、`rewrite` 35、`rrf` 9、`ui-format` 3、`upload` 5（合计 314）。本轮增量：`integration` 第 15 项（并发上传同内容/同幂等键只建一篇）、`rag` 第 23 项（引用修复后答案长度再校验）、`config` 第 14 项（baseUrl 校验）、`ui-format` 新增 3 项。
`scripts/e2e.ts` 是 HTTP/API 级验收（真实 `next dev` / `next start` + 临时 DATA_DIR + mock provider），**不是**真实模型或浏览器 UI 自动化；UI 的 Playwright 自测是 ui-dev 的会话内检查，不在仓库脚本中。崩溃恢复、并发删除竞态、干净环境 `npm install` 与真实 provider 端到端仍属未验证项（见 `docs/ACCEPTANCE.md` §5）。首次 `npm run e2e` 曾因 UI 的 `next dev`（4318）占用 `.next/dev` 锁而失败（环境争用）；该进程停止后自起模式 61/61 通过。
<!-- VERIFY_RESULTS_END -->

`tests/` 覆盖范围（按实际文件为准）：BM25 公式/分词/候选与排序、dense cosine/兼容性/阈值、RRF 手算、hybrid/hyde 降级组合、rewrite 历史选择/校验/回退、chunking 上限与 overlap、解析器、provider 重试/错误映射/mock、embedding 批处理拆批、evidence 预算/引用校验/修复、存储与删除/版本切换、API 集成等。

---

## 11. 已实现 vs 未实现 / 已知限制

### 11.1 明确未实现或未验证

| 项 | 状态 / 说明 |
|---|---|
| 多用户 / 认证 / 多租户 | **未实现**。单机单用户本地应用；所有查询仍按 `knowledgeBaseId` 过滤（防串库），但**不宣称**具备认证/授权/多租户隔离。局域网暴露请自行评估风险 |
| OCR / 扫描件 | **未实现**。PDF 仅提取文本层；扫描件/纯图 PDF 会得到 `NO_EXTRACTABLE_TEXT`（“未从文档中提取到可索引的文本（扫描件不支持 OCR）”），不会假装成功 |
| Reranker | **仅接口预留**：`Reranker` 接口与 `rerankHits`（失败回退原顺序）存在，但默认不接任何模型；`rerankStatus` 恒为 `"none"`。评审时不要视为已实现重排 |
| 流式输出 | **未实现**；Chat 为一次性 JSON 响应 |
| 跨 chunk 合并 / 相邻片段拼接 | 每条展示证据都来自一个片段内的连续原文。相同文档和页码范围内的重复首尾可被省略，多个片段不会拼成一条引用 |
| Rerank/重排对相关度阈值 | 无 rerank 分；`MIN_DENSE_SCORE` 只作用于 dense cosine 原始分，不是校准过的通用阈值；BM25/RRF 不设阈值 |
| 向量检索规模 | **精确暴力扫描 O(N·d)**，每次 dense 候选全量读 active 向量；适合中小规模本地数据；没有 ANN/HNSW、没有向量扩展。数据增大后延迟/内存线性增长 |
| 中文分词质量 | 使用运行时 `Intl.Segmenter`（ICU 词典）+ NFKC/小写/停用词表；不同 Node/ICU 版本的分词可能略有差异（`tokenizerVersion` 仅记录固定的内部常量，未记录 ICU 版本）。无自定义中文词典、无 jieba 等可替换后端；分词器不可用时明确抛错，不会静默按空格切中文 |
| Rewrite 语义校验 | 保守启发式（数字/日期/拉丁词/引号实体/否定词/比较条件/格式/长度）；**不能证明**语义等价；不确定就回退原问题。可能出现误判（回退原问题）或漏判（极少数意译未被识别） |
| 多进程 / 分布式 worker | **未实现**。单进程内 `setInterval` worker + 全局状态；不要多实例共享同一 `DATA_DIR` 并发运行（SQLite 有 WAL/busy_timeout 5s 但无跨进程任务锁，可能重复消费 job）。重启恢复只覆盖单进程场景 |
| KB 删除 / 改名 / 更新 | **未实现**。仅创建、列出。文档不可改名/下载；会话不可改名（自动标题在首轮生成时写入；标题为“新会话”且首条消息时也会更新），可删除；UI 的“清空会话”= `DELETE` 删除当前会话（不是清空全部会话），也可通过 API `DELETE /api/conversations/:id` 删除任意会话 |
| 模型输出语义正确性 | **不保证**。只能约束提示、结构化输出与引用校验；模型仍可能答错、漏引、误解；`quote`/文件名/页码来自数据库，但 `answer` 文本不可完全验证。无证据命中时系统固定回复；有证据但证据不相关时不做语义判断（mock 有词项交集守卫仅用于演示；真实模型下可选 `MIN_DENSE_SCORE` 粗过滤） |
| 真实 provider 端到端 | **未验证**（本环境无真实 API key）。已实现 OpenAI 兼容 Chat Completions/Embeddings 客户端、超时/有限重试/错误映射与响应校验；具体服务商兼容性（如 `response_format`、embedding 维度参数）需要实际 key 验证 |
| 认证/限流/配额 | 无登录；有请求体大小（256 KiB）、上传大小/类型、查询/问题长度、`topK` 范围、单次回答长度（12000 UTF-16 code units）等限制；`SEARCH_LIMITS.maxConversationMessages`（500）与 `maxMessageSeq` 已定义但当前未在写入时强制；无 IP 级速率限制。单机本地假设 |
| 文件类型 | 仅 `.pdf`、`.docx`、`.txt`、`.md`、`.markdown`；不信任扩展名与客户端 MIME，会做签名/解析校验；其他类型 415 |
| 编码 | TXT/Markdown：UTF-8（含 BOM）、UTF-16LE BOM；UTF-8 解码失败时回退 GB18030（带 warning）。含 NUL 的二进制文本拒绝为 `DOCUMENT_PARSE_FAILED`（见 `tests/parsing.test.ts`） |
| 旧格式数据迁移 | 无迁移框架；`SCHEMA_SQL` 为 `CREATE TABLE IF NOT EXISTS`；删除 `data/` 即全新开始（见 §6.2） |
| 可观测性 UI | 有结构化日志与 `GET /api/retrieval-traces/:id`（返回 `sourceRanks`/`rrfParams`/`modelInfo` 等）；UI 的“仅检索调试”面板展示 hits/分数/`sourceRanks` 但**不**读取 trace 记录（没有 trace 详情页） |
| 请求关联（requestId） | API → 上传/重试/重建 → `jobs.request_id` → worker/索引/文档服务日志已贯穿（`index_job_claimed/index_progress/index_job_completed/index_job_failed/index_job_cancelled/index_job_reused_existing`、`document_uploaded/document_retry_queued/document_reindex_queued` 等）。**残留**：`providers/http.ts` 的 provider 请求日志与 `retrieval/combine.ts` 的降级/失败日志没有 requestId，需通过 jobs/服务层日志以时间/内部 ID 关联 |
| 文档列表规模 | `GET /api/knowledge-bases/:id/documents` 默认 `limit=500`（1–500，可用 `offset`）；>500 条需自行分页。**UI 无分页/加载更多**；知识库的 `documentCount` 由数据库 COUNT 给出，但若 UI 侧用局部文档列表推算计数/统计，可能只反映最近 500 条（已知限制） |
| 同一会话并发 chat | 无会话级锁：两个并发请求可能交错为 `userA, userB, assistantA, assistantB`；`seq` 仍稳定递增，rewrite 只读各自请求开始前的历史。单用户本地场景可接受，非强一致会话 |
| 请求体大小限制 | JSON（256 KiB）与 multipart 的大小预检依赖 `Content-Length`；没有该 header / 使用 chunked 时会**整包读入后再按实际字节拒绝**（JSON 在读取后用 `TextEncoder` 再验；不是流式限流）。本地单用户场景可接受 |
| 费用 / token 统计 | `chat_completed` 日志中的 `evidenceO200k.selected` 和 `sent` 分别记录压缩前、后的正文计数。模型服务的实际用量和费用另行核对 |

### 11.2 其他设计事实与注意点

- **`rewriteEnabled` 默认关闭**，`allowBm25Fallback` 默认关闭；HyDE 模式会调用 LLM（假设文档）与 embedding，即使 `rewriteEnabled=false`。
- **HyDE 未配置 LLM** 直接 `MODEL_NOT_CONFIGURED`，不自动回退 hybrid；如果你希望“无 LLM 时仍能查”，请用 hybrid/bm25。
- **`SOURCE` 的真实性**：融合后 `source='hybrid'`；单路降级保持原来源（`bm25`/`dense`/`hyde_dense`），不会误标 hybrid；`sourceRanks` 只记录实际参与的来源。
- **BM25 与 FTS5**：FTS5 只做候选并集查询（`tokens` 以空格拼接分词结果、unicode61 tokenizer）；BM25 分数完全由 TS 公式计算（`tf`、`doc_len`、`df`、`N`、`avgdl` 来自 active+completed 行）。因此不存在“FTS5 rank 负值被当高分”的问题，也没有用 FTS5 的 `k1/b`。
- **向量存储**：Float32 BLOB（`Float32Array`），cosine 在 JS 中以 Float64 累加计算；`score` 夹紧到 `[-1,1]`。维度/模型不匹配的向量在 SQL 查询前已由兼容性校验拦住；存储查询还带 `embedding_model`、`dimensions` 过滤。
- **`chunkCount` 与检索候选**：只统计 active 版本；`deleting`/failed/queued 文档不参与检索。
- **`MIN_DENSE_SCORE`** 默认关闭（空）；启用时按 `score >= minDenseScore` 保留；阈值作用于 cosine 原始分。
- **停用词开关与版本**：`BM25_STOPWORDS_ENABLED` 会进入 manifest 的 `bm25TokenizerVersion`（`…;stopwords=on|off`）；切换开关后 `alreadyUpToDate=false`，重建即可让索引与查询一致（默认 `true`；索引与查询共用同一开关）。`BM25_TOKENIZER_VERSION` 导出常量本身不含开关值，manifest 中才带后缀。
- **`MOCK_EMBEDDING_DIMENSIONS` 变更**：如果已有 mock 索引，新维度会使 active 索引维度与查询维度不一致 → `INDEX_MODEL_MISMATCH`；需要重建/删除重传。切换 `EMBEDDING_PROVIDER`（mock↔真实）同理。
- **`RETRIEVAL_CANDIDATE_K` 小于 `topK`**：服务端自动提升到 `max(config.candidateK, topK)`；`RETRIEVAL_MAX_TOP_K` 在配置校验时要求 ≥ `RETRIEVAL_DEFAULT_TOP_K`。
- **`documents/:id` 状态查询**：没有单独的 `/status` 子路由；用 `GET /api/documents/:id`，响应为 `{ document }`（列表接口为 `{ documents }`）。
- **并发/一致性**：SQLite 单连接同步 API（`BEGIN IMMEDIATE` + 嵌套 SAVEPOINT）；embedding 网络调用在事务外进行，写入与激活在同一事务；同进程 Node 单线程事件循环下请求并发交错，事务边界提供一致性。跨进程并发不在支持范围。
- **上传并发**：写完文件后在 `BEGIN IMMEDIATE` 事务内再次检查幂等键/同内容 active 文档，命中则删除本次文件并复用；并发同内容/同 `Idempotency-Key` 只建一篇（integration 已测）。并发两次 `DELETE` 可能都返回 `deleted:true`，但清理幂等、结果正确。
- **候选池与 live 校验**：检索候选先截到 `candidateK`，之后才按 chunkId 读取 active+completed 行；若池内出现刚被删/退役的候选，**不会从池外补位**，这一次可能少于 `topK`。正常无并发删除时不会出现。
- **历史选择**　优先选取最近一条消息，再按条数与 token 预算向前取。最后移除开头孤立的助手消息和末尾未得到回复的提问，结果可能为空。
- **`requestId` 残留**：见 §11.1“请求关联”行；provider HTTP 日志与 retrieval combine 日志未带 requestId，但 job/服务日志可关联。
- **API 无 `candidateK` 请求字段**：服务端按 `max(RETRIEVAL_CANDIDATE_K, topK)` 决定；`topK` 请求上限来自配置（默认 20），UI 控件范围与 `/api/status` 一致。
- **`traceId`**：`RETRIEVAL_TRACES_ENABLED=false` 时为 null；写入失败不影响检索（返回 null）。trace 只存 `queryHash(query)`（原始问题）与 `queryUsedHash`（实际检索 query）及内部 ID/分数；**不存**原始 query 或正文。
- **上传文件与 `safeFilename`**：存储名 = `<docId>_<sha256(file)[:24]><ext>`；`displayName` 仅展示用。`validateUpload().safeFilename` 是哈希文件名片段。
- **PDF 页码**：`pdf-parse` 逐页文本用于提取页码（实现见 `src/lib/parsing`）；扫描/不可提取页面会跳过；跨页 chunk 用 `pageStart/pageEnd`，单页时也带 `pageNumber`。

---

## 12. 开发与目录结构

```text
.
├── README.md
├── 函数方程.md                    # 算法公式、手算示例、函数→方程映射（核心交付）
├── 函数与算法规格.md              # 函数接口、调用顺序和缓存规则
├── 运行结果报告.md                # 检索与输入用量评测、复现步骤
├── 编程机会.md                    # 需求参考
├── docs/ACCEPTANCE.md             # 验收清单与偏差
├── .env.example
├── package.json / package-lock.json
├── next.config.ts / tsconfig.json / vitest.config.ts
├── data/                          # 运行时数据（gitignored；默认 DATA_DIR）
├── scripts/                       # e2e.ts、reindex.ts、fixture 生成等
├── tests/                         # vitest 单元/集成测试与 fixtures
└── src/
    ├── instrumentation.ts         # Next 启动钩子（启动 worker 等）
    ├── app/
    │   ├── layout.tsx / page.tsx / globals.css
    │   ├── icon.svg
    │   └── api/
    │       ├── knowledge-bases/route.ts
    │       ├── knowledge-bases/[id]/documents/route.ts
    │       ├── knowledge-bases/[id]/search/route.ts
    │       ├── knowledge-bases/[id]/chat/route.ts
    │       ├── knowledge-bases/[id]/conversations/route.ts
    │       ├── documents/[id]/route.ts
    │       ├── documents/[id]/retry/route.ts
    │       ├── documents/[id]/reindex/route.ts
    │       ├── conversations/[id]/route.ts
    │       ├── retrieval-traces/[id]/route.ts
    │       └── status/route.ts
    ├── components/                # 工作台 UI（知识库/上传/文档/聊天/引用/设置）
    └── lib/
        ├── config/                # index.ts: 环境变量解析；limits.ts: 前后端共享范围
        ├── domain/                # types.ts / errors.ts / degradation.ts / ids.ts
        ├── parsing/               # PDF/DOCX/TXT/MD 解析、规范化、语言识别、类型检测
        ├── chunking/              # tokenizer(gpt-tokenizer)、原子片段、切分、去重、hash
        ├── providers/             # types / openai / mock / http（重试超时）/ embedding（批处理）/ index（工厂）
        ├── retrieval/             # tokenize / math / bm25 / dense / compatibility / rrf / combine / hybrid / hyde / rewrite / options / index
        ├── rag/                   # evidence / prompt / generation / citations / index
        ├── storage/               # db / schema / knowledgeBaseRepo / documentRepo / chunkRepo / vectorStore /
        │                          # bm25Store / versionRepo / conversationRepo / jobRepo / traceRepo
        ├── services/              # documentService / indexingService / deletionService / searchService / chatService / conversationService
        ├── jobs/                  # worker.ts（进程内轮询、恢复）
        ├── observability/         # logger.ts（JSON 日志、requestId）
        ├── api/                   # contracts.ts（Zod schema + DTO）、http.ts（runRoute/parseJsonBody）
        └── runtime.ts             # 组装 config + providers + modelStatus
```

> 目录以实际仓库为准；上面省略了 `src/app` 页面/组件的逐个文件。当前 `scripts/reindex.ts`、`scripts/e2e.ts`、`tests/**` 与 `src/app/{layout,page,globals.css}` 均已落盘；具体覆盖以 [docs/ACCEPTANCE.md](./ACCEPTANCE.md) 为准。

### 12.1 常用开发命令

```bash
npx vitest run tests/bm25.test.ts     # 只跑某文件
npx tsc --noEmit                      # 类型检查
npm run dev                           # 开发服务器
npm run build && npm run start        # 生产构建
curl -s http://127.0.0.1:3000/api/status | jq .   # 查看模型状态与参数
```

调试检索：`POST /api/knowledge-bases/:id/search`（只看检索、不生成答案）→ 用返回的 `traceId` 调 `GET /api/retrieval-traces/:id` 看 `sourceRanks` 与 `rrfParams`。调试聊天：`POST /api/knowledge-bases/:id/chat`，再用 `GET /api/conversations/:id` 看消息快照。

---

## 13. 验收对照

- 2026-12-17 的验收记录与已知偏差见 [docs/ACCEPTANCE.md](./ACCEPTANCE.md)。
- 算法公式、默认参数、手算示例、状态机、错误码与“规格函数 → 实现函数”映射：见 [`函数方程.md`](../函数方程.md)。
- 本手册已覆盖：安装运行、环境变量、支持格式、检索模式与降级、索引重建、数据位置与清理、API、测试方式、已实现/未实现与已知限制。
