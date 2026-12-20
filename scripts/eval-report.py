#!/usr/bin/env python3
"""Aggregate eval-retrieval results into report.md + summary.json/csv.

Reads the artifacts produced by scripts/eval-build-dataset.ts and
scripts/eval-retrieval.ts from experiments/retrieval-eval-2026-12-19/.
Uses only the Python standard library.
"""
from __future__ import annotations

import csv
import hashlib
import json
import random
from datetime import datetime, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "experiments" / "retrieval-eval-2026-12-19"
MODES = ["bm25", "dense", "hybrid", "hyde"]
MODE_LABELS = {"bm25": "BM25", "dense": "Dense (bge-m3)", "hybrid": "Hybrid (BM25+Dense)", "hyde": "HyDE"}


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def pct(value: float) -> str:
    return f"{value * 100:.2f}%"


def ci_fmt(ci: list[float]) -> str:
    return f"[{ci[0] * 100:.2f}, {ci[1] * 100:.2f}]"


def cluster_bootstrap_ci(rows, dataset, metric, iterations=2000, seed=20261219):
    """Resample the 41 source chunks (clusters), not individual questions."""
    groups = {}
    for row in rows:
        source_index = dataset[row["id"]]["source_chunk_index"]
        groups.setdefault(source_index, []).append(row[metric])
    keys = sorted(groups)
    rng = random.Random(seed)
    values = []
    for _ in range(iterations):
        picked = [rng.choice(keys) for _ in keys]
        total_n = sum(len(groups[key]) for key in picked)
        values.append(sum(sum(groups[key]) for key in picked) / total_n)
    values.sort()
    lo = values[int(0.025 * iterations)]
    hi = values[min(iterations - 1, int(0.975 * iterations))]
    return [lo, hi]


def metric_at_k(rows, dataset, k: int, metric: str):
    vals = []
    for row in rows:
        gold = set(dataset[row["id"]]["gold_chunk_ids"])
        top = row["topChunkIds"][:k]
        matched = sum(1 for chunk_id in top if chunk_id in gold)
        if metric == "recall":
            vals.append(matched / len(gold))
        elif metric == "precision":
            vals.append(matched / k)
        elif metric == "hit":
            vals.append(1.0 if matched else 0.0)
        else:
            raise ValueError(metric)
    return sum(vals) / len(vals)


def paired_cluster_diff_ci(rows_a, rows_b, dataset, metric, iterations=2000, seed=20261219):
    """Paired cluster bootstrap of mean(A)-mean(B), resampling source chunks."""
    by_id_b = {row["id"]: row for row in rows_b}
    groups = {}
    for row in rows_a:
        key = dataset[row["id"]]["source_chunk_index"]
        groups.setdefault(key, []).append(row[metric] - by_id_b[row["id"]][metric])
    keys = sorted(groups)
    rng = random.Random(seed)
    vals = []
    for _ in range(iterations):
        picked = [rng.choice(keys) for _ in keys]
        total_n = sum(len(groups[key]) for key in picked)
        vals.append(sum(sum(groups[key]) for key in picked) / total_n)
    vals.sort()
    return [vals[int(0.025 * iterations)], vals[min(iterations - 1, int(0.975 * iterations))]]


def write_csv(path: Path, rows):
    if not rows:
        return
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)


def main():
    meta = load_json(OUT / "dataset.meta.json")
    dataset_list = [
        json.loads(line)
        for line in (OUT / "questions.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    dataset = {row["id"]: row for row in dataset_list}
    available_modes = [mode for mode in MODES if (OUT / f"results.{mode}.json").exists()]
    results = {mode: load_json(OUT / f"results.{mode}.json") for mode in available_modes}
    if len(available_modes) < 3:
        raise SystemExit("至少需要 BM25/Dense/Hybrid 三个结果文件")

    for mode, result in results.items():
        assert result["n"] == len(dataset_list), (mode, result["n"], len(dataset_list))
        assert len(result["rows"]) == len(dataset_list)
        assert {row["id"] for row in result["rows"]} == set(dataset)
        errors = [row for row in result["rows"] if row.get("error")]
        if errors:
            raise SystemExit(f"{mode} has {len(errors)} failed rows; first={errors[0]['error']}")

    # add cluster-aware CIs to the in-memory summaries
    for mode, result in results.items():
        for metric in ("hit1", "recall20", "precision20", "mrr20"):
            result["metrics"].setdefault("clusterCI95", {})[metric] = cluster_bootstrap_ci(
                result["rows"], dataset, metric
            )

    summary = {
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "dataset": meta,
        "resultModes": available_modes,
        "ciMethod": "chunk-clustered percentile bootstrap, 2000 resamples, seed 20261219",
        "metrics": {
            mode: results[mode]["metrics"] for mode in available_modes
        },
        "slices": {
            mode: results[mode]["slices"] for mode in available_modes
        },
        "supporting": {},
        "pairedDifferences": {},
    }

    # Supporting metrics at other cutoffs and paired differences.
    for mode in available_modes:
        rows = results[mode]["rows"]
        summary["supporting"][mode] = {
            "recall@5": metric_at_k(rows, dataset, 5, "recall"),
            "precision@5": metric_at_k(rows, dataset, 5, "precision"),
            "hit@5": metric_at_k(rows, dataset, 5, "hit"),
            "recall@10": metric_at_k(rows, dataset, 10, "recall"),
            "precision@10": metric_at_k(rows, dataset, 10, "precision"),
            "hit@10": metric_at_k(rows, dataset, 10, "hit"),
        }
    for baseline in available_modes:
        for other in available_modes:
            if baseline >= other:
                continue
            key = f"{baseline} - {other}"
            vals = {}
            for metric in ("hit1", "recall20", "precision20"):
                vals[metric] = {
                    "diff": results[baseline]["metrics"][metric] - results[other]["metrics"][metric],
                    "clusterCI95": paired_cluster_diff_ci(
                        results[baseline]["rows"], results[other]["rows"], dataset, metric
                    ),
                }
            summary["pairedDifferences"][key] = vals

    (OUT / "summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    # flat CSV for all modes + slices
    csv_rows = []
    for mode in available_modes:
        for slice_name, values in results[mode]["slices"].items():
            csv_rows.append(
                {
                    "mode": mode,
                    "slice": slice_name,
                    "n": values["n"],
                    "hit@1": values["hit1"],
                    "recall@20": values["recall20"],
                    "precision@20": values["precision20"],
                    "mrr@20": values["mrr20"],
                    "ndcg@20": values["ndcg20"],
                    "hit@20": values["hit20"],
                    "microRecall@20": values["microRecall20"],
                    "microPrecision@20": values["microPrecision20"],
                }
            )
    write_csv(OUT / "summary.csv", csv_rows)

    # Per-question audit CSV: one row per (question, mode).
    per_question_rows = []
    for mode in available_modes:
        for row in results[mode]["rows"]:
            per_question_rows.append(
                {
                    "mode": mode,
                    "id": row["id"],
                    "split": row["split"],
                    "style": row["style"],
                    "question": row["question"],
                    "gold_count": row["goldCount"],
                    "gold_matched@20": row["goldMatched"],
                    "first_gold_rank": row["firstGoldRank"] or "",
                    "hit@1": row["hit1"],
                    "recall@20": row["recall20"],
                    "precision@20": row["precision20"],
                    "mrr@20": row["mrr20"],
                    "ndcg@20": row["ndcg20"],
                    "returned": row["returned"],
                    "top_chunk_ids": " ".join(row["topChunkIds"]),
                }
            )
    write_csv(OUT / "per_question.csv", per_question_rows)

    # ------------------------------------------------------------------
    # Markdown report
    # ------------------------------------------------------------------
    sha_q = hashlib.sha256((OUT / "questions.jsonl").read_bytes()).hexdigest()[:16]
    now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    lines = []
    lines.append("# 文档检索评测报告：Hit@1 / Recall@20 / Precision@20")
    lines.append("")
    lines.append(f"生成时间：{now}　|　数据集 SHA-256 前 16 位：`{sha_q}`")
    lines.append("")
    lines.append("## 1. 结论先行（全部 374 条问题）")
    lines.append("")
    avg_gold = results[available_modes[0]]["metrics"]["avgGoldCount"]
    lines.append("| 检索模式 | Hit@1 | Recall@20 | Precision@20 |")
    lines.append("|---|---:|---:|---:|")
    for mode in available_modes:
        m = results[mode]["metrics"]
        lines.append(
            f"| **{MODE_LABELS[mode]}** | {pct(m['hit1'])} | {pct(m['recall20'])} | {pct(m['precision20'])} |"
        )
    lines.append(
        f"| 随机参考基线（均匀抽 20 chunks） | {pct(avg_gold / meta['chunks'])} | "
        f"{pct(20 / meta['chunks'])} | {pct(avg_gold / meta['chunks'])} |"
    )
    lines.append("")
    lines.append(
        "> 主表为 query-level 宏平均。95% 置信区间（按源 chunk 聚类 bootstrap，2000 次）如下："
    )
    lines.append("")
    lines.append("| 模式 | Hit@1 [95% CI] | Recall@20 [95% CI] | Precision@20 [95% CI] | MRR@20 | NDCG@20 |")
    lines.append("|---|---|---|---|---:|---:|")
    for mode in available_modes:
        m = results[mode]["metrics"]
        c = m["clusterCI95"]
        lines.append(
            f"| {MODE_LABELS[mode]} | {pct(m['hit1'])} {ci_fmt(c['hit1'])} | "
            f"{pct(m['recall20'])} {ci_fmt(c['recall20'])} | "
            f"{pct(m['precision20'])} {ci_fmt(c['precision20'])} | "
            f"{m['mrr20']:.4f} | {m['ndcg20']:.4f} |"
        )
    lines.append("")
    lines.append("### 口径")
    lines.append("")
    lines.append("- **Hit@1**：Top-1 结果中是否至少命中一个 gold chunk。")
    lines.append("- **Recall@20**：`|Top20 ∩ Gold| / |Gold|`，按 query 求宏平均。")
    lines.append("- **Precision@20**：`|Top20 ∩ Gold| / 20`，分母固定为 20（不是返回条数），按 query 求宏平均。")
    lines.append("- gold 是“包含该题支撑证据引文的全部 active chunk”；因为源文档重复和 100-token overlap，平均每题有 "
                 f"{results[available_modes[0]]['metrics']['avgGoldCount']:.2f} 个 gold chunk（单 gold 60 题，多 gold 314 题）。")
    lines.append("- 达到 100% Recall@20 时，Precision@20 的理论上限约为 "
                 f"{results[available_modes[0]]['metrics']['avgGoldCount'] / 20 * 100:.2f}%（= 平均 gold 数 / 20）。")
    lines.append(
        "- 语料只有 41 个 active chunks；随机抽 20 个的期望 Recall@20 = 20/41 ≈ 48.78%，"
        f"Hit@1 与 Precision@20 的随机期望 ≈ 平均 gold 数/41 ≈ {avg_gold / 41 * 100:.2f}%。"
        "@20 的召回已接近天花板，所以另附 Recall@5 辅助区分。"
    )
    short_return_parts = []
    for mode in available_modes:
        short_count = sum(1 for row in results[mode]["rows"] if row["returned"] < 20)
        if short_count:
            short_return_parts.append(f"{MODE_LABELS[mode]} {short_count} 题（最少 {min(row['returned'] for row in results[mode]['rows'])} 条）")
    if short_return_parts:
        lines.append(
            "- 返回不足 20 条的情况：" + "；".join(short_return_parts)
            + "。这些题的 Precision@20 仍按固定分母 20 计算（标准定义），没有把分母改成实际返回条数。"
        )
    lines.append("")
    lines.append("## 2. 分数据来源 / 问法类型")
    lines.append("")
    lines.append("### 2.1 合成证据题 vs 原文 FAQ")
    lines.append("")
    lines.append("| 模式 | 子集 | N | Hit@1 | Recall@20 | Precision@20 |")
    lines.append("|---|---|---:|---:|---:|---:|")
    for mode in available_modes:
        for name, label in (("natural_faq", "原文 FAQ（自然）"), ("synthetic", "LLM 合成证据题")):
            s = results[mode]["slices"].get(name)
            if s:
                lines.append(
                    f"| {MODE_LABELS[mode]} | {label} | {s['n']} | {pct(s['hit1'])} | {pct(s['recall20'])} | {pct(s['precision20'])} |"
                )
    lines.append("")
    lines.append("> 不同子集的平均 gold 数不同，因此 Precision@20 不适合跨子集比较；请在同一子集内比较各模式。")
    lines.append("")
    lines.append("### 2.2 合成题按风格")
    lines.append("")
    lines.append("| 模式 | 风格 | N | Hit@1 | Recall@20 | Precision@20 |")
    lines.append("|---|---|---:|---:|---:|---:|")
    for mode in available_modes:
        for name in ("factoid", "advice", "scenario", "paraphrase"):
            s = results[mode]["slices"].get(name)
            if s:
                lines.append(
                    f"| {MODE_LABELS[mode]} | {name} | {s['n']} | {pct(s['hit1'])} | {pct(s['recall20'])} | {pct(s['precision20'])} |"
                )
    lines.append("")
    lines.append("### 2.3 补充：Recall@5（语料只有 41 chunks，@20 较拥挤）")
    lines.append("")
    lines.append("| 模式 | Recall@5 | Hit@5 | Precision@5 | Recall@10 |")
    lines.append("|---|---:|---:|---:|---:|")
    for mode in available_modes:
        s = summary["supporting"][mode]
        lines.append(
            f"| {MODE_LABELS[mode]} | {pct(s['recall@5'])} | {pct(s['hit@5'])} | {pct(s['precision@5'])} | {pct(s['recall@10'])} |"
        )
    lines.append("")
    lines.append("## 3. 实验设置")
    lines.append("")
    lines.append(f"- 知识库：`{meta['kbName']}`（`{meta['kbId']}`），1 篇文档，{meta['chunks']} 个 active chunks。")
    lines.append("- 切分：800 tokens / 100 overlap（`gpt-tokenizer` o200k_base）。")
    lines.append("- Dense：本地 `bge-m3`，1024 维，精确 cosine 扫描；不设 `MIN_DENSE_SCORE`。")
    lines.append("- BM25：自实现 Okapi，k1=1.2，b=0.75，中文 `Intl.Segmenter` + 停用词。")
    lines.append("- Hybrid：BM25 与 dense 各取 candidateK=20；RRF k=60，两路权重 1:1，最后取 top 20。")
    lines.append("- HyDE：`deepseek-flash` 生成假设文档；真实 query 做 BM25，假设文档做 dense，再 RRF；失败回退 hybrid。")
    lines.append("- 所有模式 topK=20、candidateK=20、rewriteEnabled=false、allowBm25Fallback=false。")
    lines.append("- 检索实现直接调用生产代码 `retrieve()`，再执行与 Search API 相同的 `filterAndDeduplicateHits().slice(0,20)`；未修改检索算法。")
    lines.append("- 评测不写检索 trace、不改数据库；embedding 预计算仅作等价缓存。")
    lines.append("")
    lines.append("## 4. 评测集")
    lines.append("")
    lines.append(f"- 总计 **{len(dataset_list)}** 条问题（去重后）：**{meta['synthetic']}** 条合成证据题 + **{meta['naturalFaq']}** 条原文 FAQ。")
    lines.append("- 合成题：每个 chunk 8 条，覆盖全部 41 个 chunks；四种风格各 82 条（factoid / advice / scenario / paraphrase）。")
    lines.append("- 合成题由 `deepseek-flash` 生成，要求给出一段必须在源 chunk 中逐字出现的 `evidence_quote`；")
    lines.append("  全部 374 条引文都通过 NFKC + 去空白后的逐字校验（exact 374 / loose 0）。")
    lines.append("- Gold 标注规则：**所有**包含该引文的 active chunk；自然 FAQ 用原文问句匹配，位置相同。")
    lines.append(f"- 平均 gold 数 {results[available_modes[0]]['metrics']['avgGoldCount']:.2f}；gold 数分布："
                 + "，".join(f"{k} 个：{v} 题" for k, v in meta["goldSizeCounts"].items()) + "。")
    lines.append("")
    lines.append("### 复现命令")
    lines.append("")
    lines.append("```bash")
    lines.append("LLM_PROVIDER=openai-compatible node --env-file=.env --import tsx \\")
    lines.append("  scripts/eval-build-dataset.ts --per-chunk 8 --concurrency 4")
    lines.append("LLM_PROVIDER=openai-compatible node --env-file=.env --import tsx \\")
    lines.append("  scripts/eval-retrieval.ts --modes bm25,dense,hybrid --top-k 20")
    lines.append("LLM_PROVIDER=openai-compatible node --env-file=.env --import tsx \\")
    lines.append("  scripts/eval-retrieval.ts --modes hyde --top-k 20 --hyde-concurrency 4")
    lines.append("python3 scripts/eval-report.py")
    lines.append("```")
    lines.append("")
    lines.append("## 5. 关键观察与限制")
    lines.append("")
    bm = results["bm25"]["metrics"]
    hy = results.get("hybrid", {}).get("metrics", {})
    de = results.get("dense", {}).get("metrics", {})
    if hy and de:
        best_hit = max(available_modes, key=lambda mode: results[mode]["metrics"]["hit1"])
        best_recall = max(available_modes, key=lambda mode: results[mode]["metrics"]["recall20"])
        best_precision = max(available_modes, key=lambda mode: results[mode]["metrics"]["precision20"])
        lines.append(
            f"- 点估计上，{MODE_LABELS[best_hit]} 的 Hit@1 最高（{pct(results[best_hit]['metrics']['hit1'])}）；"
            f"{MODE_LABELS[best_recall]} 的 Recall@20 最高（{pct(results[best_recall]['metrics']['recall20'])}）；"
            f"{MODE_LABELS[best_precision]} 的 Precision@20 最高（{pct(results[best_precision]['metrics']['precision20'])}）；"
            f"Dense 单独使用明显较弱（Hit@1 {pct(de['hit1'])}，Recall@20 {pct(de['recall20'])}）。"
        )
        lines.append(
            f"- 成对聚类 bootstrap 下，BM25 相对 Dense 的 Hit@1 优势为 "
            f"{(bm['hit1'] - de['hit1']) * 100:.2f} pp，95% CI "
            f"[{summary['pairedDifferences']['bm25 - dense']['hit1']['clusterCI95'][0] * 100:.2f}, "
            f"{summary['pairedDifferences']['bm25 - dense']['hit1']['clusterCI95'][1] * 100:.2f}]；"
            "但 BM25 与 Hybrid 的 Hit@1 差区间跨 0，不能据此判定 BM25 稳定优于 Hybrid。"
        )
    if "hyde" in results:
        hm = results["hyde"]["metrics"]
        lines.append(
            f"- HyDE 的 Hit@1 {pct(hm['hit1'])}、Recall@20 {pct(hm['recall20'])}、"
            f"Precision@20 {pct(hm['precision20'])}；与 Hybrid 的差异请对照置信区间，不把微小差异当结论。"
        )
    lines.append(
        "- **重要限制 1（语料规模）**：只有 41 个 chunks。随机取 20 个的 Recall@20 期望就有 48.78%，"
        "因此 Recall@20 / Precision@20 的天花板/地板都很拥挤，不能外推到万级语料。"
    )
    lines.append(
        "- **重要限制 2（合成题偏差）**：合成题由 LLM 从 chunk 生成，问题常保留原词；自然 FAQ 也是文档自带问法，"
        "存在词汇重叠。该评测反映的是“有提示检索”而不是完全独立的开放域问答。"
    )
    lines.append(
        "- **重要限制 3（gold 定义）**：gold 只按“包含逐字证据引文的 chunk”判定；若另一个 chunk 用同义改写回答了同一事实而没有该引文，会记为不相关。"
        "这是可复核的保守口径，但可能低估真实语义召回。"
    )
    lines.append(
        "- **重要限制 4（生成/评测同源）**：合成题与 HyDE 都用 deepseek-flash；HyDE 的数字可能受同源模型影响，"
        "不能视为跨模型泛化结论。"
    )
    lines.append("")
    lines.append("## 6. 产物")
    lines.append("")
    lines.append("- `questions.jsonl`：374 条问题、答案、逐字证据引文、gold chunk ID。")
    lines.append("- `dataset.meta.json`：数据集统计。")
    lines.append("- `results.<mode>.json`：逐题结果、指标、风格切片。")
    lines.append("- `summary.json` / `summary.csv`：聚合指标与聚类 bootstrap CI。")
    lines.append("- `per_question.csv`：每道题 × 每个模式的排序结果（可逐条复核）。")
    lines.append("- `scripts/eval-build-dataset.ts`、`scripts/eval-retrieval.ts`、`scripts/eval-report.py`：复现脚本。")
    lines.append("")
    (OUT / "report.md").write_text("\n".join(lines), encoding="utf-8")
    print(f"wrote {OUT / 'report.md'}")
    print(f"wrote {OUT / 'summary.json'}")
    print(f"wrote {OUT / 'summary.csv'}")
    print(f"wrote {OUT / 'per_question.csv'}")


if __name__ == "__main__":
    main()
