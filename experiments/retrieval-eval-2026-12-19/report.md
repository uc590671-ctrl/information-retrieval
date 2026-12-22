# 文档检索评测报告：Hit@1 / Recall@20 / Precision@20

生成时间：2026-12-19 08:55 UTC　|　数据集 SHA-256 前 16 位：`2eb02badafeb6af6`

> 本报告保留 2026-12-19 的检索排名与指标。2026-12-22 使用相同排名复核了证据压缩、回答输入用量和引文保留情况，详见[运行结果报告](../../运行结果报告.md)。

## 1. 结论先行（全部 374 条问题）

| 检索模式 | Hit@1 | Recall@20 | Precision@20 |
|---|---:|---:|---:|
| **BM25** | 63.90% | 99.19% | 12.51% |
| **Dense (bge-m3)** | 43.32% | 92.34% | 11.84% |
| **Hybrid (BM25+Dense)** | 57.75% | 99.47% | 12.57% |
| **HyDE** | 52.94% | 99.60% | 12.59% |
| 随机参考基线（均匀抽 20 chunks） | 6.17% | 48.78% | 6.17% |

> 主表为 query-level 宏平均。95% 置信区间（按源 chunk 聚类 bootstrap，2000 次）如下：

| 模式 | Hit@1 [95% CI] | Recall@20 [95% CI] | Precision@20 [95% CI] | MRR@20 | NDCG@20 |
|---|---|---|---|---:|---:|
| BM25 | 63.90% [57.58, 69.59] | 99.19% [98.38, 99.86] | 12.51% [11.25, 13.84] | 0.7423 | 0.8135 |
| Dense (bge-m3) | 43.32% [35.00, 51.81] | 92.34% [88.68, 95.65] | 11.84% [10.48, 13.20] | 0.5673 | 0.6236 |
| Hybrid (BM25+Dense) | 57.75% [51.75, 63.92] | 99.47% [98.95, 99.91] | 12.57% [11.29, 13.89] | 0.7002 | 0.7518 |
| HyDE | 52.94% [46.26, 59.32] | 99.60% [99.20, 99.91] | 12.59% [11.30, 13.93] | 0.6730 | 0.7394 |

### 口径

- **Hit@1**：Top-1 结果中是否至少命中一个 gold chunk。
- **Recall@20**：`|Top20 ∩ Gold| / |Gold|`，按 query 求宏平均。
- **Precision@20**：`|Top20 ∩ Gold| / 20`，分母固定为 20（不是返回条数），按 query 求宏平均。
- gold 是“包含该题支撑证据引文的全部 active chunk”；因为源文档重复和 100-token overlap，平均每题有 2.53 个 gold chunk（单 gold 60 题，多 gold 314 题）。
- 达到 100% Recall@20 时，Precision@20 的理论上限约为 12.65%（= 平均 gold 数 / 20）。
- 语料只有 41 个 active chunks；随机抽 20 个的期望 Recall@20 = 20/41 ≈ 48.78%，Hit@1 与 Precision@20 的随机期望 ≈ 平均 gold 数/41 ≈ 6.17%。@20 的召回已接近天花板，所以另附 Recall@5 辅助区分。
- 返回不足 20 条的情况：BM25 4 题（最少 15 条）。这些题的 Precision@20 仍按固定分母 20 计算（标准定义），没有把分母改成实际返回条数。

## 2. 分数据来源 / 问法类型

### 2.1 合成证据题 vs 原文 FAQ

| 模式 | 子集 | N | Hit@1 | Recall@20 | Precision@20 |
|---|---|---:|---:|---:|---:|
| BM25 | 原文 FAQ（自然） | 46 | 91.30% | 100.00% | 7.72% |
| BM25 | LLM 合成证据题 | 328 | 60.06% | 99.08% | 13.19% |
| Dense (bge-m3) | 原文 FAQ（自然） | 46 | 26.09% | 84.78% | 6.63% |
| Dense (bge-m3) | LLM 合成证据题 | 328 | 45.73% | 93.40% | 12.58% |
| Hybrid (BM25+Dense) | 原文 FAQ（自然） | 46 | 54.35% | 100.00% | 7.72% |
| Hybrid (BM25+Dense) | LLM 合成证据题 | 328 | 58.23% | 99.39% | 13.25% |
| HyDE | 原文 FAQ（自然） | 46 | 63.04% | 100.00% | 7.72% |
| HyDE | LLM 合成证据题 | 328 | 51.52% | 99.54% | 13.28% |

> 不同子集的平均 gold 数不同，因此 Precision@20 不适合跨子集比较；请在同一子集内比较各模式。

### 2.2 合成题按风格

| 模式 | 风格 | N | Hit@1 | Recall@20 | Precision@20 |
|---|---|---:|---:|---:|---:|
| BM25 | factoid | 82 | 78.05% | 100.00% | 13.29% |
| BM25 | advice | 82 | 43.90% | 98.37% | 13.90% |
| BM25 | scenario | 82 | 62.20% | 99.76% | 13.05% |
| BM25 | paraphrase | 82 | 56.10% | 98.17% | 12.50% |
| Dense (bge-m3) | factoid | 82 | 52.44% | 93.46% | 12.56% |
| Dense (bge-m3) | advice | 82 | 45.12% | 90.41% | 12.87% |
| Dense (bge-m3) | scenario | 82 | 39.02% | 95.12% | 12.56% |
| Dense (bge-m3) | paraphrase | 82 | 46.34% | 94.61% | 12.32% |
| Hybrid (BM25+Dense) | factoid | 82 | 73.17% | 100.00% | 13.29% |
| Hybrid (BM25+Dense) | advice | 82 | 48.78% | 98.37% | 13.90% |
| Hybrid (BM25+Dense) | scenario | 82 | 51.22% | 100.00% | 13.11% |
| Hybrid (BM25+Dense) | paraphrase | 82 | 59.76% | 99.19% | 12.68% |
| HyDE | factoid | 82 | 67.07% | 100.00% | 13.29% |
| HyDE | advice | 82 | 39.02% | 99.19% | 14.02% |
| HyDE | scenario | 82 | 47.56% | 100.00% | 13.11% |
| HyDE | paraphrase | 82 | 52.44% | 98.98% | 12.68% |

### 2.3 补充：Recall@5（语料只有 41 chunks，@20 较拥挤）

| 模式 | Recall@5 | Hit@5 | Precision@5 | Recall@10 |
|---|---:|---:|---:|---:|
| BM25 | 81.24% | 90.11% | 39.09% | 93.33% |
| Dense (bge-m3) | 55.13% | 73.53% | 28.18% | 74.57% |
| Hybrid (BM25+Dense) | 74.04% | 89.04% | 36.42% | 89.95% |
| HyDE | 71.48% | 88.24% | 34.06% | 90.22% |

## 3. 实验设置

- 知识库：`产品手册`（`kb_3a28320b5372400190b38b61425cadff`），1 篇文档，41 个 active chunks。
- 切分：800 tokens / 100 overlap（`gpt-tokenizer` o200k_base）。
- Dense：本地 `bge-m3`，1024 维，精确 cosine 扫描；不设 `MIN_DENSE_SCORE`。
- BM25：自实现 Okapi，k1=1.2，b=0.75，中文 `Intl.Segmenter` + 停用词。
- Hybrid：BM25 与 dense 各取 candidateK=20；RRF k=60，两路权重 1:1，最后取 top 20。
- HyDE：`deepseek-flash` 生成假设文档；真实 query 做 BM25，假设文档做 dense，再 RRF；失败回退 hybrid。
- 所有模式 topK=20、candidateK=20、rewriteEnabled=false、allowBm25Fallback=false。
- 检索实现直接调用生产代码 `retrieve()`，再执行与 Search API 相同的 `filterAndDeduplicateHits().slice(0,20)`；未修改检索算法。
- 评测不写检索 trace、不改数据库；embedding 预计算仅作等价缓存。

## 4. 评测集

- 总计 **374** 条问题（去重后）：**328** 条合成证据题 + **46** 条原文 FAQ。
- 合成题：每个 chunk 8 条，覆盖全部 41 个 chunks；四种风格各 82 条（factoid / advice / scenario / paraphrase）。
- 合成题由 `deepseek-flash` 生成，要求给出一段必须在源 chunk 中逐字出现的 `evidence_quote`；
  全部 374 条引文都通过 NFKC + 去空白后的逐字校验（exact 374 / loose 0）。
- Gold 标注规则：**所有**包含该引文的 active chunk；自然 FAQ 用原文问句匹配，位置相同。
- 平均 gold 数 2.53；gold 数分布：1 个：60 题，2 个：134 题，3 个：116 题，4 个：50 题，5 个：14 题。

### 复现命令

```bash
LLM_PROVIDER=openai-compatible node --env-file=.env --import tsx \
  scripts/eval-build-dataset.ts --per-chunk 8 --concurrency 4
LLM_PROVIDER=openai-compatible node --env-file=.env --import tsx \
  scripts/eval-retrieval.ts --modes bm25,dense,hybrid --top-k 20
LLM_PROVIDER=openai-compatible node --env-file=.env --import tsx \
  scripts/eval-retrieval.ts --modes hyde --top-k 20 --hyde-concurrency 4
python3 scripts/eval-report.py
```

## 5. 关键观察与限制

- 点估计上，BM25 的 Hit@1 最高（63.90%）；HyDE 的 Recall@20 最高（99.60%）；HyDE 的 Precision@20 最高（12.59%）；Dense 单独使用明显较弱（Hit@1 43.32%，Recall@20 92.34%）。
- 成对聚类 bootstrap 下，BM25 相对 Dense 的 Hit@1 优势为 20.59 pp，95% CI [9.72, 30.99]；但 BM25 与 Hybrid 的 Hit@1 差区间跨 0，不能据此判定 BM25 稳定优于 Hybrid。
- HyDE 的 Hit@1 52.94%、Recall@20 99.60%、Precision@20 12.59%；与 Hybrid 的差异请对照置信区间，不把微小差异当结论。
- **重要限制 1（语料规模）**：只有 41 个 chunks。随机取 20 个的 Recall@20 期望就有 48.78%，因此 Recall@20 / Precision@20 的天花板/地板都很拥挤，不能外推到万级语料。
- **重要限制 2（合成题偏差）**：合成题由 LLM 从 chunk 生成，问题常保留原词；自然 FAQ 也是文档自带问法，存在词汇重叠。该评测反映的是“有提示检索”而不是完全独立的开放域问答。
- **重要限制 3（gold 定义）**：gold 只按“包含逐字证据引文的 chunk”判定；若另一个 chunk 用同义改写回答了同一事实而没有该引文，会记为不相关。这是可复核的保守口径，但可能低估真实语义召回。
- **重要限制 4（生成/评测同源）**：合成题与 HyDE 都用 deepseek-flash；HyDE 的数字可能受同源模型影响，不能视为跨模型泛化结论。

## 6. 产物

- `questions.jsonl`：374 条问题、答案、逐字证据引文、gold chunk ID。
- `dataset.meta.json`：数据集统计。
- `results.<mode>.json`：逐题结果、指标、风格切片。
- `summary.json` / `summary.csv`：聚合指标与聚类 bootstrap CI。
- `per_question.csv`：每道题 × 每个模式的排序结果（可逐条复核）。
- `scripts/eval-build-dataset.ts`、`scripts/eval-retrieval.ts`、`scripts/eval-report.py`：复现脚本。
