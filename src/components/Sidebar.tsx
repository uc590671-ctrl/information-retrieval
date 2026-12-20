/** 左侧极简导航栏：发起新对话 / 知识库（折叠新建）/ 会话列表 / 底部模型状态。 */

"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  ConversationSummaryDTO,
  KnowledgeBaseDTO,
  ModelStatus,
} from "@/lib/api/contracts";
import type { ApiErrorInfo } from "./api";
import {
  formatFullDateTime,
  KB_NAME_MAX_CHARS,
  type LoadState,
} from "./format";
import {
  ComposeIcon,
  DatabaseIcon,
  LogoIcon,
  PanelLeftIcon,
  PlusIcon,
  TrashIcon,
  XIcon,
} from "./icons";
import { LiquidGlassOrb, trackGlassGlint } from "./LiquidControls";
import { getMessages, type AppLanguage } from "./i18n";
import { ErrorNotice, InlineConfirm, SkeletonRows } from "./ui";

export interface SidebarProps {
  kbs: KnowledgeBaseDTO[];
  kbState: LoadState;
  kbError: ApiErrorInfo | null;
  onReloadKbs: () => void;
  selectedKbId: string | null;
  onSelectKb: (id: string) => void;

  creatingKb: boolean;
  createKbError: ApiErrorInfo | null;
  /** 成功返回 true（表单据此清空并收起）；失败返回 false。 */
  onCreateKb: (name: string) => Promise<boolean>;

  conversations: ConversationSummaryDTO[];
  convsState: LoadState;
  convsError: ApiErrorInfo | null;
  onReloadConversations: () => void;
  selectedConversationId: string | null;
  onSelectConversation: (id: string) => void;
  onNewConversation: () => void;
  onClearConversation: () => void;
  clearingConversation: boolean;
  clearConversationError: ApiErrorInfo | null;
  sending: boolean;

  onToggleSidebar?: () => void;
  modelStatus?: ModelStatus;
  onOpenSettings?: () => void;
  language?: AppLanguage;
}

export default function Sidebar({
  kbs,
  kbState,
  kbError,
  onReloadKbs,
  selectedKbId,
  onSelectKb,
  creatingKb,
  createKbError,
  onCreateKb,
  conversations,
  convsState,
  convsError,
  onReloadConversations,
  selectedConversationId,
  onSelectConversation,
  onNewConversation,
  onClearConversation,
  clearingConversation,
  clearConversationError,
  sending,
  onToggleSidebar,
  modelStatus,
  onOpenSettings,
  language = "zh-CN",
}: SidebarProps) {
  const ui = getMessages(language).app;
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setConfirmingClear(false);
  }, [selectedConversationId, selectedKbId]);

  // 无知识库时自动展开新建输入框。
  useEffect(() => {
    if (kbState === "ready" && kbs.length === 0) {
      setCreateOpen(true);
    }
  }, [kbState, kbs.length]);

  useEffect(() => {
    if (createOpen) {
      inputRef.current?.focus();
    }
  }, [createOpen]);

  async function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creatingKb) return;
    const trimmed = name.trim();
    if (trimmed.length === 0) {
      setLocalError("请输入知识库名称。");
      return;
    }
    if (trimmed.length > KB_NAME_MAX_CHARS) {
      setLocalError(`最多 ${KB_NAME_MAX_CHARS} 个字符。`);
      return;
    }
    setLocalError(null);
    const ok = await onCreateKb(trimmed);
    if (ok) {
      setName("");
      setCreateOpen(false);
    }
  }

  const clearDisabled =
    !selectedKbId ||
    !selectedConversationId ||
    clearingConversation ||
    sending;

  const llmSummary = !modelStatus
    ? ui.localWorkbench
    : !modelStatus.llm.configured
      ? ui.llmNotConfigured
      : modelStatus.llm.mock
        ? ui.mockMode
        : modelStatus.llm.model || ui.connected;

  return (
    <aside
      className="sidebar glass-glint"
      onPointerMove={trackGlassGlint}
      aria-label="知识库与会话导航"
    >
      <div className="sidebar__top">
        <div className="sidebar__brand">
          <LogoIcon className="sidebar__logo" />
          <span className="sidebar__brand-name">{ui.brandName}</span>
        </div>
        {onToggleSidebar ? (
          <button
            type="button"
            className="sidebar__collapse-btn"
            onClick={onToggleSidebar}
            aria-label={ui.collapseSidebar}
            title={ui.collapseSidebar}
          >
            <PanelLeftIcon />
          </button>
        ) : null}
      </div>

      <div className="sidebar__primary-action">
        <button
          type="button"
          className={`new-chat-pill ${selectedConversationId === null && selectedKbId ? "is-active" : ""}`}
          onClick={onNewConversation}
          disabled={!selectedKbId}
          title={selectedKbId ? ui.newChat : ui.createKbPrompt}
        >
          <ComposeIcon />
          <span>{ui.newChat}</span>
        </button>
      </div>

      <div className="sidebar__scroll">
        <section className="sidebar__group" aria-labelledby="sidebar-kb-heading">
          <div className="sidebar__group-head">
            <h2 id="sidebar-kb-heading" className="sidebar__group-title">
              {ui.knowledgeBases}
            </h2>
          </div>

          {kbState === "loading" ? (
            <SkeletonRows rows={2} label="正在加载知识库…" className="sidebar__skeleton" />
          ) : null}

          {kbState === "error" ? (
            <ErrorNotice
              error={
                kbError ?? {
                  code: "UNKNOWN_ERROR",
                  message: "加载知识库失败。",
                  retryable: true,
                  requestId: null,
                  status: null,
                  kind: "client",
                  hint: "请重试。",
                }
              }
              title="加载失败"
              compact
              onRetry={onReloadKbs}
            />
          ) : null}

          {kbs.length > 0 ? (
            <ul className="nav-list">
              {kbs.map((kb) => {
                const active = kb.id === selectedKbId;
                return (
                  <li key={kb.id}>
                    <button
                      type="button"
                      className={`nav-row ${active ? "is-active" : ""}`}
                      onClick={() => onSelectKb(kb.id)}
                      aria-current={active ? "true" : undefined}
                      title={`${kb.name}（${kb.completedDocumentCount}/${kb.documentCount} 篇已索引）`}
                    >
                      <DatabaseIcon className="nav-row__icon" />
                      <span className="nav-row__label">{kb.name}</span>
                      <span className="nav-row__count">{kb.documentCount}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}

          {!createOpen ? (
            <button
              type="button"
              className="nav-row nav-row--action"
              onClick={() => {
                setLocalError(null);
                setCreateOpen(true);
              }}
            >
              <PlusIcon className="nav-row__icon" />
              <span className="nav-row__label">{ui.newKb}</span>
            </button>
          ) : (
            <form
              className="inline-create-kb"
              onSubmit={(event) => {
                void handleCreateSubmit(event);
              }}
              noValidate
            >
              <div className="inline-create-kb__row">
                <input
                  ref={inputRef}
                  id="new-kb-name"
                  className="inline-create-kb__input"
                  type="text"
                  name="knowledge-base-name"
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                    if (localError) setLocalError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && kbs.length > 0) {
                      setCreateOpen(false);
                      setLocalError(null);
                    }
                  }}
                  placeholder="输入知识库名称…"
                  maxLength={KB_NAME_MAX_CHARS}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={creatingKb}
                  aria-label="新建知识库名称"
                  aria-invalid={localError ? true : undefined}
                />
                <button
                  type="submit"
                  className="btn btn--primary btn--xs"
                  disabled={creatingKb}
                >
                  {creatingKb ? "…" : "创建"}
                </button>
                {kbs.length > 0 ? (
                  <button
                    type="button"
                    className="icon-btn icon-btn--xs"
                    onClick={() => {
                      setCreateOpen(false);
                      setLocalError(null);
                    }}
                    aria-label="取消新建知识库"
                  >
                    <XIcon />
                  </button>
                ) : null}
              </div>
              {localError ? (
                <p className="field-error" role="alert">
                  {localError}
                </p>
              ) : null}
              {createKbError ? (
                <ErrorNotice
                  error={createKbError}
                  title="创建失败"
                  compact
                  className="create-kb__error"
                />
              ) : null}
            </form>
          )}
        </section>

        {selectedKbId ? (
          <section className="sidebar__group sidebar__group--convs" aria-labelledby="sidebar-conv-heading">
            <div className="sidebar__group-head">
              <h2 id="sidebar-conv-heading" className="sidebar__group-title">
                {ui.allConversations}
              </h2>
              {selectedConversationId ? (
                <button
                  type="button"
                  className="sidebar__mini-action"
                  onClick={() => setConfirmingClear((prev) => !prev)}
                  disabled={clearDisabled}
                  title={
                    sending
                      ? "回答生成中，暂不能删除当前对话"
                      : "删除当前选中的对话"
                  }
                  aria-label="删除当前对话"
                >
                  <TrashIcon />
                </button>
              ) : null}
            </div>

            {confirmingClear && selectedConversationId ? (
              <InlineConfirm
                message="删除当前对话及其全部消息？"
                confirmLabel="删除"
                busyLabel="删除中…"
                busy={clearingConversation}
                onConfirm={onClearConversation}
                onCancel={() => setConfirmingClear(false)}
              />
            ) : null}

            {clearConversationError ? (
              <ErrorNotice
                error={clearConversationError}
                title="删除失败"
                compact
                onRetry={clearConversationError.retryable ? onClearConversation : undefined}
                retryLabel="重试"
              />
            ) : null}

            {convsState === "loading" && conversations.length === 0 ? (
              <SkeletonRows rows={3} label="正在加载会话…" />
            ) : null}

            {convsState === "error" ? (
              <ErrorNotice
                error={
                  convsError ?? {
                    code: "UNKNOWN_ERROR",
                    message: "加载对话失败。",
                    retryable: true,
                    requestId: null,
                    status: null,
                    kind: "client",
                    hint: "请稍后重试。",
                  }
                }
                title="加载失败"
                compact
                onRetry={onReloadConversations}
              />
            ) : null}

            {conversations.length > 0 ? (
              <ul className="nav-list nav-list--convs">
                {conversations.map((conversation) => {
                  const active = conversation.id === selectedConversationId;
                  return (
                    <li key={conversation.id}>
                      <button
                        type="button"
                        className={`conv-row ${active ? "is-active" : ""}`}
                        onClick={() => onSelectConversation(conversation.id)}
                        aria-current={active ? "true" : undefined}
                        title={`${conversation.title || "未命名会话"} · ${formatFullDateTime(conversation.updatedAt)} · ${conversation.messageCount} 条消息`}
                      >
                        <span className="conv-row__title">
                          {conversation.title || "未命名会话"}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : convsState === "ready" ? (
              <p className="sidebar__empty">{ui.noConversations}</p>
            ) : null}
          </section>
        ) : null}
      </div>

      {onOpenSettings ? (
        <div className="sidebar__footer">
          <button
            type="button"
            className="sidebar__profile-btn"
            onClick={onOpenSettings}
            aria-haspopup="dialog"
            title="打开设置（API 模型配置、液态玻璃透明度与海洋背景）"
          >
            <LiquidGlassOrb />
            <span className="sidebar__profile-text">
              <span className="sidebar__profile-name">{ui.settings}</span>
              <span className="sidebar__profile-sub">
                {ui.settingsSubPrefix} · {llmSummary}
              </span>
            </span>
          </button>
        </div>
      ) : null}
    </aside>
  );
}
