/** 极简主画布：空会话居中胶囊舞台（柔和蓝晕） + 对话流底部悬浮胶囊舞台。 */

"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type {
  ConversationMessageDTO,
  KnowledgeBaseDTO,
} from "@/lib/api/contracts";
import type { ApiErrorInfo } from "./api";
import Composer from "./Composer";
import { ChatMessage, UserMessageCard } from "./ChatMessage";
import {
  precedingUserQuestion,
  warningLabel,
  type ChatSettings,
  type DocMeta,
  type MessagesState,
} from "./format";
import {
  ArrowDownIcon,
  AlignLeftIcon,
  ListOrderedIcon,
  NetworkIcon,
  InfoIcon,
  LogoIcon,
} from "./icons";
import { ErrorNotice, SkeletonBlock } from "./ui";

export interface ChatPendingTurn {
  question: string;
}

export interface ChatSendError {
  question: string;
  error: ApiErrorInfo;
}

export interface ChatPanelProps {
  kb: KnowledgeBaseDTO;
  docsMeta: DocMeta | null;
  selectedConversationId: string | null;
  messages: ConversationMessageDTO[];
  messagesState: MessagesState;
  messagesError: ApiErrorInfo | null;
  sending: boolean;
  pending: ChatPendingTurn | null;
  sendError: ChatSendError | null;
  warnings: string[];
  staleDocName: string | null;
  settings: ChatSettings;
  onSettingsChange: (patch: Partial<ChatSettings>) => void;
  draft: string;
  onDraftChange: (value: string) => void;
  focusTick: number;
  onComposerSubmit: (question: string, topKOverride?: number) => void;
  onRetryQuestion: (question: string) => void;
  onDismissSendError: () => void;
  onReloadMessages: () => void;
  onNewConversation: () => void;
  onClearConversation: () => void;
  clearingConversation: boolean;
  onPickExample: (question: string) => void;
  onOpenDocs: () => void;
  onOpenDebug: () => void;
  statusCapsule?: ReactNode;
}

const EXAMPLE_QUESTIONS = [
  { label: "总结要点", question: "总结知识库的核心内容", Icon: AlignLeftIcon },
  { label: "梳理步骤", question: "梳理文档中的关键步骤", Icon: ListOrderedIcon },
  { label: "提取概念", question: "列出核心概念并附引用", Icon: NetworkIcon },
];

function ChatSkeleton() {
  return (
    <div className="chat-skeleton" role="status" aria-live="polite">
      <span className="sr-only">正在加载会话消息…</span>
      <div className="chat-skeleton__row chat-skeleton__row--user" aria-hidden="true">
        <SkeletonBlock width={140} height={36} />
      </div>
      <div className="chat-skeleton__row" aria-hidden="true">
        <SkeletonBlock width={22} height={22} />
        <div className="chat-skeleton__body">
          <SkeletonBlock width="94%" height={14} />
          <SkeletonBlock width="78%" height={14} />
          <SkeletonBlock width="52%" height={14} />
        </div>
      </div>
    </div>
  );
}

export default function ChatPanel({
  kb,
  docsMeta,
  selectedConversationId,
  messages,
  messagesState,
  messagesError,
  sending,
  pending,
  sendError,
  warnings,
  staleDocName,
  settings,
  onSettingsChange,
  draft,
  onDraftChange,
  focusTick,
  onComposerSubmit,
  onRetryQuestion,
  onDismissSendError,
  onReloadMessages,
  onNewConversation,
  onClearConversation,
  clearingConversation,
  onPickExample,
  onOpenDocs,
  onOpenDebug,
  statusCapsule,
}: ChatPanelProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [staleConfirm, setStaleConfirm] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  useEffect(() => {
    setStaleConfirm(false);
  }, [staleDocName]);

  useEffect(() => {
    stickRef.current = true;
    setShowScrollBottom(false);
  }, [selectedConversationId]);

  function handleScroll() {
    const element = scrollRef.current;
    if (!element) return;
    const distanceToBottom =
      element.scrollHeight - element.scrollTop - element.clientHeight;
    stickRef.current = distanceToBottom < 96;
    setShowScrollBottom(distanceToBottom > 180);
  }

  function scrollToBottom() {
    const element = scrollRef.current;
    if (!element) return;
    stickRef.current = true;
    setShowScrollBottom(false);
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  }

  useEffect(() => {
    if (pending) stickRef.current = true;
    const element = scrollRef.current;
    if (!element) return;
    if (stickRef.current) {
      element.scrollTop = element.scrollHeight;
      setShowScrollBottom(false);
    }
  }, [messages, pending, sendError, warnings, selectedConversationId]);

  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
  const prevOfLast = messages.length >= 2 ? messages[messages.length - 2] : null;

  const lastIsFailedAssistant =
    lastMessage?.role === "assistant" && lastMessage?.status === "failed";
  const trailingFailedCapturesError = Boolean(
    lastIsFailedAssistant &&
      sendError &&
      prevOfLast?.role === "user" &&
      prevOfLast.content === sendError.question,
  );
  const liveErrorForLast = trailingFailedCapturesError ? sendError?.error ?? null : null;

  const sendErrorQuestionPersisted = sendError
    ? messages.some(
        (message) =>
          message.role === "user" && message.content.trim() === sendError.question.trim(),
      )
    : false;
  const pendingQuestionPersisted = pending
    ? messages.some(
        (message) =>
          message.role === "user" && message.content.trim() === pending.question.trim(),
      )
    : false;

  const standaloneSendError =
    sendError &&
    !trailingFailedCapturesError &&
    !(messagesState === "loading" && messages.length === 0)
      ? sendError
      : null;

  const isEmptyState =
    messages.length === 0 &&
    !pending &&
    !sendError &&
    !messagesError &&
    messagesState !== "loading" &&
    messagesState !== "error";

  const liveStatus = sending
    ? "正在检索并生成回答…"
    : messagesState === "loading"
      ? "正在加载会话消息…"
      : messagesState === "error"
        ? "会话消息加载失败"
        : "";

  const docs = docsMeta ?? {
    total: kb.documentCount,
    completed: kb.completedDocumentCount,
    processing: 0,
    failed: 0,
  };

  const composerElement = (
    <Composer
      kbId={kb.id}
      docs={docs}
      onOpenDocs={onOpenDocs}
      onOpenDebug={onOpenDebug}
      settings={settings}
      onSettingsChange={onSettingsChange}
      draft={draft}
      onDraftChange={onDraftChange}
      sending={sending}
      messagesLoading={messagesState === "loading"}
      onSubmit={onComposerSubmit}
      focusTick={focusTick}
    />
  );

  if (isEmptyState) {
    return (
      <section className="hero-stage" aria-label={`向 ${kb.name} 提问`}>
        <div className="hero-stage__center">
          <h1 className="hero-stage__title">向「{kb.name}」提问</h1>
          <div className="hero-stage__pills">{statusCapsule}</div>
          <div className="hero-stage__composer">{composerElement}</div>
          {docs.total > 0 ? (
            <div className="hero-stage__prompts" role="group" aria-label="快捷提问">
              {EXAMPLE_QUESTIONS.map(({ label, question, Icon }) => (
                <button
                  key={label}
                  type="button"
                  className="prompt-action"
                  title={question}
                  onClick={() => onPickExample(question)}
                >
                  <Icon />
                  {label}
                </button>
              ))}
            </div>
          ) : (
            <p className="hero-stage__hint">上传 PDF、Word、TXT 或 Markdown 文档后即可检索</p>
          )}
        </div>
      </section>
    );
  }

  /* ---------------- 对话进行中：无边框阅读流 + 底部悬浮胶囊 ---------------- */
  return (
    <section className="thread-stage" aria-label="会话问答">
      <div className="sr-only" role="status" aria-live="polite">
        {liveStatus}
      </div>

      <div className="thread-viewport">
        <div
          className="chat-scroll"
          ref={scrollRef}
          onScroll={handleScroll}
          role="log"
          aria-label="会话消息"
          aria-live="off"
          aria-relevant="additions text"
          tabIndex={0}
        >
          <div className="chat-thread">
            {statusCapsule ? <div className="thread-stage__top-notice">{statusCapsule}</div> : null}

            {staleDocName ? (
              <div className="stale-strip" role="status">
                <InfoIcon />
                <span>文档「{staleDocName}」已删除，历史引用可能已失效。</span>
                <div className="stale-strip__actions">
                  {staleConfirm ? (
                    <>
                      <button
                        type="button"
                        className="btn btn--danger btn--xs"
                        onClick={() => {
                          setStaleConfirm(false);
                          onClearConversation();
                        }}
                        disabled={clearingConversation || sending}
                      >
                        {clearingConversation ? "删除中…" : "确认删除"}
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--xs"
                        onClick={() => setStaleConfirm(false)}
                        disabled={clearingConversation}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="link-btn"
                        onClick={onNewConversation}
                      >
                        新对话
                      </button>
                      <button
                        type="button"
                        className="link-btn link-btn--danger"
                        onClick={() => setStaleConfirm(true)}
                        disabled={!selectedConversationId || sending || clearingConversation}
                      >
                        清空当前
                      </button>
                    </>
                  )}
                </div>
              </div>
            ) : null}
            {messagesError && messages.length === 0 ? (
              <ErrorNotice
                error={messagesError}
                title="会话消息加载失败"
                onRetry={onReloadMessages}
                extra={
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={onNewConversation}
                  >
                    发起新对话
                  </button>
                }
              />
            ) : null}

            {messagesState === "loading" && messages.length === 0 ? <ChatSkeleton /> : null}

            {messages.map((message, index) => {
              const isLast = index === messages.length - 1;
              const retryQuestion =
                message.role === "assistant" && message.status === "failed"
                  ? precedingUserQuestion(messages, index)
                  : null;
              const liveError =
                isLast && message.role === "assistant" && message.status === "failed"
                  ? liveErrorForLast
                  : null;
              return (
                <ChatMessage
                  key={message.id}
                  message={message}
                  retryQuestion={retryQuestion}
                  liveError={liveError}
                  onRetryQuestion={onRetryQuestion}
                  busy={sending}
                />
              );
            })}

            {pending ? (
              <>
                {!pendingQuestionPersisted ? (
                  <UserMessageCard content={pending.question} />
                ) : null}
                <article className="message message--assistant" aria-label="助手正在生成回答">
                  <span className="assistant-mark is-thinking" aria-hidden="true">
                    <LogoIcon />
                  </span>
                  <div className="assistant-body liquid-dialog-card liquid-dialog-card--pending">
                    <div className="thinking-line" role="status" aria-live="polite">
                      <span className="thinking-shimmer">正在检索并生成回答…</span>
                    </div>
                  </div>
                </article>
              </>
            ) : null}

            {standaloneSendError ? (
              <>
                {!sendErrorQuestionPersisted ? (
                  <UserMessageCard content={standaloneSendError.question} />
                ) : null}
                <div className="message message--assistant">
                  <span className="assistant-mark" aria-hidden="true">
                    <LogoIcon />
                  </span>
                  <div className="assistant-body">
                    <ErrorNotice
                      error={standaloneSendError.error}
                      title="发送失败"
                      onRetry={
                        standaloneSendError.error.retryable
                          ? () => onRetryQuestion(standaloneSendError.question)
                          : undefined
                      }
                      retryLabel="重试发送"
                      onDismiss={onDismissSendError}
                    />
                  </div>
                </div>
              </>
            ) : null}

            {warnings.length > 0 && !sending ? (
              <div className="chat-warnings" role="status">
                <ul>
                  {warnings.map((code, index) => (
                    <li key={`${code}-${index}`}>{warningLabel(code)}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        </div>

        <button
          type="button"
          className={`scroll-bottom-btn ${showScrollBottom ? "is-visible" : ""}`}
          onClick={scrollToBottom}
          aria-label="滚动到最新消息"
          tabIndex={showScrollBottom ? 0 : -1}
        >
          <ArrowDownIcon />
        </button>
      </div>

      {messagesError && messages.length > 0 ? (
        <div className="chat-inline-error">
          <ErrorNotice
            error={messagesError}
            title="会话同步失败，当前展示本地结果"
            compact
            onRetry={onReloadMessages}
          />
        </div>
      ) : null}

      <div className="thread-dock">
        <div className="thread-dock__inner">{composerElement}</div>
      </div>
    </section>
  );
}
