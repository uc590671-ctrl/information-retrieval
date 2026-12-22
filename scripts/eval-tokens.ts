/** 只读回放已有排名。没有模型请求，不创建索引、会话或 trace。 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { countTokens } from "@/lib/chunking/tokenizer";
import { getConfig } from "@/lib/config";
import { RETRIEVAL_MODES } from "@/lib/config/limits";
import type { EvidenceItem, SearchHit } from "@/lib/domain/types";
import { buildAnswerPrompt, compactEvidence, fitEvidenceToTokenBudget } from "@/lib/rag";
import { mapChunk } from "@/lib/storage/chunkRepo";

interface Question {
  id: string;
  question: string;
  evidence_quote: string;
  quote_match: "exact" | "loose";
  gold_chunk_ids: string[];
}

interface Ranking {
  id: string;
  question: string;
  topChunkIds: string[];
  error?: string;
}

// 与 eval-build-dataset 的原文匹配口径一致，必须在同一个真实来源里找到整段引文。
function containsQuote(items: EvidenceItem[], q: Question): boolean {
  function normalize(text: string) {
    const value = text.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
    return q.quote_match === "loose" ? value.replace(/[^\p{L}\p{N}]/gu, "") : value;
  }
  const quote = normalize(q.evidence_quote);
  return items.some((e) => q.gold_chunk_ids.includes(e.chunkId) && normalize(e.text).includes(quote));
}

const dir = process.argv[2] ?? "experiments/retrieval-eval-2026-12-19";
const read = (name: string) => readFileSync(join(dir, name), "utf8");
const config = getConfig();
const topK = config.retrieval.defaultTopK;
const { kbId } = JSON.parse(read("dataset.meta.json"));
const questions = read("questions.jsonl").trim().split("\n").map((line): Question => JSON.parse(line));
const db = new DatabaseSync(config.dbPath, { readOnly: true });
const rows = db.prepare(`
  SELECT c.*, d.filename FROM chunks c
  JOIN documents d ON d.id = c.document_id AND d.status = 'completed'
  JOIN document_index_versions v ON v.id = c.index_version_id AND v.state = 'active'
  WHERE c.knowledge_base_id = ?
`).all(kbId);
db.close();
const chunks = new Map(rows.map((row) => [String(row.id), {
  chunk: mapChunk(row), filename: String(row.filename),
}]));

console.log(`N=${questions.length}, topK=${topK}, o200k_base, 无历史，按消息正文计量`);
for (const mode of RETRIEVAL_MODES) {
  const saved: { rows: Ranking[]; topK: number } = JSON.parse(read(`results.${mode}.json`));
  const rankings = new Map(saved.rows.map((r) => [r.id, r]));
  if (saved.topK < topK) throw new Error("已保存的排名深度小于当前 topK");
  const budget = config.rag.modeEvidenceTokenBudgets[mode];
  let fullBody = 0, sentBody = 0, prompt = 0, before = 0, after = 0, lost = 0;
  for (const q of questions) {
    const row = rankings.get(q.id);
    if (!row || row.error || row.question !== q.question) throw new Error(`无有效排名 ${mode}/${q.id}`);
    const hits = row.topChunkIds.slice(0, topK).map((id, i): SearchHit => {
      const item = chunks.get(id);
      if (!item) throw new Error(`当前数据库缺少评测时的 active chunk ${id}，无法回放`);
      return { ...item, score: 0, rank: i + 1, source: mode === "hyde" ? "hybrid" : mode };
    });
    const full = fitEvidenceToTokenBudget(hits, budget);
    const sent = compactEvidence(full);
    const hadQuote = containsQuote(full, q);
    const hasQuote = containsQuote(sent, q);
    before += Number(hadQuote);
    after += Number(hasQuote);
    lost += Number(hadQuote && !hasQuote);
    fullBody += full.reduce((n, e) => n + e.tokenCount, 0);
    sentBody += sent.reduce((n, e) => n + e.tokenCount, 0);
    if (sent.length) {
      for (const message of buildAnswerPrompt(q.question, sent)) prompt += countTokens(message.content);
    }
  }
  const avg = (total: number) => Math.round(total / questions.length);
  console.log({ mode, budget, fullBody: avg(fullBody), sentBody: avg(sentBody),
    prompt: avg(prompt), before, after, lost });
}
