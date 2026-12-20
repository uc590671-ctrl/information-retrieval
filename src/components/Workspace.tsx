/** 单页极简 RAG 工作台（client）：知识库 / 会话 / 聊天编排、抽屉式文档与检索调试。 */

"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from "react";
import type {
  ChatRequest,
  ChatResponse,
  ConversationMessageDTO,
  ConversationSummaryDTO,
  DeleteConversationResponse,
  DocumentSummary,
  GetConversationResponse,
  KnowledgeBaseDTO,
  ListConversationsResponse,
  ListKnowledgeBasesResponse,
  ModelStatus,
} from "@/lib/api/contracts";
import { SEARCH_LIMITS } from "@/lib/config/limits";
import { apiFetch, toApiErrorInfo, type ApiErrorInfo } from "./api";
import AppHeader, { ModelBanners } from "./AppHeader";
import {
  applyAppearanceToDocument,
  DEFAULT_APPEARANCE,
  getActiveBackdropVariant,
  loadAppearance,
  saveAppearance,
  type AppearanceSettings,
} from "./appearance";
import { getMessages } from "./i18n";
import ModelSettingsDialog, { type SettingsTab } from "./ModelSettingsDialog";
import OceanBackdrop from "./OceanBackdrop";
import { trackGlassGlint } from "./LiquidControls";
import ChatPanel, { type ChatPendingTurn, type ChatSendError } from "./ChatPanel";
import DocumentsPanel from "./DocumentsPanel";
import SearchDebugPanel from "./SearchDebugPanel";
import Sidebar from "./Sidebar";
import {
  clampTopK,
  KB_NAME_MAX_CHARS,
  sortConversations,
  type ChatSettings,
  type DocMeta,
  type LoadState,
  type MessagesState,
  type UploadLimits,
} from "./format";
import { ErrorNotice, SkeletonRows } from "./ui";

const KB_STORAGE_KEY = "doc-rag:selected-kb";

const DEFAULT_UPLOAD_LIMITS: UploadLimits = {
  maxBytes: SEARCH_LIMITS.upload.maxBytesDefault,
  allowedExtensions: SEARCH_LIMITS.upload.allowedExtensions,
};

function readStoredKbId(): string | null {
  try {
    return window.localStorage.getItem(KB_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storeKbId(kbId: string): void {
  try {
    window.localStorage.setItem(KB_STORAGE_KEY, kbId);
  } catch {
    // 禁用 localStorage 时忽略。
  }
}

export interface WorkspaceProps {
  modelStatus: ModelStatus;
  uploadLimits?: UploadLimits;
}

export default function Workspace({ modelStatus, uploadLimits }: WorkspaceProps) {
  const resolvedUploadLimits = uploadLimits ?? DEFAULT_UPLOAD_LIMITS;

  /* ---------------- 界面折叠抽屉状态 ---------------- */
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [docsDrawerOpen, setDocsDrawerOpen] = useState(false);
  const [debugDrawerOpen, setDebugDrawerOpen] = useState(false);
  const [heroKbName, setHeroKbName] = useState("");
  const [heroKbError, setHeroKbError] = useState<string | null>(null);

  /* ---------------- 知识库 ---------------- */
  const [kbs, setKbs] = useState<KnowledgeBaseDTO[]>([]);
  const [kbListState, setKbListState] = useState<LoadState>("loading");
  const [kbListError, setKbListError] = useState<ApiErrorInfo | null>(null);
  const [selectedKbId, setSelectedKbId] = useState<string | null>(null);
  const [creatingKb, setCreatingKb] = useState(false);
  const [createKbError, setCreateKbError] = useState<ApiErrorInfo | null>(null);

  /* ---------------- 会话 ---------------- */
  const [conversations, setConversations] = useState<ConversationSummaryDTO[]>([]);
  const [convsState, setConvsState] = useState<LoadState>("ready");
  const [convsError, setConvsError] = useState<ApiErrorInfo | null>(null);
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null);
  const [clearingConversation, setClearingConversation] = useState(false);
  const [clearConversationError, setClearConversationError] = useState<ApiErrorInfo | null>(null);

  /* ---------------- 消息 ---------------- */
  const [messages, setMessages] = useState<ConversationMessageDTO[]>([]);
  const [messagesState, setMessagesState] = useState<MessagesState>("idle");
  const [messagesError, setMessagesError] = useState<ApiErrorInfo | null>(null);

  /* ---------------- 发送 ---------------- */
  const [sending, setSending] = useState(false);
  const [pending, setPending] = useState<ChatPendingTurn | null>(null);
  const [sendError, setSendError] = useState<ChatSendError | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [staleDocName, setStaleDocName] = useState<string | null>(null);

  /* ---------------- 其他 ---------------- */
  const [docMetaState, setDocMetaState] = useState<{
    kbId: string;
    meta: DocMeta;
  } | null>(null);
  const [settings, setSettings] = useState<ChatSettings>({
    mode: "hybrid",
    topK: SEARCH_LIMITS.topK.default,
    rewriteEnabled: false,
    allowBm25Fallback: false,
  });
  const [draft, setDraft] = useState("");
  const [focusTick, setFocusTick] = useState(0);
  const [liveModelStatus, setLiveModelStatus] = useState<ModelStatus>(modelStatus);
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("general");
  const [appearance, setAppearance] = useState<AppearanceSettings>(DEFAULT_APPEARANCE);

  function openSettingsModal(tab: SettingsTab = "general") {
    setSettingsInitialTab(tab);
    setModelSettingsOpen(true);
  }

  useEffect(() => {
    const loaded = loadAppearance();
    setAppearance(loaded);
    applyAppearanceToDocument(loaded);
    setSettings((prev) => ({ ...prev, mode: loaded.defaultRetrievalMode }));
  }, []);

  function handleAppearanceChange(patch: Partial<AppearanceSettings>) {
    setAppearance((prev) => {
      const next = { ...prev, ...patch };
      applyAppearanceToDocument(next);
      saveAppearance(next);
      return next;
    });
    if (patch.defaultRetrievalMode) {
      setSettings((prev) => ({ ...prev, mode: patch.defaultRetrievalMode! }));
    }
  }

  function handleResetAppearance() {
    setAppearance(DEFAULT_APPEARANCE);
    applyAppearanceToDocument(DEFAULT_APPEARANCE);
    saveAppearance(DEFAULT_APPEARANCE);
    setSettings((prev) => ({ ...prev, mode: DEFAULT_APPEARANCE.defaultRetrievalMode }));
  }

  /* ---------------- refs（竞态防护） ---------------- */
  const mountedRef = useRef(true);
  const kbEpochRef = useRef(0);
  const selectedKbIdRef = useRef<string | null>(null);
  const selectedConvIdRef = useRef<string | null>(null);
  const convEpochRef = useRef(0);
  const convListSeqRef = useRef(0);
  const draftModeRef = useRef(false);
  const sendEpochRef = useRef(0);
  const sendingRef = useRef(false);
  const clearingRef = useRef(false);
  const chatAbortRef = useRef<AbortController | null>(null);

  // 小屏幕初次进入或窗口缩窄至移动断点时自动收起侧边栏，保持主画布极简清爽。
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 859px)");
    if (mq.matches) setSidebarOpen(false);
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setSidebarOpen(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // 按 Esc 关闭已打开的滑出抽屉。
  useEffect(() => {
    if (!docsDrawerOpen && !debugDrawerOpen) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setDocsDrawerOpen(false);
        setDebugDrawerOpen(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [docsDrawerOpen, debugDrawerOpen]);

  function isKbCurrent(kbId: string, epoch: number): boolean {
    return kbEpochRef.current === epoch && selectedKbIdRef.current === kbId;
  }

  function cancelActiveSend() {
    sendEpochRef.current += 1;
    sendingRef.current = false;
    if (chatAbortRef.current) {
      chatAbortRef.current.abort();
      chatAbortRef.current = null;
    }
    setSending(false);
    setPending(null);
    setSendError(null);
    setWarnings([]);
  }

  /* ---------------- 知识库加载 / 选择 ---------------- */

  async function loadKbList(signal?: AbortSignal) {
    setKbListState("loading");
    setKbListError(null);
    try {
      const res = await apiFetch<ListKnowledgeBasesResponse>("/api/knowledge-bases", {
        signal,
        timeoutMs: 20_000,
      });
      if (!mountedRef.current || signal?.aborted) return;
      setKbs(res.knowledgeBases);
      setKbListState("ready");
      if (selectedKbIdRef.current === null && res.knowledgeBases.length > 0) {
        const stored = readStoredKbId();
        const target =
          res.knowledgeBases.find((kb) => kb.id === stored) ?? res.knowledgeBases[0];
        activateKb(target.id);
      }
    } catch (error) {
      if (signal?.aborted || !mountedRef.current) return;
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return;
      setKbListError(info);
      setKbListState("error");
    }
  }

  function loadConversations(
    kbId: string,
    epoch: number,
    options: {
      selectMostRecent?: boolean;
      autoSelectEpoch?: number;
      showLoading?: boolean;
    } = {},
  ): Promise<ConversationSummaryDTO[] | null> {
    const seq = ++convListSeqRef.current;
    if (options.showLoading) {
      setConvsState("loading");
      setConvsError(null);
    }
    return (async () => {
      try {
        const res = await apiFetch<ListConversationsResponse>(
          `/api/knowledge-bases/${encodeURIComponent(kbId)}/conversations`,
          { timeoutMs: 20_000 },
        );
        if (
          !mountedRef.current ||
          !isKbCurrent(kbId, epoch) ||
          seq !== convListSeqRef.current
        ) {
          return null;
        }
        const sorted = sortConversations(res.conversations);
        setConversations(sorted);
        setConvsState("ready");
        setConvsError(null);
        if (
          options.selectMostRecent &&
          !draftModeRef.current &&
          selectedConvIdRef.current === null &&
          (options.autoSelectEpoch === undefined ||
            options.autoSelectEpoch === convEpochRef.current) &&
          sorted.length > 0
        ) {
          openConversation(sorted[0].id);
        }
        return sorted;
      } catch (error) {
        if (
          !mountedRef.current ||
          !isKbCurrent(kbId, epoch) ||
          seq !== convListSeqRef.current
        ) {
          return null;
        }
        const info = toApiErrorInfo(error);
        if (info.kind === "aborted") return null;
        setConvsError(info);
        setConvsState("error");
        return null;
      }
    })();
  }

  function activateKb(kbId: string) {
    kbEpochRef.current += 1;
    const epoch = kbEpochRef.current;
    selectedKbIdRef.current = kbId;
    setSelectedKbId(kbId);
    storeKbId(kbId);
    setCreateKbError(null);

    cancelActiveSend();
    convEpochRef.current += 1;
    const initialConvEpoch = convEpochRef.current;
    draftModeRef.current = false;
    selectedConvIdRef.current = null;
    setSelectedConversationId(null);
    setConversations([]);
    setConvsState("loading");
    setConvsError(null);
    setMessages([]);
    setMessagesState("idle");
    setMessagesError(null);
    setClearConversationError(null);
    setClearingConversation(false);
    setStaleDocName(null);
    setDraft("");
    setFocusTick(0);

    void loadConversations(kbId, epoch, {
      selectMostRecent: true,
      autoSelectEpoch: initialConvEpoch,
    });
  }

  function handleSelectKb(kbId: string) {
    if (window.innerWidth < 860) setSidebarOpen(false);
    if (kbId === selectedKbIdRef.current) return;
    activateKb(kbId);
  }

  function handleReloadKbs() {
    void loadKbList();
  }

  async function handleCreateKb(rawName: string): Promise<boolean> {
    if (creatingKb) return false;
    setCreatingKb(true);
    setCreateKbError(null);
    try {
      const kb = await apiFetch<KnowledgeBaseDTO>("/api/knowledge-bases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: rawName.trim() }),
        timeoutMs: 20_000,
      });
      if (!mountedRef.current) return false;
      setKbs((prev) => [kb, ...prev.filter((item) => item.id !== kb.id)]);
      setKbListState("ready");
      setCreatingKb(false);
      activateKb(kb.id);
      return true;
    } catch (error) {
      if (!mountedRef.current) return false;
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return false;
      setCreateKbError(info);
      setCreatingKb(false);
      return false;
    }
  }

  async function handleHeroCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = heroKbName.trim();
    if (!trimmed) {
      setHeroKbError("请输入知识库名称。");
      return;
    }
    if (trimmed.length > KB_NAME_MAX_CHARS) {
      setHeroKbError(`名称最多 ${KB_NAME_MAX_CHARS} 个字符。`);
      return;
    }
    setHeroKbError(null);
    const ok = await handleCreateKb(trimmed);
    if (ok) setHeroKbName("");
  }

  /* ---------------- 会话加载 / 切换 ---------------- */

  function openConversation(convId: string) {
    const kbId = selectedKbIdRef.current;
    if (!kbId) return;
    const kbEpoch = kbEpochRef.current;
    const cEpoch = ++convEpochRef.current;
    draftModeRef.current = false;
    selectedConvIdRef.current = convId;
    setSelectedConversationId(convId);

    cancelActiveSend();
    setMessages([]);
    setMessagesState("loading");
    setMessagesError(null);
    setClearConversationError(null);
    setClearingConversation(false);
    setStaleDocName(null);

    void (async () => {
      try {
        const data = await apiFetch<GetConversationResponse>(
          `/api/conversations/${encodeURIComponent(convId)}`,
          { timeoutMs: 30_000 },
        );
        if (
          !mountedRef.current ||
          !isKbCurrent(kbId, kbEpoch) ||
          convEpochRef.current !== cEpoch ||
          selectedConvIdRef.current !== convId
        ) {
          return;
        }
        setMessages(data.messages);
        setMessagesState("ready");
        setMessagesError(null);
        setConversations((prev) => {
          const exists = prev.some((item) => item.id === data.conversation.id);
          const next = exists
            ? prev.map((item) =>
                item.id === data.conversation.id ? data.conversation : item,
              )
            : [data.conversation, ...prev];
          return sortConversations(next);
        });
      } catch (error) {
        if (
          !mountedRef.current ||
          !isKbCurrent(kbId, kbEpoch) ||
          convEpochRef.current !== cEpoch
        ) {
          return;
        }
        const info = toApiErrorInfo(error);
        if (info.kind === "aborted") return;
        setMessagesError(info);
        setMessagesState("error");
      }
    })();
  }

  function handleSelectConversation(convId: string) {
    if (!selectedKbIdRef.current) return;
    if (window.innerWidth < 860) setSidebarOpen(false);
    if (
      convId === selectedConvIdRef.current &&
      messagesState === "ready" &&
      !sending
    ) {
      return;
    }
    openConversation(convId);
  }

  function handleNewConversation() {
    if (!selectedKbIdRef.current) return;
    if (window.innerWidth < 860) setSidebarOpen(false);
    cancelActiveSend();
    convEpochRef.current += 1;
    draftModeRef.current = true;
    selectedConvIdRef.current = null;
    setSelectedConversationId(null);
    setMessages([]);
    setMessagesState("idle");
    setMessagesError(null);
    setClearConversationError(null);
    setStaleDocName(null);
    setFocusTick((value) => value + 1);
  }

  async function handleClearConversation() {
    const kbId = selectedKbIdRef.current;
    if (!kbId) return;
    const convId = selectedConvIdRef.current;
    if (!convId) {
      handleNewConversation();
      return;
    }
    if (clearingRef.current) return;
    clearingRef.current = true;
    const kbEpoch = kbEpochRef.current;

    cancelActiveSend();
    const cEpoch = ++convEpochRef.current;
    setClearConversationError(null);
    setClearingConversation(true);

    try {
      await apiFetch<DeleteConversationResponse>(
        `/api/conversations/${encodeURIComponent(convId)}`,
        { method: "DELETE", timeoutMs: 20_000 },
      );
      if (!mountedRef.current || !isKbCurrent(kbId, kbEpoch)) return;
      setConversations((prev) => prev.filter((item) => item.id !== convId));
      if (
        selectedConvIdRef.current === convId &&
        convEpochRef.current === cEpoch
      ) {
        draftModeRef.current = true;
        selectedConvIdRef.current = null;
        setSelectedConversationId(null);
        setMessages([]);
        setMessagesState("idle");
        setMessagesError(null);
        setStaleDocName(null);
        setFocusTick((value) => value + 1);
      }
      void loadConversations(kbId, kbEpoch, {});
    } catch (error) {
      if (!mountedRef.current || !isKbCurrent(kbId, kbEpoch)) return;
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return;
      setClearConversationError(info);
    } finally {
      clearingRef.current = false;
      if (mountedRef.current) setClearingConversation(false);
    }
  }

  function handleReloadConversations() {
    const kbId = selectedKbIdRef.current;
    if (!kbId) return;
    void loadConversations(kbId, kbEpochRef.current, {
      selectMostRecent: selectedConvIdRef.current === null,
      autoSelectEpoch: convEpochRef.current,
      showLoading: true,
    });
  }

  function handleReloadMessages() {
    const convId = selectedConvIdRef.current;
    if (!convId) {
      setMessagesError(null);
      setMessagesState("idle");
      return;
    }
    openConversation(convId);
  }

  /* ---------------- 文档统计回调 ---------------- */

  const handleDocsMetaChange = useCallback((kbId: string, meta: DocMeta) => {
    setDocMetaState((prev) => {
      if (
        prev &&
        prev.kbId === kbId &&
        prev.meta.total === meta.total &&
        prev.meta.completed === meta.completed &&
        prev.meta.processing === meta.processing &&
        prev.meta.failed === meta.failed
      ) {
        return prev;
      }
      return { kbId, meta };
    });
    setKbs((prev) => {
      let changed = false;
      const next = prev.map((kb) => {
        if (kb.id !== kbId) return kb;
        if (
          kb.documentCount === meta.total &&
          kb.completedDocumentCount === meta.completed
        ) {
          return kb;
        }
        changed = true;
        return {
          ...kb,
          documentCount: meta.total,
          completedDocumentCount: meta.completed,
        };
      });
      return changed ? next : prev;
    });
  }, []);

  function handleDocumentDeleted(doc: DocumentSummary) {
    const referenced = messages.some((message) =>
      (message.citations ?? []).some((citation) => citation.documentId === doc.id),
    );
    if (referenced) setStaleDocName(doc.filename);
  }

  /* ---------------- 设置 / 输入 ---------------- */

  function handleSettingsChange(patch: Partial<ChatSettings>) {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      next.topK = clampTopK(next.topK);
      return next;
    });
  }

  function handlePickExample(question: string) {
    setDraft(question);
    setFocusTick((value) => value + 1);
  }

  function handleComposerSubmit(question: string, topKOverride?: number) {
    if (sendingRef.current) return;
    setDraft("");
    void sendQuestion(question, topKOverride);
  }

  function handleRetryQuestion(question: string) {
    if (sendingRef.current) return;
    void sendQuestion(question);
  }

  /* ---------------- 发送与回填 ---------------- */

  async function sendQuestion(rawQuestion: string, topKOverride?: number) {
    const kbId = selectedKbIdRef.current;
    if (!kbId || sendingRef.current) return;
    const question = rawQuestion.trim();
    if (!question || question.length > SEARCH_LIMITS.questionMaxChars) return;

    const kbEpoch = kbEpochRef.current;
    const effectiveTopK = clampTopK(topKOverride ?? settings.topK);
    const requestSettings: ChatSettings = { ...settings, topK: effectiveTopK };
    const convIdAtStart = selectedConvIdRef.current;
    const knownConversationIds = new Set(conversations.map((item) => item.id));

    sendingRef.current = true;
    const mySend = ++sendEpochRef.current;
    if (chatAbortRef.current) chatAbortRef.current.abort();
    const controller = new AbortController();
    chatAbortRef.current = controller;

    setSending(true);
    setPending({ question });
    setSendError(null);
    setWarnings([]);

    const body: ChatRequest = {
      question,
      mode: requestSettings.mode,
      topK: requestSettings.topK,
      rewriteEnabled: requestSettings.rewriteEnabled,
      allowBm25Fallback: requestSettings.allowBm25Fallback,
      ...(convIdAtStart ? { conversationId: convIdAtStart } : {}),
    };

    try {
      const res = await apiFetch<ChatResponse>(
        `/api/knowledge-bases/${encodeURIComponent(kbId)}/chat`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
          timeoutMs: 240_000,
        },
      );

      if (mySend !== sendEpochRef.current || !isKbCurrent(kbId, kbEpoch)) return;
      if (chatAbortRef.current === controller) chatAbortRef.current = null;
      sendingRef.current = false;
      setSending(false);
      setPending(null);
      setWarnings(Array.isArray(res.warnings) ? res.warnings : []);

      const convId = res.conversationId;
      const cEpoch = ++convEpochRef.current;
      draftModeRef.current = false;
      selectedConvIdRef.current = convId;
      setSelectedConversationId(convId);
      setClearConversationError(null);

      const nowIso = new Date().toISOString();
      const localUser: ConversationMessageDTO = {
        id: `local-${mySend}-user`,
        conversationId: convId,
        seq: 0,
        role: "user",
        content: question,
        status: "ok",
        citations: [],
        retrieval: null,
        errorCode: null,
        errorMessage: null,
        createdAt: nowIso,
      };
      const localAssistant: ConversationMessageDTO = {
        id: `local-${mySend}-assistant`,
        conversationId: convId,
        seq: 1,
        role: "assistant",
        content: res.answer,
        status: "ok",
        citations: res.citations ?? [],
        retrieval: {
          ...res.retrieval,
          ...(res.traceId ? { traceId: res.traceId } : {}),
        },
        errorCode: null,
        errorMessage: null,
        createdAt: nowIso,
      };
      setMessages((prev) => [...prev, localUser, localAssistant]);
      setMessagesState("ready");
      setMessagesError(null);

      void reconcileAfterSuccess(kbId, kbEpoch, convId, cEpoch, mySend);
    } catch (error) {
      if (mySend !== sendEpochRef.current || !isKbCurrent(kbId, kbEpoch)) return;
      if (chatAbortRef.current === controller) chatAbortRef.current = null;
      sendingRef.current = false;
      setSending(false);
      setPending(null);
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return;
      setSendError({ question, error: info });
      void reconcileAfterFailure(
        kbId,
        kbEpoch,
        convIdAtStart,
        knownConversationIds,
        mySend,
      );
    }
  }

  async function reconcileAfterSuccess(
    kbId: string,
    kbEpoch: number,
    convId: string,
    cEpoch: number,
    mySend: number,
  ) {
    const stillCurrent = () =>
      mountedRef.current &&
      isKbCurrent(kbId, kbEpoch) &&
      convEpochRef.current === cEpoch &&
      sendEpochRef.current === mySend;

    try {
      const data = await apiFetch<GetConversationResponse>(
        `/api/conversations/${encodeURIComponent(convId)}`,
        { timeoutMs: 30_000 },
      );
      if (!stillCurrent()) return;
      setMessages(data.messages);
      setMessagesState("ready");
      setMessagesError(null);
      setConversations((prev) => {
        const exists = prev.some((item) => item.id === data.conversation.id);
        const next = exists
          ? prev.map((item) =>
              item.id === data.conversation.id ? data.conversation : item,
            )
          : [data.conversation, ...prev];
        return sortConversations(next);
      });
    } catch (error) {
      if (!stillCurrent()) return;
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return;
      setMessagesError(info);
    }

    if (stillCurrent()) {
      void loadConversations(kbId, kbEpoch, {});
    }
  }

  async function reconcileAfterFailure(
    kbId: string,
    kbEpoch: number,
    convIdAtStart: string | null,
    knownConversationIds: Set<string>,
    mySend: number,
  ) {
    const stillCurrent = () =>
      mountedRef.current &&
      isKbCurrent(kbId, kbEpoch) &&
      sendEpochRef.current === mySend;

    if (!stillCurrent()) return;

    let targetConvId: string | null = convIdAtStart;
    let discovered = false;

    if (!targetConvId) {
      const sorted = await loadConversations(kbId, kbEpoch, {});
      if (!stillCurrent() || !sorted) return;
      const created = sorted.find((item) => !knownConversationIds.has(item.id));
      if (created && selectedConvIdRef.current === null) {
        targetConvId = created.id;
        discovered = true;
      }
    }
    if (!stillCurrent()) return;
    if (!targetConvId) return;

    let cEpoch = convEpochRef.current;
    if (discovered || selectedConvIdRef.current !== targetConvId) {
      cEpoch = ++convEpochRef.current;
      draftModeRef.current = false;
      selectedConvIdRef.current = targetConvId;
      setSelectedConversationId(targetConvId);
      setMessages([]);
      setMessagesState("loading");
      setMessagesError(null);
    }

    try {
      const data = await apiFetch<GetConversationResponse>(
        `/api/conversations/${encodeURIComponent(targetConvId)}`,
        { timeoutMs: 30_000 },
      );
      if (
        !stillCurrent() ||
        !isKbCurrent(kbId, kbEpoch) ||
        convEpochRef.current !== cEpoch
      ) {
        return;
      }
      setMessages(data.messages);
      setMessagesState("ready");
      setMessagesError(null);
      setConversations((prev) => {
        const exists = prev.some((item) => item.id === data.conversation.id);
        const next = exists
          ? prev.map((item) =>
              item.id === data.conversation.id ? data.conversation : item,
            )
          : [data.conversation, ...prev];
        return sortConversations(next);
      });
    } catch (error) {
      if (
        !stillCurrent() ||
        !isKbCurrent(kbId, kbEpoch) ||
        convEpochRef.current !== cEpoch
      ) {
        return;
      }
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return;
      setMessagesError(info);
      if (selectedConvIdRef.current === targetConvId) {
        setMessagesState((prev) => (prev === "loading" ? "error" : prev));
      }
    }

    if (stillCurrent() && isKbCurrent(kbId, kbEpoch) && !discovered) {
      void loadConversations(kbId, kbEpoch, {});
    }
  }

  /* ---------------- 生命周期 ---------------- */

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    void loadKbList(controller.signal);
    return () => {
      mountedRef.current = false;
      controller.abort();
      if (chatAbortRef.current) chatAbortRef.current.abort();
      chatAbortRef.current = null;
      sendEpochRef.current += 1;
      convListSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setLiveModelStatus(modelStatus);
  }, [modelStatus]);

  /* ---------------- 派生值 ---------------- */

  const selectedKb = selectedKbId
    ? kbs.find((kb) => kb.id === selectedKbId) ?? null
    : null;

  const effectiveDocMeta: DocMeta | null = selectedKb
    ? docMetaState && docMetaState.kbId === selectedKb.id
      ? docMetaState.meta
      : {
          total: selectedKb.documentCount,
          completed: selectedKb.completedDocumentCount,
          processing: 0,
          failed: 0,
        }
    : null;

  // 拖入文件到主画布时自动滑开文档抽屉以便放置上传。
  function handleCanvasDragEnter(event: DragEvent<HTMLElement>) {
    if (!selectedKb) return;
    if (event.dataTransfer?.types?.includes("Files")) {
      setDebugDrawerOpen(false);
      setDocsDrawerOpen(true);
    }
  }

  const statusCapsule = (
    <ModelBanners
      modelStatus={liveModelStatus}
      onOpenSettings={() => openSettingsModal("api")}
    />
  );

  const ui = getMessages(appearance.language).app;

  /* ---------------- 渲染 ---------------- */

  return (
    <div className={`minimal-shell ${!sidebarOpen ? "is-sidebar-collapsed" : ""}`}>
      <OceanBackdrop
        speed={appearance.oceanSpeed}
        theme={appearance.backdropTheme}
        variant={getActiveBackdropVariant(appearance)}
      />

      {/* 移动端侧栏遮罩 */}
      {sidebarOpen ? (
        <div
          className="mobile-sidebar-scrim"
          aria-hidden="true"
          onClick={() => setSidebarOpen(false)}
        />
      ) : null}

      <div className="sidebar-rail">
        <Sidebar
          kbs={kbs}
          kbState={kbListState}
          kbError={kbListError}
          onReloadKbs={handleReloadKbs}
          selectedKbId={selectedKbId}
          onSelectKb={handleSelectKb}
          creatingKb={creatingKb}
          createKbError={createKbError}
          onCreateKb={handleCreateKb}
          conversations={conversations}
          convsState={convsState}
          convsError={convsError}
          onReloadConversations={handleReloadConversations}
          selectedConversationId={selectedConversationId}
          onSelectConversation={handleSelectConversation}
          onNewConversation={handleNewConversation}
          onClearConversation={() => {
            void handleClearConversation();
          }}
          clearingConversation={clearingConversation}
          clearConversationError={clearConversationError}
          sending={sending}
          onToggleSidebar={() => setSidebarOpen((open) => !open)}
          modelStatus={liveModelStatus}
          onOpenSettings={() => openSettingsModal("general")}
          language={appearance.language}
        />
      </div>

      <main className="canvas-main" onDragEnter={handleCanvasDragEnter}>
        <AppHeader
          modelStatus={liveModelStatus}
          onOpenSettings={() => openSettingsModal("api")}
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => setSidebarOpen((open) => !open)}
          onOpenDocs={() => {
            setDebugDrawerOpen(false);
            setDocsDrawerOpen(true);
          }}
          onNewConversation={handleNewConversation}
          hasSelectedKb={Boolean(selectedKb)}
          kbName={selectedKb?.name}
          docsCount={effectiveDocMeta?.total ?? 0}
          docsProcessing={effectiveDocMeta?.processing ?? 0}
          language={appearance.language}
        />

        {selectedKb ? (
          <ChatPanel
            kb={selectedKb}
            docsMeta={effectiveDocMeta}
            selectedConversationId={selectedConversationId}
            messages={messages}
            messagesState={messagesState}
            messagesError={messagesError}
            sending={sending}
            pending={pending}
            sendError={sendError}
            warnings={warnings}
            staleDocName={staleDocName}
            settings={settings}
            onSettingsChange={handleSettingsChange}
            draft={draft}
            onDraftChange={setDraft}
            focusTick={focusTick}
            onComposerSubmit={handleComposerSubmit}
            onRetryQuestion={handleRetryQuestion}
            onDismissSendError={() => setSendError(null)}
            onReloadMessages={handleReloadMessages}
            onNewConversation={handleNewConversation}
            onClearConversation={() => {
              void handleClearConversation();
            }}
            clearingConversation={clearingConversation}
            onPickExample={handlePickExample}
            onOpenDocs={() => {
              setDebugDrawerOpen(false);
              setDocsDrawerOpen(true);
            }}
            onOpenDebug={() => {
              setDocsDrawerOpen(false);
              setDebugDrawerOpen(true);
            }}
            statusCapsule={statusCapsule}
          />
        ) : (
          <section className="hero-stage" aria-labelledby="start-heading">
            <div className="hero-stage__center">
              <h1 id="start-heading" className="hero-stage__title">
                {kbListState === "loading"
                  ? ui.loadingKbs
                  : kbListState === "error"
                    ? ui.kbConnectError
                    : kbs.length === 0
                      ? ui.createKbPrompt
                      : ui.selectKbPrompt}
              </h1>

              <div className="hero-stage__pills">{statusCapsule}</div>

              {kbListState === "loading" ? (
                <SkeletonRows rows={2} label="正在加载知识库…" className="start-skeleton" />
              ) : null}

              {kbListState === "error" ? (
                <div className="start-error-wrap">
                  <ErrorNotice
                    error={
                      kbListError ?? {
                        code: "UNKNOWN_ERROR",
                        message: "加载知识库列表失败。",
                        retryable: true,
                        requestId: null,
                        status: null,
                        kind: "client",
                        hint: "请检查应用是否正常运行。",
                      }
                    }
                    title="加载失败"
                    onRetry={handleReloadKbs}
                  />
                </div>
              ) : null}

              {kbListState === "ready" && kbs.length === 0 ? (
                <form
                  className="hero-create-capsule glass-glint"
                  onPointerMove={trackGlassGlint}
                  onSubmit={(event) => {
                    void handleHeroCreateSubmit(event);
                  }}
                  noValidate
                >
                  <input
                    type="text"
                    className="hero-create-capsule__input"
                    value={heroKbName}
                    onChange={(event) => {
                      setHeroKbName(event.target.value);
                      if (heroKbError) setHeroKbError(null);
                    }}
                    placeholder={ui.createKbPlaceholder}
                    maxLength={KB_NAME_MAX_CHARS}
                    disabled={creatingKb}
                    aria-label={ui.knowledgeBases}
                  />
                  <button
                    type="submit"
                    className="btn btn--primary"
                    disabled={creatingKb}
                  >
                    {creatingKb ? ui.creating : ui.create}
                  </button>
                  {heroKbError ? (
                    <p className="field-error hero-create-capsule__err" role="alert">
                      {heroKbError}
                    </p>
                  ) : null}
                </form>
              ) : null}
            </div>
          </section>
        )}

        {/* 右侧文档管理滑出抽屉（始终保持挂载以保障后台上传与轮询不中断） */}
        {selectedKb ? (
          <>
            <div
              className={`drawer-scrim ${docsDrawerOpen || debugDrawerOpen ? "is-open" : ""}`}
              aria-hidden="true"
              onClick={() => {
                setDocsDrawerOpen(false);
                setDebugDrawerOpen(false);
              }}
            />

            <aside
              className={`slide-drawer glass-glint ${docsDrawerOpen ? "is-open" : ""}`}
              onPointerMove={trackGlassGlint}
              aria-label="知识库文档管理"
              aria-hidden={!docsDrawerOpen}
            >
              <DocumentsPanel
                key={selectedKb.id}
                kbId={selectedKb.id}
                kbName={selectedKb.name}
                uploadLimits={resolvedUploadLimits}
                onDocumentDeleted={handleDocumentDeleted}
                onDocumentsMetaChange={handleDocsMetaChange}
                onClose={() => setDocsDrawerOpen(false)}
              />
            </aside>

            <aside
              className={`slide-drawer glass-glint ${debugDrawerOpen ? "is-open" : ""}`}
              onPointerMove={trackGlassGlint}
              aria-label="检索调试"
              aria-hidden={!debugDrawerOpen}
            >
              <SearchDebugPanel
                kbId={selectedKb.id}
                settings={settings}
                conversationId={selectedConversationId}
                onClose={() => setDebugDrawerOpen(false)}
              />
            </aside>
          </>
        ) : null}
      </main>

      {modelSettingsOpen ? (
        <ModelSettingsDialog
          onClose={() => setModelSettingsOpen(false)}
          onSaved={(response) => setLiveModelStatus(response.models)}
          appearance={appearance}
          onAppearanceChange={handleAppearanceChange}
          onResetAppearance={handleResetAppearance}
          initialTab={settingsInitialTab}
        />
      ) : null}
    </div>
  );
}
