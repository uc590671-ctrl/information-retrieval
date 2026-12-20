/** 抽屉式文档管理面板：拖拽/多选上传、状态轮询、重试/重建索引/删除。 */

"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import type {
  DeleteDocumentResponse,
  DocumentSummary,
  ListDocumentsResponse,
  ReindexDocumentResponse,
  RetryDocumentResponse,
  UploadDocumentResponse,
} from "@/lib/api/contracts";
import {
  apiFetch,
  clientErrorInfo,
  createLocalId,
  createUuid,
  errorHintForCode,
  toApiErrorInfo,
  type ApiErrorInfo,
} from "./api";
import {
  computeDocMeta,
  documentFileKind,
  documentFileLabel,
  documentStatusMeta,
  extensionOf,
  fileSignature,
  formatAllowedExtensions,
  formatBytes,
  formatDateTime,
  formatFullDateTime,
  isReindexFailed,
  isReindexInProgress,
  needsDocumentPolling,
  progressStageLabel,
  progressStagePercent,
  sortDocsNewestFirst,
  type DocMeta,
  type DocumentFileKind,
  type LoadState,
  type UploadLimits,
} from "./format";
import {
  AlertTriangleIcon,
  CheckIcon,
  FileTextIcon,
  RefreshIcon,
  RetryIcon,
  TrashIcon,
  UploadIcon,
  XIcon,
} from "./icons";
import {
  ErrorNotice,
  InlineConfirm,
  SkeletonBlock,
  Spinner,
} from "./ui";

type UploadStatus = "queued" | "uploading" | "success" | "error";
type DocAction = "retry" | "reindex" | "delete";

interface UploadItem {
  id: string;
  file: File;
  filename: string;
  sizeBytes: number;
  idempotencyKey: string;
  state: UploadStatus;
  error?: ApiErrorInfo;
  deduplicated?: boolean;
  documentId?: string;
}

const DOC_ACTION_LABEL: Record<DocAction, string> = {
  retry: "重试",
  reindex: "重建索引",
  delete: "删除",
};

const UPLOAD_STATE_TEXT: Record<UploadStatus, string> = {
  queued: "等待中",
  uploading: "上传中…",
  success: "已上传",
  error: "失败",
};

const DOC_TYPES_TEXT: Record<DocumentFileKind, string> = {
  pdf: "PDF",
  docx: "DOCX",
  md: "Markdown",
  txt: "TXT",
  other: "文档",
};

export interface DocumentsPanelProps {
  kbId: string;
  kbName: string;
  uploadLimits: UploadLimits;
  onDocumentDeleted: (doc: DocumentSummary) => void;
  onDocumentsMetaChange: (kbId: string, meta: DocMeta) => void;
  onClose?: () => void;
}

export default function DocumentsPanel({
  kbId,
  kbName,
  uploadLimits,
  onDocumentDeleted,
  onDocumentsMetaChange,
  onClose,
}: DocumentsPanelProps) {
  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [loadError, setLoadError] = useState<ApiErrorInfo | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ docId: string; action: DocAction } | null>(null);
  const [actionError, setActionError] = useState<{
    docId: string;
    action: DocAction;
    error: ApiErrorInfo;
  } | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadedOnceRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  const uploadQueueRef = useRef<UploadItem[]>([]);
  const uploadBusyRef = useRef(false);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const activeUploadSigsRef = useRef<Set<string>>(new Set());
  const busyRef = useRef(false);

  const allowedSet = useMemo(
    () => new Set(uploadLimits.allowedExtensions.map((ext) => ext.toLowerCase())),
    [uploadLimits.allowedExtensions],
  );
  const allowedText = useMemo(
    () => formatAllowedExtensions(uploadLimits.allowedExtensions),
    [uploadLimits.allowedExtensions],
  );

  async function loadDocs(
    mode: "initial" | "quiet" | "poll",
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (mode === "initial") {
      setLoadState("loading");
      setLoadError(null);
    }
    try {
      const res = await apiFetch<ListDocumentsResponse>(
        `/api/knowledge-bases/${encodeURIComponent(kbId)}/documents`,
        { signal, timeoutMs: mode === "poll" ? 15_000 : 25_000 },
      );
      if (!mountedRef.current || signal?.aborted) return false;
      loadedOnceRef.current = true;
      setDocs(sortDocsNewestFirst(res.documents));
      setLoadState("ready");
      setLoadError(null);
      return true;
    } catch (error) {
      if (!mountedRef.current || signal?.aborted) return false;
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return false;
      setLoadError(info);
      if (mode === "initial" && !loadedOnceRef.current) setLoadState("error");
      return false;
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    void loadDocs("initial", controller.signal);
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kbId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dragDepthRef.current = 0;
      uploadQueueRef.current = [];
      activeUploadSigsRef.current.clear();
      uploadAbortRef.current?.abort();
    };
  }, []);

  const shouldPoll = docs.some(needsDocumentPolling);

  useEffect(() => {
    if (!shouldPoll) return;
    let cancelled = false;
    let timer: number | undefined;
    const controller = new AbortController();

    const tick = async () => {
      if (cancelled) return;
      try {
        const res = await apiFetch<ListDocumentsResponse>(
          `/api/knowledge-bases/${encodeURIComponent(kbId)}/documents`,
          { signal: controller.signal, timeoutMs: 15_000 },
        );
        if (cancelled || !mountedRef.current) return;
        loadedOnceRef.current = true;
        setDocs(sortDocsNewestFirst(res.documents));
        setLoadState("ready");
        setLoadError(null);
        if (!cancelled) {
          timer = window.setTimeout(() => {
            void tick();
          }, 1200);
        }
      } catch (error) {
        if (cancelled || !mountedRef.current) return;
        const info = toApiErrorInfo(error);
        if (info.kind === "aborted") return;
        setLoadError(info);
        if (!cancelled) {
          timer = window.setTimeout(() => {
            void tick();
          }, 2400);
        }
      }
    };

    timer = window.setTimeout(() => {
      void tick();
    }, 1200);

    return () => {
      cancelled = true;
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [kbId, docs, shouldPoll]);

  useEffect(() => {
    if (!loadedOnceRef.current) return;
    onDocumentsMetaChange(kbId, computeDocMeta(docs));
  }, [docs, kbId, onDocumentsMetaChange]);

  useEffect(() => {
    if (confirmDeleteId && !docs.some((doc) => doc.id === confirmDeleteId)) {
      setConfirmDeleteId(null);
    }
  }, [docs, confirmDeleteId]);

  useEffect(() => {
    if (!uploadNotice) return;
    const timer = window.setTimeout(() => setUploadNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [uploadNotice]);

  useEffect(() => {
    if (!actionNotice) return;
    const timer = window.setTimeout(() => setActionNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [actionNotice]);

  async function handleRefresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await loadDocs("quiet");
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }

  function updateUpload(id: string, patch: Partial<UploadItem>) {
    setUploads((prev) =>
      prev.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
  }

  function handleFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const active = activeUploadSigsRef.current;
    const newItems: UploadItem[] = [];
    const newTasks: UploadItem[] = [];
    let skipped = 0;

    for (const file of files) {
      const filename = file.name || "未命名文件";
      const signature = fileSignature(file);
      if (active.has(signature)) {
        skipped += 1;
        continue;
      }

      const item: UploadItem = {
        id: createLocalId("upload"),
        file,
        filename,
        sizeBytes: file.size,
        idempotencyKey: createUuid(),
        state: "queued",
      };

      const ext = extensionOf(filename).toLowerCase();
      if (!ext || !allowedSet.has(ext)) {
        item.state = "error";
        item.error = clientErrorInfo(
          "UNSUPPORTED_FILE_TYPE",
          `不支持的文件类型${ext ? `（${ext}）` : ""}：${filename}。仅支持 ${allowedText}。`,
          { retryable: false },
        );
        newItems.push(item);
        continue;
      }
      if (file.size === 0) {
        item.state = "error";
        item.error = clientErrorInfo(
          "INVALID_REQUEST",
          `「${filename}」是空文件（0 字节）。`,
          { retryable: false },
        );
        newItems.push(item);
        continue;
      }
      if (file.size > uploadLimits.maxBytes) {
        item.state = "error";
        item.error = clientErrorInfo(
          "FILE_TOO_LARGE",
          `「${filename}」超过上限 ${formatBytes(uploadLimits.maxBytes)}。`,
          { retryable: false },
        );
        newItems.push(item);
        continue;
      }

      active.add(signature);
      newItems.push(item);
      newTasks.push(item);
    }

    if (newItems.length > 0) setUploads((prev) => [...prev, ...newItems]);
    if (newTasks.length > 0) {
      uploadQueueRef.current.push(...newTasks);
      setUploadNotice(null);
      void drainUploadQueue();
    }
    if (skipped > 0) {
      setUploadNotice(`已忽略 ${skipped} 个重复上传中的文件。`);
    }
  }

  async function runUploadTask(task: UploadItem) {
    updateUpload(task.id, { state: "uploading", error: undefined });
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    const signature = fileSignature(task.file);

    try {
      const form = new FormData();
      form.append("file", task.file, task.filename);
      const res = await apiFetch<UploadDocumentResponse>(
        `/api/knowledge-bases/${encodeURIComponent(kbId)}/documents`,
        {
          method: "POST",
          body: form,
          headers: { "Idempotency-Key": task.idempotencyKey },
          signal: controller.signal,
          timeoutMs: 180_000,
        },
      );
      if (!mountedRef.current) return;
      activeUploadSigsRef.current.delete(signature);
      updateUpload(task.id, {
        state: "success",
        error: undefined,
        deduplicated: res.deduplicated,
        documentId: res.documentId,
      });
      void loadDocs("quiet");
    } catch (error) {
      if (!mountedRef.current) return;
      activeUploadSigsRef.current.delete(signature);
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return;
      updateUpload(task.id, { state: "error", error: info });
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
    }
  }

  async function drainUploadQueue() {
    if (uploadBusyRef.current) return;
    uploadBusyRef.current = true;
    try {
      while (uploadQueueRef.current.length > 0) {
        if (!mountedRef.current) break;
        const task = uploadQueueRef.current.shift();
        if (!task) break;
        await runUploadTask(task);
      }
    } finally {
      uploadBusyRef.current = false;
    }
  }

  function retryUpload(id: string) {
    const item = uploads.find((entry) => entry.id === id);
    if (!item || item.state !== "error" || !item.error?.retryable) return;
    const signature = fileSignature(item.file);
    if (activeUploadSigsRef.current.has(signature)) return;
    activeUploadSigsRef.current.add(signature);
    const next: UploadItem = {
      ...item,
      state: "queued",
      error: undefined,
    };
    updateUpload(id, { state: "queued", error: undefined });
    uploadQueueRef.current.push(next);
    setUploadNotice(null);
    void drainUploadQueue();
  }

  function removeUpload(id: string) {
    setUploads((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target && (target.state === "queued" || target.state === "uploading")) {
        return prev;
      }
      return prev.filter((item) => item.id !== id);
    });
  }

  function clearFinishedUploads() {
    setUploads((prev) => prev.filter((item) => item.state !== "success"));
  }

  function openFilePicker() {
    inputRef.current?.click();
  }

  function handleInputChange(event: ChangeEvent<HTMLInputElement>) {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    if (files.length > 0) handleFiles(files);
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragging(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) {
      handleFiles(files);
    } else {
      setUploadNotice("请拖入文件，或点击选择文件。");
    }
  }

  async function handleRetryDoc(doc: DocumentSummary) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy({ docId: doc.id, action: "retry" });
    setActionError(null);
    setActionNotice(null);
    setConfirmDeleteId(null);
    try {
      await apiFetch<RetryDocumentResponse>(
        `/api/documents/${encodeURIComponent(doc.id)}/retry`,
        { method: "POST", timeoutMs: 20_000 },
      );
      if (!mountedRef.current) return;
      setActionNotice(`已将「${doc.filename}」重新加入队列。`);
      await loadDocs("quiet");
    } catch (error) {
      if (!mountedRef.current) return;
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return;
      setActionError({ docId: doc.id, action: "retry", error: info });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleReindexDoc(doc: DocumentSummary) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy({ docId: doc.id, action: "reindex" });
    setActionError(null);
    setActionNotice(null);
    setConfirmDeleteId(null);
    try {
      const res = await apiFetch<ReindexDocumentResponse>(
        `/api/documents/${encodeURIComponent(doc.id)}/reindex`,
        { method: "POST", timeoutMs: 20_000 },
      );
      if (!mountedRef.current) return;
      if (res.alreadyUpToDate) {
        setActionNotice(`「${doc.filename}」索引已是最新。`);
      } else {
        setActionNotice(`已开始重建「${doc.filename}」的索引。`);
      }
      await loadDocs("quiet");
    } catch (error) {
      if (!mountedRef.current) return;
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return;
      setActionError({ docId: doc.id, action: "reindex", error: info });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  async function handleDeleteDoc(doc: DocumentSummary) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy({ docId: doc.id, action: "delete" });
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await apiFetch<DeleteDocumentResponse>(
        `/api/documents/${encodeURIComponent(doc.id)}`,
        { method: "DELETE", timeoutMs: 30_000 },
      );
      if (!mountedRef.current) return;
      setConfirmDeleteId(null);
      if (res.deleted) {
        loadedOnceRef.current = true;
        setDocs((prev) => prev.filter((item) => item.id !== doc.id));
        setLoadState("ready");
        onDocumentDeleted(doc);
        setActionNotice(`已删除「${doc.filename}」。`);
      }
      await loadDocs("quiet");
    } catch (error) {
      if (!mountedRef.current) return;
      const info = toApiErrorInfo(error);
      if (info.kind === "aborted") return;
      setConfirmDeleteId(null);
      setActionError({ docId: doc.id, action: "delete", error: info });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  const meta = computeDocMeta(docs);
  const hasSuccessUploads = uploads.some((item) => item.state === "success");

  return (
    <section className="drawer-panel" aria-labelledby="docs-heading">
      <header className="drawer-panel__head">
        <div>
          <h2 id="docs-heading" className="drawer-panel__title">
            文档 · {kbName}
          </h2>
          <p className="drawer-panel__sub">
            {meta.total} 篇文档 · {meta.completed} 已就绪
            {meta.processing > 0 ? ` · ${meta.processing} 处理中` : ""}
            {meta.failed > 0 ? ` · ${meta.failed} 失败` : ""}
          </p>
        </div>
        <div className="drawer-panel__actions">
          <button
            type="button"
            className="icon-btn"
            onClick={() => {
              void handleRefresh();
            }}
            disabled={refreshing || loadState === "loading"}
            aria-label="刷新文档列表"
            title="刷新"
          >
            <RefreshIcon className={refreshing ? "spin" : undefined} />
          </button>
          {onClose ? (
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label="关闭文档面板"
              title="关闭"
            >
              <XIcon />
            </button>
          ) : null}
        </div>
      </header>

      <div className="drawer-panel__body">
        <div
          className={`dropzone ${isDragging ? "is-dragging" : ""}`}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          onClick={openFilePicker}
          role="button"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              openFilePicker();
            }
          }}
          aria-label="点击或拖拽上传文档"
        >
          <span className="dropzone__icon" aria-hidden="true">
            <UploadIcon />
          </span>
          <div className="dropzone__body">
            <p className="dropzone__title">
              {isDragging ? "松开以开始上传" : "点击选择或拖拽文件上传"}
            </p>
            <p className="dropzone__hint">
              支持 {allowedText} · 单文件 ≤ {formatBytes(uploadLimits.maxBytes)}
            </p>
          </div>
          <input
            ref={inputRef}
            className="sr-only"
            type="file"
            multiple
            accept={uploadLimits.allowedExtensions.join(",")}
            tabIndex={-1}
            aria-hidden="true"
            onChange={handleInputChange}
          />
        </div>

        {uploadNotice ? (
          <p className="notice notice--info" role="status">
            {uploadNotice}
          </p>
        ) : null}

        {uploads.length > 0 ? (
          <section className="upload-queue" aria-label="上传记录">
            <div className="upload-queue__head">
              <span className="upload-queue__title">上传队列 ({uploads.length})</span>
              {hasSuccessUploads ? (
                <button
                  type="button"
                  className="link-btn"
                  onClick={clearFinishedUploads}
                >
                  清除已完成
                </button>
              ) : null}
            </div>
            <ul className="upload-list">
              {uploads.map((item) => (
                <li key={item.id} className={`upload-item upload-item--${item.state}`}>
                  <span className="upload-item__icon" aria-hidden="true">
                    {item.state === "success" ? (
                      <CheckIcon />
                    ) : item.state === "error" ? (
                      <AlertTriangleIcon />
                    ) : (
                      <Spinner size="sm" />
                    )}
                  </span>
                  <div className="upload-item__body">
                    <div className="upload-item__row">
                      <span className="upload-item__name" title={item.filename}>
                        {item.filename}
                      </span>
                      <span className="upload-item__state">
                        {UPLOAD_STATE_TEXT[item.state]}
                      </span>
                    </div>
                    {item.state === "success" && item.deduplicated ? (
                      <p className="upload-item__msg">已复用相同内容文档</p>
                    ) : null}
                    {item.state === "error" && item.error ? (
                      <ErrorNotice
                        error={item.error}
                        compact
                        className="upload-item__error"
                        onRetry={
                          item.error.retryable ? () => retryUpload(item.id) : undefined
                        }
                        retryLabel="重试"
                      />
                    ) : null}
                  </div>
                  {item.state === "success" || item.state === "error" ? (
                    <button
                      type="button"
                      className="icon-btn icon-btn--xs"
                      aria-label={`移除记录：${item.filename}`}
                      onClick={() => removeUpload(item.id)}
                    >
                      <XIcon />
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {actionNotice ? (
          <p className="notice notice--success" role="status">
            {actionNotice}
          </p>
        ) : null}

        {docs.length > 0 && loadError ? (
          <ErrorNotice
            error={loadError}
            title="刷新失败"
            compact
            onRetry={() => {
              void handleRefresh();
            }}
          />
        ) : null}

        {loadState === "loading" && docs.length === 0 ? (
          <div className="doc-skeletons" role="status" aria-live="polite">
            <span className="sr-only">正在加载文档…</span>
            {[0, 1].map((index) => (
              <div className="doc-skeleton" key={index} aria-hidden="true">
                <SkeletonBlock width={34} height={38} />
                <div className="doc-skeleton__lines">
                  <SkeletonBlock width="56%" height={13} />
                  <SkeletonBlock width="40%" height={11} />
                </div>
              </div>
            ))}
          </div>
        ) : loadState === "error" && docs.length === 0 ? (
          <ErrorNotice
            error={
              loadError ?? {
                code: "UNKNOWN_ERROR",
                message: "加载文档列表失败。",
                retryable: true,
                requestId: null,
                status: null,
                kind: "client",
                hint: "请重试。",
              }
            }
            title="加载失败"
            onRetry={() => {
              void loadDocs("initial");
            }}
          />
        ) : docs.length === 0 ? (
          <div className="empty-state">
            <FileTextIcon className="empty-state__icon" />
            <p className="empty-state__title">暂无文档</p>
            <p className="empty-state__text">
              上传 PDF、DOCX、TXT 或 Markdown 文件后自动解析并建立索引。
            </p>
          </div>
        ) : (
          <ul className="doc-list">
            {docs.map((doc) => (
              <DocumentRow
                key={doc.id}
                doc={doc}
                confirmingDelete={confirmDeleteId === doc.id}
                busyAction={busy && busy.docId === doc.id ? busy.action : null}
                anyBusy={busy !== null}
                actionError={actionError && actionError.docId === doc.id ? actionError : null}
                onAskDelete={(target) => {
                  setActionError(null);
                  setConfirmDeleteId(target.id);
                }}
                onCancelDelete={() => setConfirmDeleteId(null)}
                onConfirmDelete={(target) => {
                  void handleDeleteDoc(target);
                }}
                onRetry={(target) => {
                  void handleRetryDoc(target);
                }}
                onReindex={(target) => {
                  void handleReindexDoc(target);
                }}
                onDismissError={() => setActionError(null)}
              />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

interface DocumentRowProps {
  doc: DocumentSummary;
  confirmingDelete: boolean;
  busyAction: DocAction | null;
  anyBusy: boolean;
  actionError: { docId: string; action: DocAction; error: ApiErrorInfo } | null;
  onAskDelete: (doc: DocumentSummary) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (doc: DocumentSummary) => void;
  onRetry: (doc: DocumentSummary) => void;
  onReindex: (doc: DocumentSummary) => void;
  onDismissError: () => void;
}

function DocumentRow({
  doc,
  confirmingDelete,
  busyAction,
  anyBusy,
  actionError,
  onAskDelete,
  onCancelDelete,
  onConfirmDelete,
  onRetry,
  onReindex,
  onDismissError,
}: DocumentRowProps) {
  const kind = documentFileKind(doc);
  const kindLabel = documentFileLabel(kind);
  const typeText = DOC_TYPES_TEXT[kind];
  const status = documentStatusMeta(doc.status);
  const stageLabel = progressStageLabel(doc.progressStage);
  const stagePercent = progressStagePercent(doc.progressStage);
  const reindexing = isReindexInProgress(doc);
  const reindexFailed = isReindexFailed(doc);
  const docErrorHint = doc.error ? errorHintForCode(doc.error.code) : null;
  const jobErrorHint = doc.latestJob ? errorHintForCode(doc.latestJob.errorCode) : null;
  const isDeleting = doc.status === "deleting";
  const canRetry = doc.status === "failed";
  const canReindex = doc.status === "completed";

  const percentForBar =
    stagePercent !== null ? Math.max(6, Math.min(96, stagePercent)) : 14;
  const progressLabel = `${stageLabel ?? "处理中"}${stagePercent !== null ? ` ${stagePercent}%` : ""}`;

  return (
    <li className={`doc-item doc-item--${doc.status}`}>
      <div className="doc-item__top">
        <span className={`file-tile file-tile--${kind}`} title={typeText}>
          {kindLabel}
        </span>

        <div className="doc-item__main">
          <div className="doc-item__head">
            <span className="doc-item__name" title={doc.filename}>
              {doc.filename}
            </span>
            <span className={`status-badge status-badge--${status.tone}`}>
              {doc.status === "processing" || doc.status === "deleting" ? (
                <Spinner size="sm" />
              ) : (
                <span className="status-badge__dot" aria-hidden="true" />
              )}
              {status.label}
            </span>
          </div>

          <div className="doc-item__meta">
            <span>{formatBytes(doc.sizeBytes)}</span>
            {doc.chunkCount > 0 ? (
              <>
                <span aria-hidden="true">·</span>
                <span>{doc.chunkCount} 片段</span>
              </>
            ) : null}
            <span aria-hidden="true">·</span>
            <time dateTime={doc.updatedAt} title={formatFullDateTime(doc.updatedAt)}>
              {formatDateTime(doc.updatedAt)}
            </time>
            {reindexing ? <span className="job-flag">重建中…</span> : null}
          </div>
        </div>

        {!confirmingDelete ? (
          <div className="doc-item__actions">
            {canRetry ? (
              <button
                type="button"
                className="icon-btn icon-btn--xs"
                onClick={() => onRetry(doc)}
                disabled={anyBusy || isDeleting}
                aria-label="重试索引"
                title="重试"
              >
                {busyAction === "retry" ? <Spinner size="sm" /> : <RetryIcon />}
              </button>
            ) : null}
            {canReindex ? (
              <button
                type="button"
                className="icon-btn icon-btn--xs"
                onClick={() => onReindex(doc)}
                disabled={anyBusy || isDeleting || reindexing}
                aria-label="重建索引"
                title="重建索引"
              >
                {busyAction === "reindex" ? <Spinner size="sm" /> : <RefreshIcon />}
              </button>
            ) : null}
            <button
              type="button"
              className="icon-btn icon-btn--xs icon-btn--danger"
              onClick={() => onAskDelete(doc)}
              disabled={anyBusy}
              aria-label={isDeleting ? "重试删除" : "删除文档"}
              title={isDeleting ? "重试删除" : "删除"}
            >
              {isDeleting ? <RetryIcon /> : <TrashIcon />}
            </button>
          </div>
        ) : null}
      </div>

      {doc.status === "processing" ? (
        <div className="doc-progress">
          <div
            className="progress-track"
            role="progressbar"
            aria-label="文档处理进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={stagePercent ?? undefined}
            aria-valuetext={progressLabel}
          >
            <span style={{ width: `${percentForBar}%` }} />
          </div>
          <span className="doc-progress__label">{progressLabel}</span>
        </div>
      ) : null}

      {canRetry && doc.error ? (
        <div className="doc-error" role="alert">
          <p className="doc-error__message">{doc.error.message}</p>
          {docErrorHint ? <p className="doc-error__hint">{docErrorHint}</p> : null}
        </div>
      ) : null}

      {reindexFailed && doc.latestJob ? (
        <div className="doc-warning" role="alert">
          <p className="doc-warning__message">
            重建失败：{doc.latestJob.errorMessage ?? doc.latestJob.errorCode ?? "未知错误"}
          </p>
          {jobErrorHint ? <p className="doc-error__hint">{jobErrorHint}</p> : null}
        </div>
      ) : null}

      {actionError ? (
        <ErrorNotice
          error={actionError.error}
          title={`${DOC_ACTION_LABEL[actionError.action]}失败`}
          compact
          onDismiss={onDismissError}
          onRetry={
            actionError.action === "delete" && !anyBusy
              ? () => onConfirmDelete(doc)
              : undefined
          }
        />
      ) : null}

      {confirmingDelete ? (
        <InlineConfirm
          message={`删除「${doc.filename}」及其全部索引？`}
          confirmLabel="删除"
          busyLabel="删除中…"
          busy={busyAction === "delete"}
          onConfirm={() => onConfirmDelete(doc)}
          onCancel={onCancelDelete}
        />
      ) : null}
    </li>
  );
}
