# 验收对照与偏差记录

> 对照对象：`编程机会.md` §10 验收标准、`函数与算法规格.md` §29 函数完成核对表（并覆盖 §19/§21–§27 的关键约束）。
> 复核基线：2026-12-17（Asia/Shanghai），代码以**独立审查修复后**的最终工作区为准（最终计数 15 文件 / 314 tests）；环境 Node v26.5.0 / npm 11.17.0。
> **验证边界**：当前环境没有真实 LLM / embedding API key。已验证的是 **mock provider + 真实 SQLite/FTS5/向量扫描 + 服务层/API/脚本** 的路径与单元测试；**未验证**真实 OpenAI 兼容服务的端到端；未做**仓库内**浏览器自动化（`npm run e2e` 是 HTTP/API 级；页面级由 ui-dev 的 Playwright headless 自测，脚本不在仓库内）。不要把 mock 结果表述为真实模型能力。

状态图例：**✅ 已实现并验证** ｜ **🟡 部分实现/接口预留/验证不完整** ｜ **⬜ 未实现（规格允许不在 MVP）** ｜ **⚠ 已知偏差或需留意**。

---

## 1. 《函数与算法规格.md》§29 函数完成核对表

| # | §29 清单项 | 状态 | 实现位置（`src/lib/**` 等） | 测试 / 验证 |
|---|---|---|---|---|
| 1 | 配置加载、运行时 schema 校验、错误映射、request ID | ✅ | `config/index.ts: loadConfig/getConfig/getModelStatus`（含 **baseUrl 合法性校验**）；`config/limits.ts`；`api/contracts.ts`（Zod schema + DTO）；`domain/errors.ts`（`AppError/errorEnvelope`）；`api/http.ts: runRoute/parseJsonBody/parseIdParam`；`observability/logger.ts: newRequestId`；`storage/db.ts: ensureMigrations`（`jobs.request_id`） | `tests/config.test.ts`（**14**，含非法 baseUrl → `INVALID_CONFIG`、尾斜杠去除）；`tests/upload.test.ts`；`tests/retrieval.test.ts: validateSearchOptions`；`tests/integration.test.ts`（不存在资源 404、错误码、`job.requestId` 落库）；e2e 错误 envelope/`x-request-id`/`mockMode` |
| 2 | 上传校验、类型识别、安全保存、文档状态机 | ✅ | `services/documentService.ts: validateUpload/sanitizeDisplayFilename/createDocumentJob`（`ctx.requestId`、事务内二次去重、唯一约束回读）、`retryFailedDocument`、`requestRebuildDocumentIndex`；`parsing/detect.ts: detectDocumentType`；`storage/documentRepo.ts`（状态条件更新）；`services/deletionService.ts` | `tests/upload.test.ts`（5）；`tests/parsing.test.ts: detectDocumentType`；`tests/integration.test.ts`（**15**：上传→completed、failed→retry、删除、**并发上传同内容/同 Idempotency-Key 只建一篇**） |
| 3 | PDF/DOCX/TXT/Markdown 解析、文本规范化、空文档判定 | ✅ | `parsing/{extract,pdf,docx,text,normalize,language,validate,detect}.ts`；`PARSER_VERSION="1.0.0"` | `tests/parsing.test.ts`（40）：PDF 页码/加密/扫描件、DOCX、TXT 编码（UTF-8/BOM/UTF-16/GB18030）、Markdown、规范化、上限、U+FFFD；`tests/chunking.test.ts` PDF fixture 端到端 |
| 4 | tokenizer、chunk 切分、token 上限验证、页码来源元数据 | ✅ | `chunking/tokenizer.ts`（`countTokens/encodeTokens/takeTokenTail/splitTextByTokens`、`TOKENIZER_VERSION`）；`chunking/split.ts`（`splitIntoChunks/deduplicateChunks/chunkConfigHash`）；`domain/ids.ts: makeChunkId` | `tests/chunking.test.ts`（32）：真实 BPE 计量、中文无空格、overlap 收缩、长句 token 窗口、UTF-16 偏移/代理对、跨页页码、标题栈、PDF、去重、确定性；`tests/integration.test.ts` chunk 不变量 |
| 5 | embedding provider、批处理、维度校验、模型兼容检查 | ✅ | `providers/types.ts`（接口 + `isMock`）；`providers/mock.ts`、`openai.ts`、`http.ts`、`embedding.ts: embedChunks`；`providers/index.ts`；`retrieval/math.ts: validateEmbedding`；`retrieval/compatibility.ts` | `tests/embedding.test.ts`（15：批/并发/拆批/数量/维度/NaN/零向量）；`tests/providers.test.ts`（41：超时/重试/429/401/响应校验/脱敏）；`tests/retrieval.test.ts: checkEmbeddingCompatibility`；`tests/integration.test.ts` mismatch |
| 6 | BM25 tokenizer/索引/检索，中文分词路径明确 | ✅ | `retrieval/tokenize.ts: tokenizeForBm25`；`storage/bm25Store.ts: upsertBm25Documents/findBm25CandidateChunkIds/getBm25Postings/getBm25CorpusStats`；`retrieval/bm25.ts: bm25Search` | `tests/bm25.test.ts`（11）：手算分数、中文 `Intl.Segmenter`、停用词、FTS5 仅候选、tie-break；`tests/chunking.test.ts` 真实 `Intl.Segmenter` 环境；`tests/integration.test.ts` BM25 命中 |
| 7 | vector store upsert/search/delete 和 active index 过滤 | ✅ | `storage/vectorStore.ts: sqliteVectorStore/upsertVectors/searchVectors/deleteVectorsByDocument/deleteVectorsByVersion`；查询 JOIN active 版本 + completed 文档 | `tests/retrieval.test.ts: denseSearch`（含 active 过滤/阈值/排序/缺失 chunk）；`tests/integration.test.ts` Dense/Hybrid；删除后不可检索 |
| 8 | dense 检索、RRF hybrid、固定 HyDE 流程、模式路由 | ✅ | `retrieval/dense.ts`、`rrf.ts`、`hybrid.ts`、`hyde.ts`、`combine.ts`、`index.ts: retrieve` | `tests/retrieval.test.ts`（39）；`tests/rrf.test.ts`（9）；`tests/hybrid.test.ts`（11）；`tests/hyde.test.ts`（21）；`tests/integration.test.ts` 四模式；e2e 四模式 + `sourceRanks`/trace |
| 9 | history selection、rewrite、rewrite 失败回退 | ✅ | `retrieval/rewrite.ts: selectRecentHistory/rewriteQuery/validateRewrite/prepareRetrievalQuery` | `tests/rewrite.test.ts`（35）：历史选择/预算/裁剪；保守校验（数字/拉丁/引号/否定/比较/格式）；失败/空/超时/无历史/关闭开关；`tests/integration.test.ts` rewrite 开关 |
| 10 | evidence 预算、提示构造、RAG 结构化输出、引用校验 | ✅ | `rag/evidence.ts`；`rag/prompt.ts`；`rag/generation.ts`（`generateGroundedAnswer` + `assertAnswerLength`）；`rag/citations.ts`；`services/chatService.ts`（**生成后 evidence 复验**、`EVIDENCE_REMOVED_DURING_GENERATION`） | `tests/rag.test.ts`（**23**，含修复后答案长度再校验）；`tests/integration.test.ts` Chat 引用/无证据/rewrite；e2e Chat 引用/无证据；`tests/rag.test.ts` 修复/移除标记/预算/quote |
| 11 | 文档/知识库/会话 API，用户界面状态与来源展示 | ✅（构建 + 代码审阅 + ui-dev 的 Playwright 自测；非仓库自动化） | `src/app/api/**/route.ts` 12 个路由文件；`services/*`；`src/app/{layout,page,globals.css}`；`src/components/*`（Workspace/Sidebar/DocumentsPanel/ChatPanel/ChatMessage/Composer/SearchDebugPanel/AppHeader/…）；`format.ts`（组合降级标签、`NO_EVIDENCE_ANSWER_TEXT`、warning 文案）；`DocumentsPanel.tsx`（`deleting` 的“重试删除”） | `tests/ui-format.test.ts`（**3**）；`npx tsc --noEmit`；`npm run build`；`npm run e2e`（HTTP 级）；`tests/integration.test.ts`；UI 页面级由 ui-dev 用 Playwright headless 自测（非仓库脚本） |
| 12 | 索引重试/启动恢复/删除竞态/版本切换/数据清理 | ✅（恢复/竞态部分为逻辑+单测/集成，非故障注入压力测试） | `services/indexingService.ts: runIndexingJob`（requestId 日志）；`services/documentService.ts: retryFailedDocument/requestRebuildDocumentIndex`；`services/deletionService.ts`；`storage/{versionRepo,jobRepo,chunkRepo,bm25Store,vectorStore}.ts`（`jobs.request_id`）；`jobs/worker.ts` | `tests/integration.test.ts`（15）：alreadyUpToDate/重建切换/旧版本清理、failed→retry、删除幂等/清理、mismatch、并发上传、`job.requestId` 落库；e2e 重启持久化+mismatch；崩溃恢复与并发删除竞态没有专门自动化用例（见 §5） |
| 13 | README、环境变量示例、已知限制和真实模型配置说明 | ✅ | `README.md`、`.env.example`、`函数方程.md`、本文件 | README 已覆盖安装/环境变量/真实与 mock 配置/检索模式/降级/重建/数据与删除/API/测试/限制；`.env.example` 与 `config/index.ts` 对齐；**未在真实 key 下验证** |

**§29 结论**：13 项均有对应实现并给出验证方式；无“空壳函数冒充完成”。未接/预留项（reranker、跨 chunk 合并、KB 删除等）在 §4 明确列出。

---

## 2. 《编程机会.md》§10 验收标准

| # | 验收标准 | 状态 | 证据 / 说明 |
|---|---|---|---|
| 1 | 新用户按 README 可启动应用 | ✅（构建/服务启动已验证；未做干净机 `npm install` 复现） | README §3–§4；`npm run build` 退出 0、0 warning（Next.js 16.5.3 输出 14 条路由）；`npm run e2e` 自起 `next dev`（临时 DATA_DIR/随机端口/mock）通过 61/61；生产 `next start` + `GET /` 200 + e2e 56/56；`node_modules` 在本工作区已安装，未从零重复安装 |
| 2 | 上传支持文件后状态最终 completed、可查看列表 | ✅（mock 索引） | `scripts/e2e.ts` 上传 TXT/MD（+ fixtures 可用时 PDF/DOCX）→ 轮询 `queued→processing→completed`；`tests/integration.test.ts` 上传+异步索引+列表、**并发上传只建一篇**；`tests/upload.test.ts`/`tests/parsing.test.ts` 校验与解析 |
| 3 | 提问回答含可点击/可展开的引用，引用来自所示文件 | ✅（mock 生成；真实模型未验证） | `tests/integration.test.ts` Chat 回答/引用落库；`scripts/e2e.ts` Chat 引用、`quote` 来自 chunk、引用 chunkId 存在；UI `ChatMessage.tsx` 引用卡片（文件名/页码/quote 展开）；`validateCitations` 只接受 evidence 内 ID、元数据取 DB；生成后复验 evidence 仍 live，失效则固定无证据回复（`EVIDENCE_REMOVED_DURING_GENERATION`） |
| 4 | BM25、Dense、Hybrid 均可单独运行；Hybrid 融合逻辑正确且可追踪 | ✅ | `tests/bm25.test.ts`、`tests/retrieval.test.ts`、`tests/hybrid.test.ts`、`tests/rrf.test.ts`；`tests/integration.test.ts` 四模式 + `sourceRanks`；`scripts/e2e.ts` 四模式 + trace 取回；`GET /api/retrieval-traces/:id` |
| 5 | HyDE 与 Query rewrite 开启时流程生效，关闭时不调用对应步骤 | ✅（mock 下验证） | `tests/hyde.test.ts`（HyDE 固定流程、假设文档不进 hits、失败回退）；`tests/rewrite.test.ts`（关闭不调 LLM、无历史不调、开关/回退）；`tests/integration.test.ts` rewrite 开关；`scripts/e2e.ts` rewrite 与 HyDE；**真实 LLM 调用路径未验证** |
| 6 | 无相关资料时明确说明证据不足，不编造文档事实 | ✅（已覆盖“无命中”；“有命中但不相关”靠 prompt/阈值，不保证） | `chatService`: `filtered.length===0` 直接返回 `当前资料中未找到相关内容。`（不调 LLM）；`tests/integration.test.ts` 无相关资料→固定回复；`tests/rag.test.ts` 无 evidence 不调 LLM；`scripts/e2e.ts` 无证据检查。**注意**：有 hit 时是否作答由受约束 prompt（真实模型）或 mock 的词项交集守卫决定；未启用 `MIN_DENSE_SCORE` 时无“相关性”硬阈值，不能保证模型不误答（见 §4） |
| 7 | 删除文档后其内容不再出现在检索结果中 | ✅ | `tests/integration.test.ts` 删除后索引数据/检索结果消失、幂等；`scripts/e2e.ts` 删除后 BM25/Dense 均无该文档；`deletionService` 先 `deleting` 排除、再清理；外键/显式清理；删除后 `vectors/bm25_docs/chunks` 无残留（集成断言） |
| 8 | 解析失败、缺密钥、模型超时等有清晰错误状态，不导致应用崩溃 | ✅（超时/缺 key 以单测/stub 验证，非真实网络） | `tests/parsing.test.ts`（损坏/加密/空/扫描/伪装）；`tests/providers.test.ts`（超时→`MODEL_TIMEOUT` 504、429、401、5xx 重试耗尽）；`tests/integration.test.ts` 未配置 embedding→failed→retry、404/409；`tests/upload.test.ts`；`tests/config.test.ts` 非法 baseUrl → `INVALID_CONFIG`；e2e 错误 envelope；`runRoute` 兜底未知异常→`INTERNAL_ERROR`。缺真实 provider 超时端到端验证 |
| 9 | README 说明安装运行、环境变量、支持格式、检索模式、索引重建和已知限制 | ✅ | `README.md` §1–§13；`.env.example`；`函数方程.md`；`docs/ACCEPTANCE.md` |

---

## 3. 关键规格约束的逐项核对（§19/§21–§27）

| 约束 | 状态 | 落点 / 证据 |
|---|---|---|
| 统一“分数越大越相关”；不使用 FTS rank 负值；RRF 不相加原始分；cosine 不做 `1-distance` | ✅ | `retrieval/bm25.ts`（自算公式）；`rrf.ts`；`dense.ts`/`vectorStore.ts`（直接 cosine，夹紧 `[-1,1]`）；`tests/bm25.test.ts`、`tests/rrf.test.ts`、`tests/retrieval.test.ts` |
| Chunk 边界（§21）：稳定顺序、非空、合法 ID、token 上限、页码可追溯、`pageStart/pageEnd`、单页 `pageNumber`、偏移单位明确 | ✅ | `chunking/split.ts`、`tokenizer.ts`；`tests/chunking.test.ts`（32 项）；`tests/integration.test.ts` chunk 不变量。偏移为 UTF-16 code unit；跨页只给 `sourceLocations` 页内偏移；单页无页码的 DOCX/TXT/MD 给单页偏移但不伪造页码 |
| BM25 中文分词路径明确、索引/查询同配置（含停用词开关） | ✅ | `tokenize.ts`（`Intl.Segmenter`，NFKC+小写+停用词）；manifest 的 `bm25TokenizerVersion` 带 `;stopwords=on\|off`；`indexingService.bm25VersionForConfig` + `documentService.isActiveManifestCurrent` 同步；`tests/bm25.test.ts`、`tests/chunking.test.ts` |
| FTS5 仅候选；中文检索不依赖空格切词 | ✅ | `storage/schema.ts`（`chunk_fts` tokens 预分词）、`bm25Store.ts`；`bm25.ts` 注释+`tests/bm25.test.ts` |
| Dense 兼容性：模型名与维度都必须一致（不能只看维度）；`INDEX_MODEL_MISMATCH` | ✅ | `compatibility.ts`（`checkEmbeddingCompatibility`、`assertActiveEmbeddingCompatibility`）；`tests/retrieval.test.ts`（同名不同维度、不同模型同维度、多模型混合、fallback true/false）；`tests/integration.test.ts`；e2e |
| 兼容性 mismatch 可显式 BM25 回退；默认不静默回退 | ✅ | `retrieval/index.ts`（dense 分支）、`combine.ts`；`tests/retrieval.test.ts`、`tests/hybrid.test.ts`、`tests/hyde.test.ts`；e2e（mismatch 409、allowBm25Fallback=true 降级） |
| Hybrid 并行、预取 `candidateK`、RRF 后 topK；单路失败降级；双路失败报错 | ✅ | `hybrid.ts`、`combine.ts`；`tests/hybrid.test.ts`（11）；`tests/integration.test.ts` Hybrid；e2e |
| HyDE 固定流程（假设 doc dense + 原 query BM25 + RRF）；假设 doc 不进 evidence；失败回退 hybrid；LLM 未配置直接报错 | ✅（按 lead 确认的显式规则） | `hyde.ts`、`retrieval/index.ts`；`tests/hyde.test.ts`（21）；`tests/integration.test.ts` HyDE；e2e |
| Query rewrite 顺序（rewrite→HyDE/检索）、最近 6 条+1500 token、user 开头/assistant 结尾、至少保留 1 条、保守校验、失败回退 | ✅ | `rewrite.ts`；`searchService.ts`/`chatService.ts`；`tests/rewrite.test.ts`（35）；`tests/integration.test.ts` |
| 证据只取完整 chunk；预算 6000；`citationId C1..`；不截断 | ✅ | `rag/evidence.ts: fitEvidenceToTokenBudget`；`tests/rag.test.ts`；`tests/integration.test.ts` |
| 引用校验：仅 evidence 内 chunk/citation；最多一次格式修复 + 最多一次引用修复；仍失败移除标记并 warning；元数据仅 DB；quote ≤320 code points 前缀；**修复后再次校验答案长度** | ✅ | `rag/generation.ts`（`assertAnswerLength`）、`rag/citations.ts`；`tests/rag.test.ts`（**23**，含修复后超长被拒绝）；`tests/integration.test.ts` Chat |
| 无证据固定回复不调 LLM；**生成期间 evidence 失效** → 丢弃答案 + 固定回复 + `EVIDENCE_REMOVED_DURING_GENERATION`；失败不保存半截 assistant；user 消息保留 + failed 占位 | ✅（evidence 失效分支无专门并发测试） | `chatService.ts`（`NO_EVIDENCE_ANSWER`、`liveEvidence` 复验、catch→failed）；`tests/rag.test.ts`、`tests/integration.test.ts`；`tests/ui-format.test.ts` 覆盖该 warning 文案 |
| 并发上传幂等/去重（同内容 / 同 `Idempotency-Key` 只建一篇） | ✅ | `documentService.createDocumentJob`（`BEGIN IMMEDIATE` 事务内二次检查 + 唯一约束回读）；`tests/integration.test.ts` 第 15 项 |
| 文档状态机与 attempt 条件写；retry 新 attempt；删除竞态（先 deleting、job cancel、worker 检查点）；`deleting` 可在列表显示/重试删除 | ✅（并发故障注入未自动化） | `documentRepo.ts` 条件 UPDATE、`indexingService.assertJobStillValid`、`deletionService.ts`、`jobRepo.ts`；`tests/integration.test.ts` retry/删除；e2e 删除；UI `DocumentsPanel` 的“重试删除”；竞态靠同步 SQLite/事务边界 + 代码审阅 |
| 版本 `building→active→retired`；激活事务/数量校验；失败保留旧 active；旧版本清理；`alreadyUpToDate` | ✅ | `indexingService.runIndexingJob`、`versionRepo.ts`、`documentService.requestRebuildDocumentIndex`；`tests/integration.test.ts`（alreadyUpToDate、新版本切换与清理）；e2e 重启持久化 |
| 崩溃恢复（running→queued、processing→queued、清理 building/retired、继续 deleting）；恢复失败下个 tick 重试 | ✅（无专门故障注入测试） | `jobs/worker.ts: recoverOnce`（返回 boolean；失败不认领 job、复位重试）、`versionRepo.purgeAllBuildingVersions/purgeRetiredVersions`、`deletionService.cleanupDeletingDocuments`；e2e 重启（正常停止后的持久化）不是强杀恢复；逻辑/幂等性以代码审阅为主 |
| 会话：归属校验；先读历史再存 user；顺序稳定；rewrite 不读并发草稿；新旧消息持久化 | ✅（单请求单线程假设；并发 chat 可交错，见 §4.3） | `chatService.ts`、`conversationRepo.ts`（`seq` 递增、单事务 append）、`selectRecentHistory`；`tests/integration.test.ts` 会话/引用/历史；`tests/rewrite.test.ts` 历史选择 |
| 错误码最低集合 + envelope + HTTP 映射；`loadConfig` 校验 provider baseUrl | ✅（`CITATION_VALIDATION_FAILED` 仅 warning） | `domain/errors.ts`（全部最低集合 + 扩展：`TRACE_NOT_FOUND/MODEL_AUTH_FAILED/ANSWER_GENERATION_FAILED/INVALID_CONFIG/CONFLICT`）；`config/index.ts`（baseUrl http(s) 校验 + 去尾斜杠）；`api/http.ts`；`tests/config.test.ts`（14）/`integration`/e2e；详见 §4 |
| 日志/追踪不泄漏密钥或完整正文；trace 只存哈希与 ID；`requestId` 贯穿 job/worker/索引日志 | ✅（provider HTTP 与 retrieval combine 日志仍缺 requestId，见 §4.3） | `logger.ts`、`traceRepo.ts`、`jobs.request_id`（`schema.ts`/`db.ensureMigrations`/`jobRepo.ts`）、`worker.ts`/`indexingService.ts` 日志；`tests/integration.test.ts` 断言 `job.requestId`；e2e trace |
| 数据位置/删除/清空、上传安全（路径穿越、扩展名/签名、大小） | ✅ | `documentService.validateUpload`、`createDocumentJob`（`<docId>_<sha256[:24]><ext>`，`wx` 0600）、`deletionService`（仅 uploads 目录内才删文件）；`tests/upload.test.ts`；README §6 |
| 不把 mock 冒充真实：UI/状态/响应显式标注 | ✅ | `getModelStatus.mockMode`、`/api/status`、Search/Chat `mockMode`、`AppHeader.tsx` 模拟横幅、`LLM_PROVIDER=mock` 显式启用；`tests/config.test.ts`；`scripts/e2e.ts` 断言 mockMode |
| README `.env.example` 与 `config/index.ts` 一致 | ✅ | 逐项核对过默认值/范围（见 README §5）；`tests/config.test.ts` 覆盖默认与非法值 |

---

## 4. 已知偏差、设计取舍与限制

> 这里区分“有意取舍（符合规格允许范围）”与“规格写到了但实现不同/未做”。实现与文档均按实际代码写，不夸大。

### 4.1 与规格文字不同但语义可对上的实现取舍

1. **`Result<T>` → 抛 `AppError` 异常**（§0/§1 通用类型）。成功直接返回值，失败 `throw AppError`；API 层统一 envelope。所有函数职责未少；`validateRewrite` 等纯函数按规格“不抛错”返回回退结果。映射见 `函数方程.md` §1.5。
2. **FTS5 只做候选，不用其 `rank`/`bm25()`**（§22 允许）。`chunk_fts` 存预分词 token 串；`df`/`tf`/`doc_len`/`N`/`avgdl` 自建表 + TS 按 Okapi 公式计算；`k1=1.2,b=0.75` 可配置。这是为避免 FTS5 固定参数/负值方向不符的**有意选择**，并非“只做关键词检索”。
3. **Dense 精确扫描，无 ANN/向量扩展**（§13/§19 允许轻量本地实现）。Float32 BLOB 存储、Float64 计算 cosine；`O(N·d)`，面向中小规模。
4. **`rerankHits` 仅接口预留，未接入**（§10 允许 MVP 不接重排）。`Reranker` 接口与 `rerankHits` 失败回退原序已写；服务层没有调用点，`rerankStatus` 恒 `"none"`。UI trace 不会显示 rerank 步骤（不适用）。
5. **无跨 chunk 合并**（§10 “尽量合并”为可选）。证据是完整单 chunk；只做同文档规范化重复文本去重（保最高排名）与索引前 `deduplicateChunks` 完全同文合并；不做相邻 chunk 拼接/摘要/token 级裁剪。
6. **`CITATION_VALIDATION_FAILED` 不抛错，只用 warnings 标注**（§24 允许“移除标记并标注校验失败或不返回答案”）。`errors.ts` 仍定义该码（最低集合要求“至少定义”）；`ChatResponse.warnings` 取值 `CITATION_VALIDATION_FAILED` / `CITATION_SOURCE_MISSING` / `EVIDENCE_BUDGET_INSUFFICIENT` / `EVIDENCE_REMOVED_DURING_GENERATION`。实际响应仍 200，但带有明确 warning；若需要硬失败，可加配置（当前未做）。
7. **`maxConversationMessages=500`、`maxMessageSeq=100000` 已定义未强制**。`appendMessage` 只递增 `seq`，不检查上限；实际限制来自请求长度、单次回答长度、会话可删除等。这是已知取舍（规格 §9 要求合理限制，但未指定会话长度硬上限）。
8. **`selectRecentHistory` 至少保留最新 1 条**：即使单条消息超过 `REWRITE_HISTORY_TOKEN_BUDGET` 也完整保留它并停止向前取（之后不会再加更旧消息）。这是为避免“最新一轮完全丢失”而定的规则；其余消息严格满足预算。`tests/rewrite.test.ts` 有覆盖。
9. **`allowBm25Fallback` 仅针对 `INDEX_MODEL_MISMATCH`**：普通 dense 路由失败在 hybrid/hyde 中自动降级，但在 `dense` 模式下不回退（直接报错）；mismatch 默认也不回退，只有显式 `allowBm25Fallback=true` 才 BM25-only（mode 仍 `dense`，hits.source=`bm25`，degraded=true）。这是按 §14/§23 的精确化。
10. **HyDE 未配置 LLM 直接 `MODEL_NOT_CONFIGURED`**，不走 hybrid 回退（hybrid 回退只发生在“已配置但生成失败”）。符合 §19 “可返回可操作错误或按明确规则退化，绝不伪造”。
11. **`validateRewrite` 用保守启发式且英文功能词也按拉丁词要求保留**（长度≥2 的拉丁 token 全部保留）。按当前口径，英文问题若改写了功能词会保守回退原问题——偏保守但不会改变意图；无法证明语义等价。校验优先级（实现与测试）：格式 → 否定词 → 比较条件 → 引号实体 → 拉丁词/型号 → 数字/日期（先命中者决定 `validationIssue`）。
12. **`alreadyUpToDate` 不实际重新 embed**：只比 manifest 字段；远端同名模型权重变化无法感知（预期局限）。`EMBEDDING_DIMENSIONS` 未声明时 AU 不比维度（但 dense 查询兼容性会以实际查询向量维度比对 manifest 维度）。
13. **检索追踪不存原文**：`query_hash`=原始 query 的 `SHA256("query:"+trim)[:24]`，`query_used_hash`=实际检索 query 的哈希（rewrite 后）；`sourceRanks.sources` 只汇总带 `sourceRanks` 的融合命中，单路模式下该部分为空但 `fusion[]` 仍有 chunkId/rank/score/source；`rrfParams` 在所有模式都记录（单路时未实际使用）。无原始 query/正文/prompt。
14. **`documents/:id` 无独立 `/status` 子路由**：状态用 `GET /api/documents/:id` → `{document}`；列表为 `{documents}`；另有 `retry`、`reindex`（规格未列，属额外能力）。
15. **搜索请求不接收 `candidateK`**：`SearchRequest` Zod strict；`candidateK` 始终由配置与 `topK` 推出 `max(RETRIEVAL_CANDIDATE_K, topK)`（`validateSearchOptions` 内部支持但 API 不暴露）。`request schema` 中 `allowBm25Fallback` 是比最低契约多出的字段（默认为 false）。
16. **`hitCount` = 过滤去重并截 topK 后的命中数**（不是证据条数/引用数）。无命中或预算不足时可能 `hitCount>0` 但 `citations=[]`（后者带 `EVIDENCE_BUDGET_INSUFFICIENT`）；生成期间 evidence 失效时同样可能 `hitCount>0`、`citations=[]`（带 `EVIDENCE_REMOVED_DURING_GENERATION`）。
17. **不提供 KB 删除/改名、文档改名/下载、会话改名**：规格 API 最低集合未要求；会话“清空”在 UI 是删除当前会话（`DELETE /api/conversations/:id`）；没有“清空全部数据”按钮，需停服后删除 `DATA_DIR`（README §6.2）。
18. **上传为单文件请求**：UI 多选是逐个 POST（每个文件 1 个请求/1 个 Idempotency-Key），不是 multipart 多文件；`POST /documents` 只读 `file` 字段。同知识库内同显示名+同内容 hash 且 queued/processing/completed → 复用既有文档（`deduplicated:true`）；failed 文档重传会新建记录（或对该文档 retry）。**并发上传已修**：写完文件后在 `BEGIN IMMEDIATE` 事务内二次检查幂等键/同内容 active，命中则删本次文件并复用；唯一约束冲突按幂等键回读兜底；并发同内容/同 Idempotency-Key 只建一篇（integration 第 15 项）。
19. **`selectRecentHistory` 的“最近 6 条”是消息条数**（user/assistant 各算一条），不是“轮”；`REWRITE_HISTORY_MESSAGES=6`。Chat 先读历史再存当前 user 并传 `priorChat`；Search 带 `conversationId` 时读全部 ok 消息；两者都经过同一 `selectRecentHistory`。
20. **检索到的 hit 在取 chunk 前再次验证 live（active+completed+KB）**；若候选池（`candidateK` 内）有失效项，当前实现**不会**从池外补位，可能返回少于 `topK` 条（`bm25.ts` 的 `pool = scored.slice(0, candidateK)`、`dense.ts` 的 `filtered.slice(0, candidateK)` 之后才取 live chunk）。正常无并发删除时不会出现；属边界行为。
21. **错误码比最低集合多**：`TRACE_NOT_FOUND`、`MODEL_AUTH_FAILED`、`ANSWER_GENERATION_FAILED`、`INVALID_CONFIG`、`CONFLICT`；`EMBEDDING_FAILED`/`INDEX_FAILED` 等调用点可覆盖默认 `retryable`。`CITATION_VALIDATION_FAILED` 未抛出（见 4.1.6）。
22. **模型未配置**：`/api/status` + UI 横幅 + 明确 `MODEL_NOT_CONFIGURED`（503）；上传仍可保存但索引失败为 `failed`；缺少模型时不会以 mock 结果冒充（mock 必须显式配置）。`LLM_PROVIDER`/`EMBEDDING_PROVIDER` 显式 `openai-compatible` 但缺 key/model 时有效 provider 为 `none` 并给 warning（`config/index.ts`）。
23. **检索算法层的空 query 返回 `[]`**，API 层返回 400 `INVALID_REQUEST`；全停用词 BM25 返回 `[]` 不报错；HyDE/hybrid 空 query 返回空结果且不检查 LLM/embedding 配置。
24. **`MIN_DENSE_SCORE` 只作用于 Dense 路的 cosine 原始分**（含 HyDE 的 `hyde_dense`），不作用于 BM25 或 RRF 融合分；默认关闭。
25. **`BM25_STOPWORDS_ENABLED` 已纳入 manifest**（`bm25TokenizerVersion` 带 `;stopwords=on|off` 后缀）→ 切换后 `alreadyUpToDate=false`，重建即可。`BM25_TOKENIZER_VERSION` 输出常量本身仍是固定串；若直接比较该常量而非 manifest 字段，需注意带后缀（代码已统一用 `bm25VersionForConfig`/同样拼接）。
26. **`TOKENIZER_VERSION` 记录 `gpt-tokenizer@4.1.2:o200k_base`，但未记录 ICU/`Intl.Segmenter` 版本**：不同 Node/ICU 版本的中文分词可能有差异，极端情况下旧索引的 BM25 词项与新查询词项不完全一致；manifest 不会仅因此变化。属已知局限。Chunk 的 token 计量由 gpt-tokenizer 包版本决定，已纳入 `TOKENIZER_VERSION`。
27. **`pdf-parse`/`mammoth` 行为与 OCR**：PDF 只取文本层（扫描件 `NO_EXTRACTABLE_TEXT`）；DOCX/TXT/MD 是单页无 `pageNumber`，`pageCount` 取 1；`pageNumber` 只有 PDF 有（1 起始原页码）；表格/标题转成可读文本。无 OCR（明确拒绝，不假装成功）。
28. **单进程 worker**：`setInterval` + 全局状态；无跨进程锁/队列锁，建议不要多实例共享同一 `DATA_DIR`；重启恢复只针对单进程场景。启动恢复与 `worker.recoverOnce` 在首 tick 做；恢复失败不认领 job、下个 tick 重试（已修）。
29. **UI 验证方式**：`npm run build` 通过、`tsc` 通过、e2e 为 HTTP/API 级（非浏览器自动化）；另有 `tests/ui-format.test.ts`（3）覆盖纯辅助函数；页面级交互由 ui-dev 的 Playwright headless 自测（非仓库脚本）。`src/app/globals.css` 已存在并被 layout 引用。
30. **`e2e` 脚本**：`scripts/e2e.ts` 默认自起 `next dev`（临时 `DATA_DIR`、mock 环境、随机端口）并覆盖重启持久化与 embedding 模型 mismatch；`E2E_BASE_URL` 连已有服务时跳过重启/mismatch 段。**不是**真实模型验证，也**不是**浏览器 UI 自动化。
31. **生成期间 evidence 失效防护**：`chatService` 在 `generateGroundedAnswer` 返回后用 `getActiveChunksWithFilenamesByIds` 复验 evidence 仍为 active+completed；任一失效 → 丢弃已生成答案，返回 `NO_EVIDENCE_ANSWER`、`citations=[]`、`warnings=["EVIDENCE_REMOVED_DURING_GENERATION"]`，不返回/不落库已删正文（`hitCount` 仍为过滤后命中数；trace `citationChunkIds=[]`）。UI `warningLabel` 已加入该码的中文文案。
32. **修复后答案长度再校验**：`rag/generation.ts` 的 `assertAnswerLength`（`answer.length ≤ 12000`）在首次解析后、引用修复后、非法标记清理后各执行一次；修复可能把答案变长，最终返回/落库文本必须仍 ≤ 上限，否则 `ANSWER_GENERATION_FAILED`（`retryable:false`）。`tests/rag.test.ts` 第 23 项覆盖引用修复返回超长。
33. **`loadConfig` 校验 provider baseUrl**：非 mock 的 `LLM_BASE_URL` / `EMBEDDING_BASE_URL`（含 `OPENAI_BASE_URL` 回退）必须是合法 `http://`/`https://` URL，尾部斜杠会去掉，否则加载期抛 `INVALID_CONFIG`（500）；mock 内部 `mock://local` 不校验。`tests/config.test.ts` 第 14 项覆盖。`providers/openai.ts` 仍会有构造期校验（URL 解析/协议/主机）。
34. **`requestId` 贯穿**：`jobs.request_id`（可空；旧库 `db.ensureMigrations` 自动 `ALTER TABLE`）；上传/retry/reindex 路由传 `ctx.requestId` → service → `enqueueJob`；worker/`indexingService` 的 `index_job_claimed/index_progress/index_job_completed/index_job_failed/index_job_cancelled/index_job_reused_existing` 与 `document_uploaded`/重试/重建日志带 `requestId`；integration 断言 `job.requestId` 落库。**残留**：`providers/http.ts` 与 `retrieval/combine.ts` 日志没有 requestId（见 §4.3）；`latestJob` DTO 不暴露 requestId。
35. **文档列表默认 500**：`listDocumentSummaries` 默认 `limit=500`（1–500，支持 `offset`）；API 的 `limit?` 缺省为 500。>500 需分页，UI 无分页/加载更多（见 §4.3）。
36. **UI 细节**：① `deleting` 文档的“删除”按钮改为可点「重试删除」（幂等；actionError 也可重试）；② `format.degradationLabel` 改用 `domain/degradation.degradationReasonLabel`，`+` 组合原因逐段中文展示；③ 无证据固定回复且 `hitCount>0` 时不再显示“回答未标注引用”；`NO_EVIDENCE_ANSWER_TEXT` 常量与后端一致；新增 `tests/ui-format.test.ts`（3）。

### 4.2 规格明确允许不在 MVP / 未实现

| 项 | 状态 | 备注 |
|---|---|---|
| OCR（扫描 PDF 文本识别） | ⬜ 未实现 | 返回 `NO_EXTRACTABLE_TEXT`，提示扫描件不支持 OCR |
| Reranker / cross-encoder | 🟡 仅接口预留 | `Reranker`/`rerankHits` 存在但默认不接；`rerankStatus="none"` |
| 流式生成 | ⬜ 未实现 | 一次性 JSON 响应 |
| 跨 chunk 合并 | ⬜ 未实现 | 完整 chunk 证据，去重见 4.1.5 |
| 知识库删除/改名、文档改名/下载 | ⬜ 未实现 | 规格最低 API 没有要求；有删除文档/删除会话 |
| 多用户认证 / 多租户 | ⬜ 未实现 | 单机单用户；仍按 `knowledgeBaseId` 过滤，但不是安全边界/认证 |
| 分布式 worker / 多进程队列 | ⬜ 未实现 | 进程内 worker + jobs 表；单进程假设 |
| Web 抓取、Agent、模型微调、知识图谱 | ⬜ 未实现 | 规格外 |
| 向量 ANN/外部向量库 | ⬜ 未实现 | 精确扫描；`VectorStore` 接口便于替换 |
| 真实模型端到端验证 | ⬜ 未验证 | 无真实 key；仅 mock + 单元/本地集成/构建验证 |
| 仓库内浏览器 UI 自动化 | ⬜ 未实现 | e2e 为 HTTP/API 级；ui-dev 曾用 Playwright headless 自测（脚本不在仓库内，非 CI 回归） |

### 4.3 其他观察 / 风险（不阻塞，但建议知悉）

- **恢复失败重试**：`recoverOnce` 失败后本次 tick 直接 return（不认领 job）；由于 `getState().ticking=false` 且 `pending` 机制，下个 `WORKER_POLL_MS` 或 `notifyWorker` 会重试。若一直失败则列队一直不消费，日志有 `worker_recovery_failed`。符合“不带着半恢复状态消费队列”的预期。
- **`worker.recoverOnce` 顺序**：reset jobs → reset processing docs → purge building → purge retired → cleanup deleting；在清理 deleting 之前 reset running jobs 会把 deleting 文档的 running job 暂置 queued，随后 `cleanupDeletingDocuments` 的 `cancelJobsForDocument` 再取消；最终一致。
- **`runIndexingJob` 激活事务中创建 building 版本后立即在同一事务激活**；正常不会留下 building；启动恢复仍有 `purgeAllBuildingVersions` 兜底。
- **`IndexSummary` 类型**已定义（含 `reused` 等）但 `runIndexingJob`/`requestRebuildDocumentIndex` 不返回该类型（返回 job/status）；属类型预留，不与任何 API 契约冲突。
- **`logEvent` 敏感键正则包含 `token`**，会脱敏 `tokenCount` 之类字段（日志里看不到该字段）；不影响功能与安全（可能少一点调试信息）。
- **`hitCount`/`trace`**：trace 的 `sourceRanks.sources` 对单路模式为空（§4.1.13）；`fusion` 保留每个 hit 的 chunkId/rank/score/source。
- **测试数量**：vitest **15 文件 / 314 tests**；`npm test` 目前通过（见 §6）。单次运行中曾因测试文件正在写入发生瞬时失败，稳定后全过；以最终运行为准。
- **同一会话并发 chat**：没有会话级锁；两个并发请求可能交错为 `userA, userB, assistantA, assistantB`。`seq` 仍稳定递增，rewrite 读的是各请求开始前的历史；单用户本地场景可接受，不提供强一致会话语义。
- **请求体大小限制依赖 `Content-Length`**：JSON（256 KiB）在预检后会 `request.text()` 读全文再按实际字节校验；multipart 也先检查 `content-length` 再 `formData()`。无该 header / chunked 时是“整包读入后再拒绝”，不是流式限流（本地单用户可接受）。
- **并发两次 `DELETE`**：可能都返回 `deleted:true`（两次均完成了幂等清理/发现记录已删）；最终数据正确，接受该幂等语义。
- **`requestId` 残留**：`providers/http.ts` 的 provider 请求日志与 `retrieval/combine.ts` 的降级/失败日志未带 requestId；`GET /api/documents/:id` 的 `latestJob`（JobSummary）不暴露 `requestId`，需查 `jobs.request_id` 或日志用时间/内部 ID 关联。
- **文档列表默认 500 / UI 无分页**：`GET .../documents` 默认 `limit=500`；>500 需自行传 `offset/limit`。UI 一次只取默认列表、没有分页/加载更多；知识库计数来自数据库 COUNT，但 UI 若用局部列表推算统计可能只反映前 500 条。
- **生成期间 evidence 失效分支**：逻辑在 `chatService` 中（生成后 `getActiveChunksWithFilenamesByIds` 复验）；现有没有针对“生成调用期间删文档”的专门并发测试（新增测试是并发上传/修复后长度/baseUrl/ui-format）；该分支以代码审阅 + `EVIDENCE_REMOVED_DURING_GENERATION` 文案单测为主。
- **候选池先截 `candidateK` 再验 live 不补位**（§4.1.20）；`selectRecentHistory` 至少保留 1 条（§4.1.8）；`maxConversationMessages` 未强制（§4.1.7）。

---

## 5. 未验证 / 待办 / 需 lead 确认

1. **真实 provider 端到端**：需真实 key 验证 OpenAI 兼容 Chat Completions / Embeddings（含 `response_format` 支持、超时/重试/限流、`EMBEDDING_DIMENSIONS` 行为）。当前未做。
2. **浏览器 UI 验收（非仓库自动化）**：ui-dev 用 **Playwright headless Chromium** 在 `localhost:4318` mock 模式做过页面级自测：上传/轮询/失败重试/重建/删除/聊天/引用展开/rewrite 调试/移动端 390×844 无横向溢出等，无 console/page error（仅预期 mock 502 资源日志）。该脚本**不在仓库内**，不计入 `npm run e2e`，也不能作为 CI 回归；本轮新增的 `deleting` 重试删除、组合降级中文标签、无证据提示由 `tests/ui-format.test.ts` 与 ui-dev 自测覆盖（纯函数有自动化；页面交互为自测）。
3. **强杀进程后的崩溃恢复**：`scripts/e2e.ts` 的“重启”是正常停止后重启（持久化），未模拟 `kill -9` 中途运行 job/processing/deleting。恢复逻辑有代码与幂等设计，但无自动化故障注入。
4. **删除/生成并发竞态压力测试**：集成覆盖顺序执行与并发上传；同时删除+检索+worker 激活、生成 LLM 调用期间删除/切版本（`EVIDENCE_REMOVED_DURING_GENERATION` 分支）未做专门并发测试（依赖 SQLite 同步事务边界/条件写 + 复验逻辑）。
5. **`npm install` 干净环境复现**：本工作区已有 `node_modules`，未在全新 clone/空缓存上重新安装验证。
6. **`scripts/e2e.ts` 与 `npm run build` 的最终实测结果**：**已完成**——vitest 15 文件 / 314 tests、tsc exit 0、build exit 0（0 warning，14 路由）、`npm run e2e` 自起 61/61、生产 `next start` e2e 56/56、`reindex` 实测通过；详见 §6。
7. **`README.md`/`函数方程.md` 与最终代码同步**：文档已按 2026-12-17 审查修复后的最新代码复核（并发上传事务内二次去重、生成期间 evidence 失效、修复后答案长度、baseUrl 校验、`requestId` 贯穿 job、UI 删除重试/组合降级/无证据提示、列表默认 500、测试数 314）。如后续还有代码变更，请再跑一遍关键核对。

---

## 6. 验证记录（2026-12-17，本工作区实测）

环境：macOS，Node **v26.5.0**，npm **11.17.0**；无真实 API key；`.env` 未提供（测试用 mock/env 注入；`scripts/e2e.ts` 使用 mock provider 的临时 DATA_DIR）。

| 命令 | 结果 | 备注 |
|---|---|---|
| `npx vitest run` / `npm test` | **通过：15 个测试文件，314 个测试**（`Test Files 15 passed (15)`，`Tests 314 passed (314)`） | 文件：`bm25` 11、`chunking` 32、`config` **14**、`embedding` 15、`hybrid` 11、`hyde` 21、`integration` **15**、`parsing` 40、`providers` 41、`rag` **23**、`retrieval` 39、`rewrite` 35、`rrf` 9、`ui-format` **3**、`upload` 5（合计 314）。增量：并发上传 +1、修复后长度 +1、baseUrl +1、UI 纯函数 +3 |
| `npx tsc --noEmit` / `npm run typecheck` | **通过（exit 0，无输出）** | UI + 全部 `src/` + `scripts/` 类型检查通过 |
| `npm run build` | **通过（exit 0，0 warning）** | Next.js 16.5.3 生产构建；输出 14 条路由（`/`、`/_not-found`、`/icon.svg`、11 个 API 路由）；Turbopack 的 cwd 动态路径 warning 已通过 `turbopackIgnore` 消除 |
| `E2E_BASE_URL=http://127.0.0.1:4318 npx tsx scripts/e2e.ts`（连已有 mock dev server） | **通过 56，失败 0**（lead 运行） | 覆盖第 1–5 段：上传 4 文件（含 PDF/DOCX）、四检索、trace、Chat 引用、rewrite、无证据、删除、reindex `alreadyUpToDate`、错误码。该模式会跳过“重启持久化 + embedding mismatch”第 6 段 |
| `npm run e2e`（默认自起 `next dev`，含第 6 段） | **通过 61，失败 0，跳过 0**（lead 运行；日志 `/tmp/e2e.log`） | 随机端口 + 临时 DATA_DIR + mock；含重启持久化、`INDEX_MODEL_MISMATCH` 409、`allowBm25Fallback=true` 降级、默认关闭时 hybrid 也 mismatch |
| 生产模式冒烟 | **通过**：`next start`（build 产物，端口 34567，临时 DATA_DIR）→ `GET /` 200；`E2E_BASE_URL=… npx tsx scripts/e2e.ts` **56/56**（第 1–5 段） | 验证 build 产物可独立启动并走通主要 HTTP 流程（mock） |
| `npm run reindex` 实测 | **通过**：先用 120/20 配置索引 1 篇 → 以 `CHUNK_MAX_TOKENS=100/20` 运行：输出“已排队重建”并成功 completed；同配置再跑“已是最新 manifest，无需重建”；`--list`、`--help` 正常 | 覆盖 manifest 变化触发重建、`alreadyUpToDate` 路径；`--doc/--kb/--list` 可用 |
| UI 自测（ui-dev 的 Playwright headless Chromium，非仓库脚本） | **通过**：mock 模式 4318 上传/轮询/失败重试/重建/删除/聊天/引用展开/rewrite 调试/390×844 无横向溢出；无 console/page error（除预期 mock 502 资源日志） | 不属于 `npm run e2e`；无仓库内 UI 自动化脚本。本轮新增 `deleting` 重试删除、`+` 组合降级中文标签、无证据提示；纯函数由 `tests/ui-format.test.ts` 覆盖 |

**关于 e2e 首次失败的说明**：`npm run e2e` 默认模式首次尝试时检测到另一 `next dev`（`DATA_DIR=/tmp/doc-rag-ui-test`，由 UI 开发方用于本地检查）已在运行，Next 16 拒绝同一项目再起 `next dev`（`Another next dev server is already running`）。这是环境争用，不是 e2e 断言失败；该进程停止后，lead 复跑默认模式 61/61 通过，并验证了 `next start` 生产冒烟 56/56。

**测试覆盖索引**（与 `函数方程.md` §14 对应）：

- `tests/chunking.test.ts`：`countTokens`/`takeTokenTail`/`splitTextByTokens` 真实 BPE 不变量；`chunkConfigHash`；空文档；中文无空格；overlap 收缩；长句 token 窗口；UTF-16 偏移/emoji；跨页页码；标题栈；PDF fixture；去重/来源合并；确定性。
- `tests/parsing.test.ts`：`normalizeText` 幂等/NFKC/控制符/段落；`detectLanguage`；`detectDocumentType`（签名/伪装）；PDF/DOCX/TXT/MD 抽取（含编码/加密/损坏/扫描件/上限）。
- `tests/bm25.test.ts`：手算 BM25、中文分词、停用词、FTS5 候选、tie-break。
- `tests/retrieval.test.ts`：`validateSearchOptions`、`checkEmbeddingCompatibility`、`denseSearch`（阈值/排序/active 过滤/缺失 chunk）、`retrieve` 分派与 mismatch fallback。
- `tests/rrf.test.ts` / `tests/hybrid.test.ts` / `tests/hyde.test.ts`：RRF 手算/权重/去重；单路失败；mismatch ± allow；HyDE 固定流程/假设文档不进入 hits/失败回退。
- `tests/rewrite.test.ts`：历史选择；validateRewrite 合法/回退（数字/拉丁/引号/否定/比较/格式/长度）；rewriteQuery 解析；prepareRetrievalQuery 决策。
- `tests/rag.test.ts`（23）：`fitEvidenceToTokenBudget`、`validateCitations`、`removeInvalidCitationMarkers`、`makeQuote`、`buildEvidenceContext`、`parseJsonLoose`、`generateGroundedAnswer`（格式修复/引用修复/兜底/无 evidence 不调 LLM；**引用修复返回的答案也受 maxAnswerChars 约束**）。
- `tests/embedding.test.ts` / `tests/providers.test.ts`：批处理/并发/拆批/校验；OpenAI 兼容请求/超时/重试/429/401/响应校验/脱敏；mock 确定性/任务行为。
- `tests/upload.test.ts` / `tests/config.test.ts`（14）：上传校验；环境变量默认/范围/非法值；非法 provider baseUrl → `INVALID_CONFIG`、尾斜杠去除。
- `tests/ui-format.test.ts`（3）：`degradationLabel` 的 `+` 组合原因逐段中文；`warningLabel` 覆盖新 warning 码；无证据固定文案 `NO_EVIDENCE_ANSWER_TEXT`。
- `tests/integration.test.ts`（15）：真实 SQLite/FTS5/向量扫描 + mock provider 的上传/索引/四模式/Chat/删除/mismatch/重建/failed-retry/404 等端到端服务流程；**并发上传同内容/同 Idempotency-Key 只建一篇**；`job.requestId` 落库断言。
- `scripts/e2e.ts`：真实 `next dev` + HTTP 级验收（创建 KB、上传、四模式、trace、Chat 引用、rewrite、无证据、删除、重建、错误 envelope；自起模式下重启持久化 + mismatch + 显式 BM25 回退）。

> 说明：上述计数与结果以最后一次实际运行（本工作区 2026-12-17，审查修复后复跑）为准；如再改代码请重跑。真实 provider 端到端、浏览器自动化（仓库内）、强杀恢复、生成/删除并发压测、干净环境 `npm install` 仍属未验证项（§5）。
