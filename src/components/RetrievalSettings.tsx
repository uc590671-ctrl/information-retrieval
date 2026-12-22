"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { SEARCH_LIMITS } from "@/lib/config/limits";
import {
  clampTopK,
  MODE_META,
  RETRIEVAL_MODE_OPTIONS,
  type ChatSettings,
} from "./format";
import { CheckIcon, ChevronDownIcon, SearchIcon, SlidersIcon, XIcon } from "./icons";
import { LiquidSlider, LiquidToggle } from "./LiquidControls";

interface RetrievalSettingsProps {
  id: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  settings: ChatSettings;
  onSettingsChange: (patch: Partial<ChatSettings>) => void;
  onOpenDebug?: () => void;
  onClose: () => void;
}

const MIN_TOP_K = SEARCH_LIMITS.topK.min;
const MAX_TOP_K = SEARCH_LIMITS.topK.max;

export default function RetrievalSettings({
  id,
  triggerRef,
  settings,
  onSettingsChange,
  onOpenDebug,
  onClose,
}: RetrievalSettingsProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [advanced, setAdvanced] = useState(false);
  const [topKText, setTopKText] = useState(() => String(settings.topK));
  const [topKNotice, setTopKNotice] = useState<string | null>(null);
  const topKNumberId = `${id}-topk-number`;
  const topKNoticeId = `${id}-topk-notice`;
  const safeTopK = clampTopK(settings.topK);

  // 原生对话框位于顶层，不受输入框的模糊、裁剪和动画变换影响。
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const trigger = triggerRef.current;
    if (!dialog || !trigger) return;
    const viewport = window.visualViewport;
    const position = () => {
      const height = viewport?.height ?? window.innerHeight;
      const bottom = window.innerHeight - height - (viewport?.offsetTop ?? 0);
      dialog.style.setProperty("--visible-height", `${height}px`);
      dialog.style.setProperty("--keyboard-inset", `${Math.max(0, bottom)}px`);

      // 切换子面板、显示输入提示或放大字号时，始终保留视口边距。
      const rect = trigger.getBoundingClientRect();
      const top = Math.max(12, rect.top - dialog.offsetHeight - 10);
      dialog.style.setProperty("--menu-top", `${top}px`);
      dialog.style.setProperty("--trigger-right", `${window.innerWidth - rect.right}px`);
    };
    dialog.showModal();
    position();
    const observer = new ResizeObserver(position);
    observer.observe(dialog);
    window.addEventListener("resize", position);
    viewport?.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      viewport?.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
      dialog.close();
    };
  }, [triggerRef]);

  useLayoutEffect(() => {
    headingRef.current?.focus();
  }, [advanced]);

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

  return (
    <dialog
      ref={dialogRef}
      id={id}
      className="settings-popover"
      aria-labelledby={`${id}-title`}
      onClose={(event) => {
        if (!event.currentTarget.open) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      <div className="retrieval-panel">
        <header className="retrieval-panel__head">
          {advanced ? (
            <button
              type="button"
              className="retrieval-panel__back"
              aria-label="返回检索模式"
              onClick={() => setAdvanced(false)}
            >
              <ChevronDownIcon />
            </button>
          ) : null}
          <h2 id={`${id}-title`} ref={headingRef} tabIndex={-1}>
            {advanced ? "高级设置" : "检索模式"}
          </h2>
          <button
            type="button"
            aria-label="关闭检索设置"
            onClick={() => dialogRef.current?.close()}
          >
            <XIcon />
          </button>
        </header>

        {!advanced ? (
          <>
            {RETRIEVAL_MODE_OPTIONS.map((mode) => (
              <button
                key={mode}
                type="button"
                className="retrieval-option"
                title={MODE_META[mode].description}
                aria-pressed={settings.mode === mode}
                onClick={() => {
                  onSettingsChange({ mode });
                  dialogRef.current?.close();
                }}
              >
                {MODE_META[mode].name}
                <span>{MODE_META[mode].label}</span>
                {settings.mode === mode ? <CheckIcon /> : null}
              </button>
            ))}
            <button
              type="button"
              className="retrieval-more"
              onClick={() => setAdvanced(true)}
            >
              <SlidersIcon />
              高级设置与调试
              <ChevronDownIcon />
            </button>
          </>
        ) : (
          <>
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
                <LiquidSlider
                  min={MIN_TOP_K}
                  max={MAX_TOP_K}
                  step={1}
                  value={safeTopK}
                  onChange={handleRangeChange}
                  ariaLabel={`Top K 滑块（${MIN_TOP_K}–${MAX_TOP_K}）`}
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
                title="改写检索词"
                description="结合对话上下文补全问题"
              />

              <LiquidToggle
                checked={settings.allowBm25Fallback}
                onChange={(allowBm25Fallback) =>
                  onSettingsChange({ allowBm25Fallback })
                }
                title="允许回退到关键词检索"
                description="向量模型不匹配时使用 BM25"
              />
            </div>
            {onOpenDebug ? (
              <button
                type="button"
                className="retrieval-more"
                onClick={() => {
                  dialogRef.current?.close();
                  onOpenDebug();
                }}
              >
                <SearchIcon />
                检索调试
                <ChevronDownIcon />
              </button>
            ) : null}
          </>
        )}
      </div>
    </dialog>
  );
}
