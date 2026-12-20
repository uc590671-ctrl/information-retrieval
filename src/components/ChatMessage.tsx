/** 极简无边框会话消息：用户轻气泡 / 助手正文 + 折叠引用胶囊 + 检索摘要 / 失败卡。 */

"use client";

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { ConversationMessageDTO } from "@/lib/api/contracts";
import { errorHintForCode, type ApiErrorInfo } from "./api";
import {
  citationLocationText,
  degradationLabel,
  formatFullDateTime,
  isLikelyRetryableCode,
  modeLabel,
  parseAnswerSegments,
  NO_EVIDENCE_ANSWER_TEXT,
} from "./format";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  InfoIcon,
  LogoIcon,
  RetryIcon,
} from "./icons";
import { trackGlassGlint } from "./LiquidControls";

export interface ChatMessageProps {
  message: ConversationMessageDTO;
  retryQuestion?: string | null;
  liveError?: ApiErrorInfo | null;
  onRetryQuestion?: (question: string) => void;
  busy?: boolean;
}

/** 安全渲染纯文本片段中的 **加粗** 与 `行内代码`（不使用 innerHTML）。 */
function renderFormattedText(text: string): ReactNode {
  if (!text.includes("**") && !text.includes("`")) return text;
  const parts = text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code key={idx} className="inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

export function UserMessageCard({
  content,
  createdAt = null,
}: {
  content: string;
  createdAt?: string | null;
}) {
  return (
    <article
      className="message message--user"
      aria-label="你的消息"
      title={createdAt ? formatFullDateTime(createdAt) : undefined}
    >
      <div className="user-bubble glass-glint" onPointerMove={trackGlassGlint}>
        {content}
      </div>
    </article>
  );
}

export function ChatMessage({
  message,
  retryQuestion,
  liveError,
  onRetryQuestion,
  busy = false,
}: ChatMessageProps) {
  if (message.role === "user") {
    return <UserMessageCard content={message.content} createdAt={message.createdAt} />;
  }

  return (
    <article className="message message--assistant" aria-label="助手回答">
      <span className="assistant-mark" aria-hidden="true">
        <LogoIcon />
      </span>
      <div
        className="assistant-body liquid-dialog-card glass-glint"
        onPointerMove={trackGlassGlint}
      >
        {message.status === "failed" ? (
          <div className="failed-card">
            <FailedAnswerView
              message={message}
              retryQuestion={retryQuestion}
              liveError={liveError}
              onRetryQuestion={onRetryQuestion}
              busy={busy}
            />
          </div>
        ) : (
          <AssistantAnswerView message={message} />
        )}
      </div>
    </article>
  );
}

function AssistantAnswerView({ message }: { message: ConversationMessageDTO }) {
  const uid = useId();
  const citationsPanelId = `${uid}-citations-panel`;

  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const citations = useMemo(
    () => (Array.isArray(message.citations) ? message.citations : []),
    [message.citations],
  );
  const retrieval = message.retrieval;
  const content = message.content ?? "";

  const segments = useMemo(
    () => parseAnswerSegments(content, citations),
    [content, citations],
  );
  const citationById = useMemo(() => {
    const map = new Map<string, (typeof citations)[number]>();
    for (const citation of citations) {
      if (!map.has(citation.citationId)) map.set(citation.citationId, citation);
    }
    return map;
  }, [citations]);

  const cardRefs = useRef<Record<string, HTMLLIElement | null>>({});
  const [citationsOpen, setCitationsOpen] = useState(false);
  const [activeCitationId, setActiveCitationId] = useState<string | null>(null);
  const [scrollNonce, setScrollNonce] = useState(0);

  useEffect(() => {
    if (!activeCitationId || !citationsOpen) return;
    const timer = window.setTimeout(() => {
      const element = cardRefs.current[activeCitationId];
      if (!element) return;
      element.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      element.focus({ preventScroll: true });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [activeCitationId, citationsOpen, scrollNonce]);

  function focusCitation(citationId: string) {
    if (!citationById.has(citationId)) return;
    setCitationsOpen(true);
    setActiveCitationId(citationId);
    setScrollNonce((nonce) => nonce + 1);
  }

  async function handleCopy() {
    if (!content.trim()) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
    } catch {
      // 忽略剪贴板不可用。
    }
  }

  const hasText = content.trim().length > 0;

  return (
    <div className="assistant-answer">
      <div className="answer-text">
        {!hasText && segments.length === 0 ? (
          <span className="answer-empty">（模型未返回回答文本）</span>
        ) : (
          segments.map((segment, index) => {
            if (segment.kind === "text") {
              return <span key={`t-${index}`}>{renderFormattedText(segment.text)}</span>;
            }
            const citation = citationById.get(segment.citationId);
            const active = activeCitationId === segment.citationId;
            return (
              <button
                key={`c-${segment.citationId}-${index}`}
                type="button"
                className={`citation-chip ${active ? "is-active" : ""}`}
                onClick={() => focusCitation(segment.citationId)}
                aria-label={`查看引用 ${segment.citationId}${citation ? `：${citation.filename}` : ""}`}
                title={citation ? `${citation.filename} · ${citationLocationText(citation)}` : "点击查看引用原文"}
                aria-pressed={active}
              >
                {segment.citationId}
              </button>
            );
          })
        )}
      </div>

      {retrieval && retrieval.hitCount === 0 ? (
        <p className="inline-note inline-note--warn" role="note">
          <InfoIcon aria-hidden="true" />
          <span>未检索到相关片段（命中 0 条），请谨慎参考或先上传对应文档。</span>
        </p>
      ) : null}

      <div className="answer-meta-bar">
        {citations.length > 0 ? (
          <button
            type="button"
            className={`meta-pill meta-pill--interactive ${citationsOpen ? "is-open" : ""}`}
            aria-expanded={citationsOpen}
            aria-controls={citationsPanelId}
            onClick={() => setCitationsOpen((open) => !open)}
          >
            <span>引用来源 {citations.length}</span>
            <ChevronDownIcon className="meta-pill__chevron" />
          </button>
        ) : retrieval &&
          retrieval.hitCount > 0 &&
          content.trim() !== NO_EVIDENCE_ANSWER_TEXT ? (
          <span className="meta-pill meta-pill--muted">无引用标注</span>
        ) : null}

        {retrieval ? (
          <span
            className="meta-pill meta-pill--muted"
            title={`检索词：${retrieval.queryUsed || "—"}${retrieval.traceId ? `\nTrace ID：${retrieval.traceId}` : ""}`}
          >
            {modeLabel(retrieval.mode)} · {retrieval.hitCount} 条
          </span>
        ) : null}

        {retrieval?.degraded ? (
          <span
            className="meta-pill meta-pill--warn"
            title={
              degradationLabel(retrieval.degradationReason) ??
              "本次检索已降级，请留意结果可靠性。"
            }
          >
            已降级
          </span>
        ) : null}

        {hasText ? (
          <button
            type="button"
            className={`meta-icon-btn ${copied ? "is-copied" : ""}`}
            onClick={() => {
              void handleCopy();
            }}
            aria-label={copied ? "已复制" : "复制回答"}
            title={copied ? "已复制" : "复制回答"}
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </button>
        ) : null}
      </div>

      {retrieval?.degraded ? (
        <p className="degradation-note">
          {degradationLabel(retrieval.degradationReason) ??
            "检索结果已降级，请留意回答的可靠性。"}
        </p>
      ) : null}

      {citations.length > 0 ? (
        <div
          id={citationsPanelId}
          className={`accordion-collapse ${citationsOpen ? "is-open" : ""}`}
          aria-hidden={!citationsOpen}
        >
          <div className="accordion-collapse__inner">
            <ol className="citation-list">
              {citations.map((citation, index) => {
                const active = activeCitationId === citation.citationId;
                return (
                  <li
                    key={`${citation.citationId}-${index}-${active ? scrollNonce : 0}`}
                    ref={(element) => {
                      cardRefs.current[citation.citationId] = element;
                    }}
                    tabIndex={citationsOpen ? -1 : undefined}
                    className={`citation-card ${active ? "is-active is-pulse" : ""}`}
                    aria-label={`引用 ${citation.citationId}`}
                  >
                    <div className="citation-card__head">
                      <span className="citation-id">{citation.citationId}</span>
                      <span className="citation-card__filename">{citation.filename}</span>
                      <span className="citation-card__location">
                        {citationLocationText(citation)}
                      </span>
                    </div>
                    <blockquote className="citation-card__quote">
                      <span className="sr-only">原文摘录：</span>
                      {citation.quote}
                    </blockquote>
                  </li>
                );
              })}
            </ol>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function FailedAnswerView({
  message,
  retryQuestion,
  liveError,
  onRetryQuestion,
  busy,
}: {
  message: ConversationMessageDTO;
  retryQuestion?: string | null;
  liveError?: ApiErrorInfo | null;
  onRetryQuestion?: (question: string) => void;
  busy: boolean;
}) {
  const code = liveError?.code ?? message.errorCode ?? null;
  const messageText =
    liveError?.message ??
    message.errorMessage ??
    "回答生成失败，请稍后重试。";
  const hint = liveError?.hint ?? (code ? errorHintForCode(code) : null);
  const retryable = liveError ? liveError.retryable : isLikelyRetryableCode(code);
  const requestId = liveError?.requestId ?? null;
  const canRetry = retryable && Boolean(retryQuestion) && Boolean(onRetryQuestion);

  return (
    <div className="failed-answer" role="alert">
      <div className="failed-answer__head">
        <AlertTriangleIcon className="failed-answer__icon" />
        <span className="failed-answer__title">生成失败</span>
        {code ? <code className="error-notice__code">{code}</code> : null}
      </div>
      <p className="failed-answer__message">{messageText}</p>
      {hint ? <p className="failed-answer__hint">{hint}</p> : null}
      {requestId ? (
        <p className="error-notice__meta">
          请求 ID <code>{requestId}</code>
        </p>
      ) : null}
      {canRetry ? (
        <div className="failed-answer__actions">
          <button
            type="button"
            className="btn btn--soft btn--sm"
            onClick={() => {
              if (retryQuestion && onRetryQuestion) onRetryQuestion(retryQuestion);
            }}
            disabled={busy}
          >
            <RetryIcon />
            <span>{busy ? "提交中…" : "重试此问题"}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
