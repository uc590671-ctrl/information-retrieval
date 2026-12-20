/** 画布右上角悬浮胶囊栏 + 极简模型状态胶囊提示。 */

"use client";

import { useState } from "react";
import type { ModelStatus } from "@/lib/api/contracts";
import { getMessages, type AppLanguage } from "./i18n";
import {
  AlertTriangleIcon,
  ComposeIcon,
  FolderIcon,
  PanelLeftIcon,
  SparklesIcon,
  XIcon,
} from "./icons";

export interface AppHeaderProps {
  modelStatus: ModelStatus;
  onOpenSettings?: () => void;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  onOpenDocs?: () => void;
  onNewConversation?: () => void;
  hasSelectedKb?: boolean;
  kbName?: string | null;
  docsCount?: number;
  docsProcessing?: number;
  language?: AppLanguage;
}

export default function AppHeader({
  sidebarOpen = true,
  onToggleSidebar,
  onOpenDocs,
  onNewConversation,
  hasSelectedKb = false,
  kbName,
  docsCount = 0,
  docsProcessing = 0,
  language = "zh-CN",
}: AppHeaderProps) {
  const ui = getMessages(language).app;
  return (
    <header className="canvas-topbar" aria-label="工作区快捷栏">
      <div className="canvas-topbar__left">
        {!sidebarOpen && onToggleSidebar ? (
          <button
            type="button"
            className="float-icon-pill"
            onClick={onToggleSidebar}
            aria-label={ui.expandSidebar}
            title={ui.expandSidebar}
          >
            <PanelLeftIcon />
          </button>
        ) : null}

        {!sidebarOpen && hasSelectedKb && onNewConversation ? (
          <button
            type="button"
            className="float-icon-pill"
            onClick={onNewConversation}
            aria-label={ui.newChat}
            title={ui.newChat}
          >
            <ComposeIcon />
          </button>
        ) : null}

        {kbName && !sidebarOpen ? (
          <span className="topbar-kb-label">{kbName}</span>
        ) : null}
      </div>

      <div className="canvas-topbar__right">
        {hasSelectedKb && onOpenDocs ? (
          <button
            type="button"
            className="float-pill"
            onClick={onOpenDocs}
            title={ui.openDocsTooltip}
          >
            <FolderIcon />
            <span>{ui.docs}</span>
            <span className="float-pill__badge">
              {docsProcessing > 0 ? <span className="mini-pulse" aria-hidden="true" /> : null}
              {docsCount}
            </span>
          </button>
        ) : null}
      </div>
    </header>
  );
}

/**
 * 极简悬浮状态胶囊（替代厚重横幅）：
 * - mock 演示模式 / 未配置模型时以单行胶囊柔和提示，点击即可配置，支持关闭收起。
 */
export function ModelBanners({
  modelStatus,
  onOpenSettings,
}: {
  modelStatus: ModelStatus;
  onOpenSettings?: () => void;
}) {
  const [dismissed, setDismissed] = useState(false);

  const llmMissing = !modelStatus.llm.configured;
  const embeddingMissing = !modelStatus.embedding.configured;
  const llmMock = modelStatus.llm.mock;
  const embeddingMock = modelStatus.embedding.mock;

  if (dismissed) return null;
  if (!modelStatus.mockMode && !llmMissing && !embeddingMissing) return null;

  const isMissing = llmMissing || embeddingMissing;
  const label = isMissing
    ? llmMissing && embeddingMock
      ? "LLM 未配置，点击填写 API"
      : llmMissing && embeddingMissing
        ? "LLM 与 Embedding 尚未配置"
        : llmMissing
          ? "LLM 尚未配置"
          : "Embedding 尚未配置"
    : llmMock && embeddingMock
      ? "当前为 Mock 演示模式"
      : llmMock
        ? "LLM 当前使用 Mock 演示占位"
        : "Embedding 当前使用 Mock 占位";

  const detailTitle = isMissing
    ? "未配置完整时部分问答或语义检索不可用，点击打开 API 设置。"
    : "Mock 模式仅用于离线流程演示，不代表真实模型能力；点击可切换为真实 OpenAI 兼容 API。";

  return (
    <div className="status-pill-bar" role="status">
      <div
        className={`status-capsule ${isMissing ? "status-capsule--missing" : "status-capsule--mock"}`}
        title={detailTitle}
      >
        <button
          type="button"
          className="status-capsule__main"
          onClick={onOpenSettings}
        >
          {isMissing ? <AlertTriangleIcon /> : <SparklesIcon />}
          <span>{label}</span>
        </button>
        <button
          type="button"
          className="status-capsule__close"
          onClick={() => setDismissed(true)}
          aria-label="隐藏此提示"
          title="隐藏提示"
        >
          <XIcon />
        </button>
      </div>
    </div>
  );
}
