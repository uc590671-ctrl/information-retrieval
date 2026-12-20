/** 小型通用 UI 原件：错误卡、加载指示、内联确认、骨架。 */

import type { ReactNode } from "react";
import type { ApiErrorInfo } from "./api";
import { AlertTriangleIcon, RetryIcon } from "./icons";

export function Spinner({
  size = "md",
  className = "",
}: {
  size?: "sm" | "md";
  className?: string;
}) {
  return (
    <span
      className={`spinner spinner--${size} ${className}`.trim()}
      aria-hidden="true"
    />
  );
}

export interface ErrorNoticeProps {
  error: ApiErrorInfo;
  /** 例如「上传失败」「会话消息加载失败」；不传则不显示标题。 */
  title?: string;
  onRetry?: () => void;
  retryLabel?: string;
  retrying?: boolean;
  onDismiss?: () => void;
  dismissLabel?: string;
  /** 紧凑模式：用于列表行 / 侧栏。 */
  compact?: boolean;
  className?: string;
  /** 额外的操作按钮（例如「新建会话」）。 */
  extra?: ReactNode;
}

/**
 * 统一错误卡：始终直接展示 error.message，并补充按 code 生成的可操作提示、
 * 错误码、请求 ID 与（当 error.retryable 为 true 时由调用方提供的）重试按钮。
 */
export function ErrorNotice({
  error,
  title,
  onRetry,
  retryLabel = "重试",
  retrying = false,
  onDismiss,
  dismissLabel = "关闭",
  compact = false,
  className = "",
  extra,
}: ErrorNoticeProps) {
  const hint = error.hint ?? (error.retryable ? "可稍后重试。" : null);
  const actions: ReactNode[] = [];
  if (onRetry) {
    actions.push(
      <button
        key="retry"
        type="button"
        className="btn btn--soft btn--sm"
        onClick={onRetry}
        disabled={retrying}
      >
        {retrying ? <Spinner size="sm" /> : <RetryIcon />}
        <span>{retrying ? "重试中…" : retryLabel}</span>
      </button>,
    );
  }
  if (extra) actions.push(<span key="extra">{extra}</span>);
  if (onDismiss) {
    actions.push(
      <button
        key="dismiss"
        type="button"
        className="btn btn--ghost btn--sm"
        onClick={onDismiss}
      >
        {dismissLabel}
      </button>,
    );
  }

  return (
    <div
      className={`error-notice ${compact ? "error-notice--compact" : ""} ${className}`.trim()}
      role="alert"
    >
      <span className="error-notice__icon" aria-hidden="true">
        <AlertTriangleIcon />
      </span>
      <div className="error-notice__body">
        <div className="error-notice__head">
          {title ? <p className="error-notice__title">{title}</p> : null}
          {error.code && error.code !== "UNKNOWN_ERROR" ? (
            <code className="error-notice__code">{error.code}</code>
          ) : null}
        </div>
        <p className="error-notice__message">{error.message}</p>
        {hint ? <p className="error-notice__hint">{hint}</p> : null}
        {error.requestId || error.status ? (
          <p className="error-notice__meta">
            {error.requestId ? (
              <span>
                请求 ID <code>{error.requestId}</code>
              </span>
            ) : null}
            {error.status ? <span>HTTP {error.status}</span> : null}
          </p>
        ) : null}
        {actions.length > 0 ? (
          <div className="error-notice__actions">{actions}</div>
        ) : null}
      </div>
    </div>
  );
}

export interface InlineConfirmProps {
  message: ReactNode;
  confirmLabel?: string;
  busyLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
  className?: string;
}

/** 内联二次确认（不使用 window.confirm）。 */
export function InlineConfirm({
  message,
  confirmLabel = "确认",
  busyLabel = "处理中…",
  cancelLabel = "取消",
  tone = "danger",
  onConfirm,
  onCancel,
  busy = false,
  className = "",
}: InlineConfirmProps) {
  return (
    <div
      className={`inline-confirm inline-confirm--${tone} ${className}`.trim()}
      role="group"
      aria-label="确认操作"
    >
      <p className="inline-confirm__text">{message}</p>
      <div className="inline-confirm__actions">
        <button
          type="button"
          className={`btn btn--sm ${tone === "danger" ? "btn--danger" : "btn--primary"}`}
          onClick={onConfirm}
          disabled={busy}
        >
          {busy ? <Spinner size="sm" /> : null}
          <span>{busy ? busyLabel : confirmLabel}</span>
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onCancel}
          disabled={busy}
        >
          {cancelLabel}
        </button>
      </div>
    </div>
  );
}

export function SkeletonBlock({
  width,
  height = 14,
  className = "",
}: {
  width?: string | number;
  height?: number;
  className?: string;
}) {
  return (
    <span
      className={`skeleton ${className}`.trim()}
      style={{ width, height }}
      aria-hidden="true"
    />
  );
}

export function SkeletonRows({
  rows = 3,
  label = "加载中…",
  className = "",
}: {
  rows?: number;
  label?: string;
  className?: string;
}) {
  const widths = ["100%", "82%", "64%", "90%"];
  return (
    <div className={`skeleton-rows ${className}`.trim()} role="status" aria-live="polite">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }).map((_, index) => (
        <span
          key={index}
          className="skeleton skeleton-row"
          style={{ width: widths[index % widths.length] }}
          aria-hidden="true"
        />
      ))}
    </div>
  );
}
