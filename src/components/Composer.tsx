/** 液态玻璃悬浮胶囊输入区 + 弹出式液态检索参数面板（液滴分裂导航 + 水滴拉伸开关）。 */

"use client";

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { SEARCH_LIMITS } from "@/lib/config/limits";
import type { RetrievalMode } from "@/lib/domain/types";
import {
  clampTopK,
  MODE_META,
  QUESTION_MAX_CHARS,
  RETRIEVAL_MODE_OPTIONS,
  type ChatSettings,
} from "./format";
import {
  ChevronDownIcon,
  FolderIcon,
  PlusIcon,
  SearchIcon,
  SendIcon,
} from "./icons";
import {
  LiquidDropletNav,
  LiquidToggle,
  trackGlassGlint,
} from "./LiquidControls";
import { Spinner } from "./ui";

export interface ComposerProps {
  kbId: string | null;
  docsCount?: number;
  docsProcessing?: number;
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

const MIN_TOP_K = SEARCH_LIMITS.topK.min;
const MAX_TOP_K = SEARCH_LIMITS.topK.max;

export default function Composer({
  kbId,
  docsCount = 0,
  docsProcessing = 0,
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
  const modeDescId = `${uid}-mode-desc`;
  const topKNumberId = `${uid}-topk-number`;
  const topKNoticeId = `${uid}-topk-notice`;
  const popoverId = `${uid}-settings-popover`;

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const popoverWrapRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);

  const [topKText, setTopKText] = useState(() => String(settings.topK));
  const [topKNotice, setTopKNotice] = useState<string | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);

  const trimmed = draft.trim();
  const trimmedLength = trimmed.length;
  const overLimit = trimmedLength > QUESTION_MAX_CHARS;

  const modeOptions = useMemo(
    () =>
      RETRIEVAL_MODE_OPTIONS.map((mode) => ({
        value: mode,
        label: MODE_META[mode].label,
        title: MODE_META[mode].description,
      })),
    [],
  );

  const safeTopK = clampTopK(settings.topK);
  const rangePct =
    MAX_TOP_K > MIN_TOP_K
      ? ((safeTopK - MIN_TOP_K) / (MAX_TOP_K - MIN_TOP_K)) * 100
      : 0;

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

  useEffect(() => {
    if (!popoverOpen) return;
    function handlePointerDown(event: MouseEvent) {
      if (
        popoverWrapRef.current &&
        !popoverWrapRef.current.contains(event.target as Node)
      ) {
        setPopoverOpen(false);
      }
    }
    function handleEsc(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") setPopoverOpen(false);
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [popoverOpen]);

  const parsedTopK = Number(topKText.trim());
  const topKOutOfRange =
    topKText.trim() === "" ||
    !Number.isFinite(parsedTopK) ||
    !Number.isInteger(parsedTopK) ||
    parsedTopK < MIN_TOP_K ||
    parsedTopK > MAX_TOP_K;

  function handleRangeChange(value: number) {
    const next = clampTopK(value);
    setTopKText(String(next));
    setTopKNotice(null);
    onSettingsChange({ topK: next });
  }

  function handleTopKInputChange(raw: string) {
    setTopKText(raw);
    if (raw.trim() === "") {
      setTopKNotice(`请输入 ${MIN_TOP_K}–${MAX_TOP_K} 的整数。`);
      return;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      setTopKNotice(`请输入 ${MIN_TOP_K}–${MAX_TOP_K} 的整数。`);
      return;
    }
    const clamped = clampTopK(parsed);
    onSettingsChange({ topK: clamped });
    if (parsed !== clamped || String(clamped) !== raw.trim()) {
      setTopKNotice(`范围 ${MIN_TOP_K}–${MAX_TOP_K}，将按 ${clamped} 处理。`);
    } else {
      setTopKNotice(null);
    }
  }

  function handleTopKBlur() {
    const raw = topKText.trim();
    const parsed = Number(raw);
    if (raw === "" || !Number.isFinite(parsed)) {
      const fallback = clampTopK(settings.topK);
      setTopKText(String(fallback));
      setTopKNotice(null);
      return;
    }
    const clamped = clampTopK(parsed);
    setTopKText(String(clamped));
    if (clamped !== settings.topK) onSettingsChange({ topK: clamped });
    setTopKNotice(null);
  }

  function resolveTopK(): number {
    const raw = topKText.trim();
    const parsed = Number(raw);
    if (raw !== "" && Number.isFinite(parsed)) return clampTopK(parsed);
    return clampTopK(settings.topK);
  }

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
    const effectiveTopK = resolveTopK();
    setTopKText(String(effectiveTopK));
    setTopKNotice(null);
    setPopoverOpen(false);
    if (effectiveTopK !== settings.topK) onSettingsChange({ topK: effectiveTopK });
    onSubmit(question, effectiveTopK);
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

  return (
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
        placeholder="想问什么，我在呢…"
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

      <div className="capsule-composer__bar">
        <div className="capsule-composer__tools">
          {onOpenDocs ? (
            <button
              type="button"
              className="capsule-tool capsule-tool--icon"
              onClick={onOpenDocs}
              aria-label="上传或管理文档"
              title="上传文档"
            >
              <PlusIcon />
            </button>
          ) : null}

          {onOpenDocs ? (
            <button
              type="button"
              className="capsule-tool"
              onClick={onOpenDocs}
              title="查看与管理知识库文档"
            >
              <FolderIcon />
              <span>文档 {docsCount}</span>
              {docsProcessing > 0 ? <span className="mini-pulse" aria-hidden="true" /> : null}
              <ChevronDownIcon className="capsule-tool__caret" />
            </button>
          ) : null}

          {onOpenDebug ? (
            <button
              type="button"
              className="capsule-tool"
              onClick={onOpenDebug}
              title="打开仅检索调试抽屉（查看命中片段与分数）"
            >
              <SearchIcon />
              <span>检索调试</span>
            </button>
          ) : null}
        </div>

        <div className="capsule-composer__right">
          {trimmedLength > QUESTION_MAX_CHARS * 0.8 ? (
            <span
              className={`char-count ${overLimit ? "is-over" : ""}`}
              aria-hidden="true"
            >
              {trimmedLength}/{QUESTION_MAX_CHARS}
            </span>
          ) : null}

          <div className="popover-anchor" ref={popoverWrapRef}>
            <button
              type="button"
              className={`capsule-mode-trigger ${popoverOpen ? "is-open" : ""}`}
              aria-expanded={popoverOpen}
              aria-controls={popoverId}
              onClick={() => setPopoverOpen((open) => !open)}
              title="液态检索设置（模式 / Top K / Query rewrite / BM25 回退）"
            >
              <span>{MODE_META[settings.mode].label}</span>
              {hasCustomFlags ? <span className="capsule-mode-trigger__dot" aria-hidden="true" /> : null}
              <ChevronDownIcon className="capsule-tool__caret" />
            </button>

            {popoverOpen ? (
              <div
                id={popoverId}
                className="settings-popover glass-glint"
                onPointerMove={trackGlassGlint}
                role="dialog"
                aria-label="检索参数设置"
              >
                <div className="mode-field" aria-describedby={modeDescId}>
                  <span className="popover-label">检索模式</span>
                  <LiquidDropletNav<RetrievalMode>
                    ariaLabel="检索模式切换"
                    options={modeOptions}
                    value={settings.mode}
                    onChange={(mode) => onSettingsChange({ mode })}
                  />
                  <p className="mode-desc" id={modeDescId}>
                    {MODE_META[settings.mode].description}
                  </p>
                </div>

                <div className="topk-field">
                  <div className="topk-head">
                    <label className="popover-label" htmlFor={topKNumberId}>
                      召回数量 Top K
                    </label>
                    <span className="field-hint">
                      {MIN_TOP_K}–{MAX_TOP_K}
                    </span>
                  </div>
                  <div className="topk-controls">
                    <input
                      type="range"
                      className="range"
                      min={MIN_TOP_K}
                      max={MAX_TOP_K}
                      step={1}
                      value={safeTopK}
                      style={{ "--pct": `${rangePct}%` } as CSSProperties}
                      onChange={(event) => handleRangeChange(Number(event.target.value))}
                      aria-label={`Top K 滑块（${MIN_TOP_K}–${MAX_TOP_K}）`}
                    />
                    <input
                      id={topKNumberId}
                      className="topk-number"
                      type="number"
                      inputMode="numeric"
                      min={MIN_TOP_K}
                      max={MAX_TOP_K}
                      step={1}
                      value={topKText}
                      onChange={(event) => handleTopKInputChange(event.target.value)}
                      onBlur={handleTopKBlur}
                      aria-invalid={topKOutOfRange || undefined}
                      aria-describedby={topKNotice ? topKNoticeId : undefined}
                    />
                  </div>
                  {topKNotice ? (
                    <p className="field-warn" id={topKNoticeId} role="status">
                      {topKNotice}
                    </p>
                  ) : null}
                </div>

                <div className="popover-switches">
                  <LiquidToggle
                    checked={settings.rewriteEnabled}
                    onChange={(rewriteEnabled) =>
                      onSettingsChange({ rewriteEnabled })
                    }
                    title="Query rewrite"
                    description="结合对话上下文改写检索词"
                  />

                  <LiquidToggle
                    checked={settings.allowBm25Fallback}
                    onChange={(allowBm25Fallback) =>
                      onSettingsChange({ allowBm25Fallback })
                    }
                    title="模型不匹配回退 BM25"
                    description="向量模型不一致时改用关键词检索"
                  />
                </div>
              </div>
            ) : null}
          </div>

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
  );
}
