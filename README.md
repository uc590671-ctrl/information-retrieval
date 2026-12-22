<div align="center">
  <img src="src/app/icon.svg" width="80" alt="RAG 问答">
  <h1>RAG 问答</h1>
  <p><strong>问自己的文档，点开答案里的引用，回到原文核对。</strong></p>
  <p>Local document search and Q&amp;A with inspectable citations.</p>
  <p>
    <a href="https://github.com/uc590671-ctrl/information-retrieval/releases/latest"><img alt="GitHub Release" src="https://img.shields.io/github/v/release/uc590671-ctrl/information-retrieval?style=flat-square&amp;color=087e91"></a>
    <img alt="Apple Silicon · macOS 14+" src="https://img.shields.io/badge/macOS_14%2B-Apple_Silicon-163447?style=flat-square&amp;logo=apple">
    <img alt="Node.js 24+" src="https://img.shields.io/badge/Node.js-24%2B-357659?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white">
    <img alt="SQLite" src="https://img.shields.io/badge/SQLite-FTS5-126391?style=flat-square&amp;logo=sqlite">
  </p>
  <p>
    <a href="https://github.com/uc590671-ctrl/information-retrieval/releases/latest"><strong>下载 macOS 版</strong></a> ·
    <a href="#start">快速上手</a> ·
    <a href="docs/GUIDE.md">技术手册</a> ·
    <a href="运行结果报告.md">评测报告</a> ·
    <a href="README.en.md">English</a>
  </p>
</div>

![在蓝湾观测计划中提问，展开两份文档里的原文摘录](docs/images/workspace.jpg)

**“蓝湾观测队在哪里集合，什么时候出发？”** 集合地点写在值班记录里，出发时间藏在另一本手册中。把两份资料放进同一个知识库，问一次，再点开 `C1`、`C2`，就能看到各自的文件名和原文。带文本层的 PDF 还会尽量保留页码。

RAG 问答是一款单人使用的本地文档应用，可以安装在 Mac 上，也可以从源码启动浏览器版。文档、索引和会话保存在本机。你可以接入自己的模型服务，也可以用内置的 Mock 模式离线体验上图的完整流程。

<a id="start"></a>

## 快速上手

### 在 Mac 上安装

1. 从 [Releases](https://github.com/uc590671-ctrl/information-retrieval/releases/latest) 下载 `DocRAG-0.1.0-macos-arm64.pkg`。需要 **Apple 芯片和 macOS 14 或更高版本**，安装包已包含 Node.js。
2. 双击安装包，按系统提示操作。从「应用程序」打开 **RAG 问答**。
3. 打开左下角 **设置 → 模型与 API**。首次体验可将 LLM 和 Embedding 都切换为 **Mock 演示**，点击 **保存并生效**。

> [!IMPORTANT]
> 当前安装包未经 Apple Developer ID 签名和公证，macOS 可能阻止安装。发布页提供 `SHA256SUMS` 供核对下载内容。你也可以按下方步骤从源码运行。

### 从源码启动

准备好 Node.js 24+ 和 npm，在终端执行以下命令。

```bash
git clone https://github.com/uc590671-ctrl/information-retrieval.git
cd information-retrieval
npm ci
npm run dev -- -H 127.0.0.1
```

打开 [本地工作台](http://127.0.0.1:3000)，在 **设置 → 模型与 API** 中选择模型。也可以参考 [环境变量示例](.env.example) 手动配置。应用没有用户认证，请仅在本机运行。

### 用两份文件试一次

<table>
<tr>
<td width="52%" valign="top">

**1 · 新建知识库**

取名为「蓝湾 · 海洋观测计划」。下载 [夜航观测手册](docs/demo/夜航观测手册.md) 和 [蓝湾值班记录](docs/demo/蓝湾值班记录.txt) 的原始文件，或直接使用源码中的 `docs/demo/`。

**2 · 拖入文件**

等两份文档都显示「已完成」。支持 PDF、DOCX、TXT 和 Markdown，默认每个文件上限 20 MB。扫描件需要先做 OCR。

</td>
<td width="48%"><img src="docs/images/documents.jpg" alt="文档抽屉显示两份示例资料均已完成索引"></td>
</tr>
</table>

**3 · 选择「混合检索」，发送下面的问题**

> 蓝湾观测队在哪里集合，什么时候出发？

展开引用，核对“灯塔旁的白色木屋”和“日落后 30 分钟”各自来自哪份资料。截图使用虚构资料和 Mock 模式，回答由原文摘录拼接而成。真实语义检索与生成式问答需要配置相应模型。

## 同一个问题，四种找法

| 模式 | 适合什么时候用 | 检索过程 |
| --- | --- | --- |
| **BM25** | 已知错误码、型号或专有名词 | 按词频、文档长度和词项稀有度排序 |
| **Dense** | 记得意思，想不起原句 | 比较问题向量与片段向量的余弦相似度 |
| **Hybrid** | 问题里既有术语，又有自然语言描述 | 用 RRF 合并关键词和向量两路排名 |
| **HyDE** | 问题很短，文档中却是长段说明 | 生成假设文档辅助向量召回，再与原问题的 BM25 排名融合。假设文本不会用作引用 |

<table>
<tr>
<td width="42%"><img src="docs/images/retrieval.jpg" alt="混合检索的结果、融合分数及两路排名"></td>
<td width="58%" valign="top">

### 看看答案是怎么找到的

如果答案漏掉了一个细节，先点输入框下方的检索模式，进入 **高级设置与调试 → 检索调试**。

输入「蓝湾观测队 出发时间」，就能看到命中的片段、分数和各路排名。这里可以单独检查检索结果，省去最终回答生成这一步。

- 找不到原文时，换一种模式，或调高返回片段数。
- 找到片段却没读到关键句时，检查证据预算。
- 多轮追问中有“它”“那里”等指代时，可以开启查询改写。

</td>
</tr>
</table>

### 控制模型一次读多少内容

在 **设置 → Token 预算** 中为四种模式分别设置证据上限。相邻片段在同一文档和页码范围内有重复首尾时，系统会省去重复部分。相同知识库内的查询向量、有效改写和 HyDE 扩写默认可以复用 180 秒，每次提问仍会检索当前索引并重新生成回答。

![设置中心中各模式独立的证据 Token 预算](docs/images/budget.jpg)

### 调整预算会漏掉多少证据？

在同一篇文档的 **374 道题** 上，固定历史 Hybrid 排名，设置正文预算为 4,000 token。保留前 5 条时，更新提示词并压缩重复证据后，首次回答平均输入从 **4,671 降至 3,756 token**，减少 **19.60%**。原先能找到完整标注引文的 333 题仍全部命中。

| 优化后取回的片段数 | 平均输入 token / 题 | 保留完整标注引文的题数 |
| --- | ---: | ---: |
| 3 | 2,393 | 288 / 374 |
| 4 | 3,076 | 314 / 374 |
| 5 | 3,756 | 333 / 374 |

这组结果衡量输入长度和引文保留情况，不能用来推断答案正确率或其他资料上的效果。[查看实验方法与限制](运行结果报告.md) · [比较四种模式的历史排名](experiments/retrieval-eval-2026-12-19/report.md)

## 模型与资料管理

- **连接真实模型** · 分别填写兼容 OpenAI Chat Completions 和 Embeddings 的地址、模型名与密钥。两项可以使用不同的服务。安装包不含模型权重。更换向量模型或维度后，请为已有文档重建索引。
- **数据流向** · 使用远程服务时，文档片段会发给向量服务，问题、相关证据及必要的对话历史可能发给生成模型。处理敏感材料前请核对服务地址。密钥保存在本机 `.env`，不要公开该文件。
- **存储与迁移** · 独立版默认使用 `~/Library/Application Support/RAG 问答/`，源码版默认使用 `./data/`。在 Mac 菜单栏选择 **资料库 → 使用已有项目…** 可直接使用原项目的数据和配置。请避免两个服务同时操作同一数据库。
- **核对引用** · 服务端校验引用编号和来源是否仍有效。模型仍可能误解原文，重要结论请对照引用阅读。

## 开发与验证

应用使用 Next.js App Router、TypeScript、React 和 Node.js 内置 SQLite。FTS5 筛选关键词候选，向量以 Float32 存储并精确扫描。后台任务在新索引构建成功后切换版本，重建失败时保留原索引。

```bash
npm run typecheck
npm test
npm run build
npm run e2e
```

在 Apple 芯片 Mac 上安装 Swift 6 命令行工具后，可用 `npm run package:mac` 生成安装包，用 `npm run test:pkg` 在临时资料库中验证。首次打包会下载并校验 Node.js 运行时。

| 想了解什么 | 从这里开始 |
| --- | --- |
| 安装、配置、API、数据删除与已知限制 | [技术手册](docs/GUIDE.md) |
| 切分、排序、证据选择与引用校验 | [函数与算法规格](函数与算法规格.md) · [公式和手算示例](函数方程.md) |
| 如何验证一次修改 | [测试目录](tests/) · [验收记录](docs/ACCEPTANCE.md) · [运行结果](运行结果报告.md) |

欢迎在 [Issues](https://github.com/uc590671-ctrl/information-retrieval/issues) 提交问题。请附上版本、系统、检索模式和可复现的脱敏示例，移除密钥与私人文档。

**许可状态** · 本仓库公开源码，当前版本暂未指定开源许可证。第三方依赖沿用各自的许可。
