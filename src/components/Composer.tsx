/** 首页和会话共用的提问框。 */

"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { SEARCH_LIMITS } from "@/lib/config/limits";
import {
  clampTopK,
  MODE_META,
  QUESTION_MAX_CHARS,
  type DocMeta,
  type ChatSettings,
} from "./format";
import {
  ChevronDownIcon,
  FolderIcon,
  SendIcon,
  UploadIcon,
} from "./icons";
import { trackGlassGlint } from "./LiquidControls";
import RetrievalSettings from "./RetrievalSettings";
import { Spinner } from "./ui";

export interface ComposerProps {
  kbId: string | null;
  docs: DocMeta;
  onOpenDocs?: () => void;
  onOpenDebug?: () => void;
  settings: ChatSettings;
  onSettingsChange: (patch: Partial<ChatSettings>) => void;
  draft: string;
  onDraftChange: (value: string) => void;
  sending: boolean;
  messagesLoading: boolean;
  onSubmit: (question: string, topKOverride?: number) => void;
  focusTick: number;
}

export default function Composer({
  kbId,
  docs,
  onOpenDocs,
  onOpenDebug,
  settings,
  onSettingsChange,
  draft,
  onDraftChange,
  sending,
  messagesLoading,
  onSubmit,
  focusTick,
}: ComposerProps) {
  const uid = useId();
  const questionId = `${uid}-question`;
  const overLimitId = `${uid}-over-limit`;
  const popoverId = `${uid}-settings-popover`;

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const composingRef = useRef(false);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);

  const trimmed = draft.trim();
  const trimmedLength = trimmed.length;
  const overLimit = trimmedLength > QUESTION_MAX_CHARS;

  const safeTopK = clampTopK(settings.topK);

  useEffect(() => {
    const element = textareaRef.current;
    if (!element) return;
    element.style.height = "auto";
    const next = Math.min(Math.max(element.scrollHeight, 46), 180);
    element.style.height = `${next}px`;
  }, [draft]);

  useEffect(() => {
    if (focusTick === 0) return;
    textareaRef.current?.focus();
  }, [focusTick]);

  const disabled = sending || messagesLoading || !kbId || trimmedLength === 0 || overLimit;
  const disabledReason = !kbId
    ? "请先选择知识库"
    : sending
      ? "正在检索并生成回答，请稍候"
      : messagesLoading
        ? "正在加载会话消息，请稍候"
        : trimmedLength === 0
          ? "请输入问题"
          : overLimit
            ? `问题不能超过 ${QUESTION_MAX_CHARS} 个字符`
            : "发送提问";

  function submitQuestion() {
    if (sending || messagesLoading || !kbId) return;
    const question = draft.trim();
    if (!question || question.length > QUESTION_MAX_CHARS) return;
    onSubmit(question, safeTopK);
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    submitQuestion();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter") return;
    if (event.nativeEvent.isComposing || composingRef.current) return;
    if (event.shiftKey && !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    submitQuestion();
  }

  const hasCustomFlags =
    settings.rewriteEnabled ||
    settings.allowBm25Fallback ||
    safeTopK !== SEARCH_LIMITS.topK.default;

  const allReady = docs.completed === docs.total;
  const docsStatus = docs.processing > 0
    ? `${docs.processing} 篇处理中`
    : docs.failed > 0
      ? `${docs.failed} 篇失败`
      : allReady ? "已就绪" : `${docs.completed} 篇已就绪`;

  return (
    <>
      <form
        className={`capsule-composer glass-glint ${inputFocused ? "is-focused" : ""}`}
        onPointerMove={trackGlassGlint}
        onSubmit={handleFormSubmit}
        aria-label="提问与检索设置"
        aria-busy={sending}
      >
        <label className="sr-only" htmlFor={questionId}>
          向知识库提问
        </label>
        <textarea
          id={questionId}
          ref={textareaRef}
          className={`capsule-composer__input ${overLimit ? "is-invalid" : ""}`}
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onFocus={() => setInputFocused(true)}
          onBlur={() => setInputFocused(false)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          placeholder="输入问题，查看答案和原文出处…"
          rows={1}
          spellCheck={false}
          aria-invalid={overLimit || undefined}
          aria-describedby={overLimit ? overLimitId : undefined}
        />

        {overLimit ? (
          <p className="field-error capsule-composer__error" id={overLimitId} role="alert">
            已输入 {trimmedLength} 字，超出 {QUESTION_MAX_CHARS} 字上限。
          </p>
        ) : null}

        {trimmedLength > QUESTION_MAX_CHARS * 0.8 && !overLimit ? (
          <span className="char-count" aria-hidden="true">
            {trimmedLength}/{QUESTION_MAX_CHARS}
          </span>
        ) : null}

        <div className="capsule-composer__bar">
          {onOpenDocs ? (
            <button
              type="button"
              className="capsule-tool"
              onClick={onOpenDocs}
              title="上传、查看与管理知识库文档"
            >
              {docs.total === 0 ? (
                <>
                  <UploadIcon />
                  <span>上传首份文档</span>
                </>
              ) : (
                <>
                  <FolderIcon />
                  <span>{docs.total} 篇文档</span>
                  {docs.processing > 0 ? <span className="mini-pulse" aria-hidden="true" /> : null}
                  <span className={`doc-status ${allReady ? "is-ready" : docs.failed ? "is-warning" : ""}`}>
                    {docsStatus}
                  </span>
                </>
              )}
            </button>
          ) : null}

          <div className="capsule-composer__right">
            <button
              ref={triggerRef}
              type="button"
              className={`capsule-mode-trigger ${popoverOpen ? "is-open" : ""}`}
              aria-haspopup="dialog"
              aria-expanded={popoverOpen}
              aria-controls={popoverOpen ? popoverId : undefined}
              onClick={() => setPopoverOpen(true)}
              title="切换检索模式或打开高级设置"
            >
              <span>{MODE_META[settings.mode].name}</span>
              {hasCustomFlags ? <span className="capsule-mode-trigger__dot" aria-hidden="true" /> : null}
              <ChevronDownIcon className="capsule-tool__caret" />
            </button>

            <button
              type="submit"
              className="capsule-send-btn"
              disabled={disabled}
              aria-label={sending ? "正在生成回答" : "发送提问"}
              title={disabledReason}
            >
              {sending ? <Spinner size="sm" /> : <SendIcon />}
            </button>
          </div>
        </div>
      </form>
      {popoverOpen ? (
        <RetrievalSettings
          id={popoverId}
          triggerRef={triggerRef}
          settings={settings}
          onSettingsChange={onSettingsChange}
          onOpenDebug={onOpenDebug}
          onClose={() => setPopoverOpen(false)}
        />
      ) : null}
    </>
  );
}
