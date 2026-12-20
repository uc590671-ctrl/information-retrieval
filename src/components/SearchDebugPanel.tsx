/** 抽屉式「仅检索调试」面板：不调用回答生成，查看命中片段、分数与各路排名。 */

"use client";

import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { SEARCH_LIMITS } from "@/lib/config/limits";
import type { SearchRequest, SearchResponse } from "@/lib/api/contracts";
import { apiFetch, toApiErrorInfo } from "./api";
import type { ApiErrorInfo } from "./api";
import {
  citationLocationText,
  degradationLabel,
  formatScore,
  modeLabel,
  shortId,
  sourceLabel,
  type ChatSettings,
} from "./format";
import { SearchIcon, XIcon } from "./icons";
import { ErrorNotice, Spinner } from "./ui";

export interface SearchDebugPanelProps {
  kbId: string;
  settings: ChatSettings;
  conversationId: string | null;
  onClose?: () => void;
}

export default function SearchDebugPanel({
  kbId,
  settings,
  conversationId,
  onClose,
}: SearchDebugPanelProps) {
  const uid = useId();
  const inputId = `${uid}-search-debug-query`;
  const errorId = `${uid}-search-debug-error`;

  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [error, setError] = useState<ApiErrorInfo | null>(null);
  const [result, setResult] = useState<SearchResponse | null>(null);
  const [lastRun, setLastRun] = useState<{
    query: string;
    mode: string;
    topK: number;
    rewriteEnabled: boolean;
    allowBm25Fallback: boolean;
  } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    setResult(null);
    setError(null);
    setLocalError(null);
    setQuery("");
    setLastRun(null);
  }, [kbId]);

  useEffect(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
      setLoading(false);
    }
    setResult(null);
    setError(null);
    setLastRun(null);
  }, [
    settings.mode,
    settings.topK,
    settings.rewriteEnabled,
    settings.allowBm25Fallback,
    conversationId,
  ]);

  const maxHitScore = useMemo(() => {
    if (!result || result.hits.length === 0) return 0;
    return result.hits.reduce((acc, hit) => {
      const val = typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0;
      return Math.max(acc, val);
    }, 0);
  }, [result]);

  async function runSearch(rawQuery: string) {
    const trimmed = rawQuery.trim();
    if (!trimmed) {
      setLocalError("请输入检索词。");
      return;
    }
    if (trimmed.length > SEARCH_LIMITS.queryMaxChars) {
      setLocalError(`最多 ${SEARCH_LIMITS.queryMaxChars} 字。`);
      return;
    }
    setLocalError(null);
    setError(null);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    const body: SearchRequest = {
      query: trimmed,
      mode: settings.mode,
      topK: settings.topK,
      rewriteEnabled: settings.rewriteEnabled,
      allowBm25Fallback: settings.allowBm25Fallback,
      ...(conversationId ? { conversationId } : {}),
    };
    const snapshot = {
      query: trimmed,
      mode: settings.mode,
      topK: settings.topK,
      rewriteEnabled: settings.rewriteEnabled,
      allowBm25Fallback: settings.allowBm25Fallback,
    };
    try {
      const res = await apiFetch<SearchResponse>(
        `/api/knowledge-bases/${encodeURIComponent(kbId)}/search`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
          timeoutMs: 120_000,
        },
      );
      if (controller.signal.aborted || !mountedRef.current) return;
      setResult(res);
      setLastRun(snapshot);
    } catch (caught) {
      if (controller.signal.aborted || !mountedRef.current) return;
      const info = toApiErrorInfo(caught);
      if (info.kind === "aborted") return;
      setError(info);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        if (mountedRef.current) setLoading(false);
      }
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void runSearch(query);
  }

  return (
    <section className="drawer-panel" aria-labelledby="debug-heading">
      <header className="drawer-panel__head">
        <div>
          <h2 id="debug-heading" className="drawer-panel__title">
            检索调试
          </h2>
          <p className="drawer-panel__sub">
            当前模式：{modeLabel(settings.mode)} · Top {settings.topK}
            {settings.rewriteEnabled ? " · Rewrite 开" : ""}
          </p>
        </div>
        {onClose ? (
          <div className="drawer-panel__actions">
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label="关闭检索调试面板"
              title="关闭"
            >
              <XIcon />
            </button>
          </div>
        ) : null}
      </header>

      <div className="drawer-panel__body">
        <form className="search-debug__form" onSubmit={handleSubmit}>
          <label className="sr-only" htmlFor={inputId}>
            检索词
          </label>
          <input
            id={inputId}
            className="text-input"
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              if (localError) setLocalError(null);
            }}
            placeholder="输入检索词查看召回片段与分数…"
            maxLength={SEARCH_LIMITS.queryMaxChars}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={localError ? true : undefined}
            aria-describedby={localError ? errorId : undefined}
          />
          <button type="submit" className="btn btn--primary btn--sm" disabled={loading}>
            {loading ? <Spinner size="sm" /> : <SearchIcon />}
            <span>{loading ? "检索中" : "检索"}</span>
          </button>
        </form>

        {localError ? (
          <p className="field-error" id={errorId} role="alert">
            {localError}
          </p>
        ) : null}

        {error ? (
          <ErrorNotice
            error={error}
            title="检索失败"
            compact
            onRetry={
              error.retryable && lastRun
                ? () => {
                    setQuery(lastRun.query);
                    void runSearch(lastRun.query);
                  }
                : error.retryable
                  ? () => {
                      void runSearch(query);
                    }
                  : undefined
            }
          />
        ) : null}

        {result ? (
          <div className="search-debug__result" aria-live="polite">
            <div className="search-debug__meta">
              <span className="meta-pill meta-pill--muted">{modeLabel(result.mode)}</span>
              <span className="meta-pill meta-pill--muted">命中 {result.hits.length} 条</span>
              {result.degraded ? <span className="meta-pill meta-pill--warn">已降级</span> : null}
              {result.mockMode ? <span className="meta-pill meta-pill--muted">Mock</span> : null}
            </div>

            {result.degraded ? (
              <p className="degradation-note">
                {degradationLabel(result.degradationReason) ?? "检索结果已降级。"}
              </p>
            ) : null}

            <p className="search-debug__query">
              <span>检索词：</span>
              <strong>{result.queryUsed || "—"}</strong>
            </p>

            {result.rewrite?.requested ? (
              <p className="search-debug__query">
                <span>改写：</span>
                <span>
                  {result.rewrite.applied
                    ? `已应用（原词：${result.rewrite.originalQuery}）`
                    : `未应用${result.rewrite.reason ? `（${result.rewrite.reason}）` : ""}`}
                </span>
              </p>
            ) : null}

            {result.hits.length === 0 ? (
              <div className="empty-state">
                <p className="empty-state__title">无命中片段</p>
              </div>
            ) : (
              <ol className="debug-hit-list">
                {result.hits.map((hit) => {
                  const rawScore =
                    typeof hit.score === "number" && Number.isFinite(hit.score)
                      ? hit.score
                      : 0;
                  const scorePct =
                    maxHitScore > 0
                      ? Math.max(10, Math.min(100, Math.round((rawScore / maxHitScore) * 100)))
                      : 0;
                  return (
                    <li key={`${hit.chunkId}-${hit.rank}`} className="debug-hit">
                      <div className="debug-hit__head">
                        <span className="debug-hit__rank">#{hit.rank}</span>
                        <span className="debug-hit__filename">{hit.filename}</span>
                        <span className="debug-hit__page">{citationLocationText(hit)}</span>
                        <span className="debug-hit__score-wrap">
                          <span className="debug-hit__score-bar" aria-hidden="true">
                            <span style={{ width: `${scorePct}%` }} />
                          </span>
                          <span className="debug-hit__score">{formatScore(hit.score)}</span>
                        </span>
                      </div>
                      <p className="debug-hit__text">{hit.text}</p>
                      <div className="debug-hit__foot">
                        <span className="source-chip">{sourceLabel(hit.source)}</span>
                        {hit.sourceRanks
                          ? Object.entries(hit.sourceRanks)
                              .filter(([, rank]) => typeof rank === "number")
                              .map(([source, rank]) => (
                                <span className="source-chip" key={`rank-${source}`}>
                                  {sourceLabel(source)} #{rank}
                                </span>
                              ))
                          : null}
                        {hit.sourceScores
                          ? Object.entries(hit.sourceScores)
                              .filter(([, score]) => typeof score === "number")
                              .map(([source, score]) => (
                                <span className="source-chip" key={`score-${source}`}>
                                  {sourceLabel(source)} {formatScore(score)}
                                </span>
                              ))
                          : null}
                        <span className="source-chip source-chip--id" title={hit.chunkId}>
                          {shortId(hit.chunkId, 8)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        ) : (
          <div className="empty-state">
            <p className="empty-state__text">
              只运行检索阶段，不调用大模型生成回答，方便检查召回质量与各路排序。
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
