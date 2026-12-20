/**
 * 产品级侧边栏设置中心弹窗：
 * - 左侧分类导航：通用与语言 / 模型与 API / Token 预算 / 检索调优 / 外观与场景
 * - 右侧独立滚动内容区 + 智能底部操作栏（浏览器偏好实时生效，服务端配置一键写入 .env）
 */

"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type {
  ModelProviderSettingsDTO,
  ModelProviderSettingsInput,
  ModelSettingsResponse,
  RetrievalTuningSettingsDTO,
  TokenBudgetSettingsDTO,
  UpdateModelSettingsRequest,
} from "@/lib/api/contracts";
import { SEARCH_LIMITS } from "@/lib/config/limits";
import type { RetrievalMode } from "@/lib/domain/types";
import { apiFetch, toApiErrorInfo, type ApiErrorInfo } from "./api";
import {
  BACKDROP_THEMES,
  buildSyncedOpacityPatch,
  DEFAULT_APPEARANCE,
  getActiveBackdropVariant,
  getBackdropThemeMeta,
  getBackdropVariantMeta,
  GLASS_PRESETS,
  type AppearanceSettings,
  type BackdropVariant,
  type FontScale,
  type GlassPresetId,
} from "./appearance";
import { getMessages, LANGUAGE_OPTIONS, type UIMessages } from "./i18n";
import {
  CheckIcon,
  CpuIcon,
  GaugeIcon,
  GlobeIcon,
  PaletteIcon,
  SettingsIcon,
  SlidersIcon,
  XIcon,
} from "./icons";
import {
  LiquidDropletNav,
  LiquidTabIndicator,
  LiquidToggle,
  trackGlassGlint,
} from "./LiquidControls";

type ProviderMode = ModelProviderSettingsDTO["provider"];
export type SettingsTab = "general" | "api" | "budgets" | "retrieval" | "appearance";
type SettingsSection = SettingsTab;

const MOCK_DEFAULT_MODELS: Record<"llm" | "embedding", string> = {
  llm: "mock-demo-llm-v1",
  embedding: "mock-hash-embedding-v1",
};

interface ProviderDraft {
  provider: ProviderMode;
  baseUrl: string;
  model: string;
  apiKey: string;
  hasApiKey: boolean;
  apiKeySource: ModelProviderSettingsDTO["apiKeySource"];
}

export interface ModelSettingsDialogProps {
  onClose: () => void;
  onSaved: (response: ModelSettingsResponse) => void;
  appearance: AppearanceSettings;
  onAppearanceChange: (patch: Partial<AppearanceSettings>) => void;
  onResetAppearance: () => void;
  initialTab?: SettingsTab;
}

function toDraft(settings: ModelProviderSettingsDTO): ProviderDraft {
  return {
    provider: settings.provider,
    baseUrl: settings.baseUrl,
    model: settings.model,
    apiKey: "",
    hasApiKey: settings.hasApiKey,
    apiKeySource: settings.apiKeySource,
  };
}

function isValidBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function validateDraft(label: string, draft: ProviderDraft): string | null {
  if (draft.provider !== "openai-compatible") return null;
  if (!draft.baseUrl.trim() || !isValidBaseUrl(draft.baseUrl.trim())) {
    return `${label}：Base URL 必须是合法的 http:// 或 https:// 地址。`;
  }
  if (!draft.model.trim()) return `${label}：请填写模型名。`;
  if (!draft.apiKey.trim() && !draft.hasApiKey) return `${label}：请填写 API Key。`;
  return null;
}

function toInput(draft: ProviderDraft): ModelProviderSettingsInput {
  const apiKey = draft.apiKey.trim();
  return {
    provider: draft.provider,
    baseUrl: draft.baseUrl.trim(),
    model: draft.model.trim(),
    ...(apiKey ? { apiKey } : {}),
  };
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampFloat(value: number, min: number, max: number, decimals = 2): number {
  if (!Number.isFinite(value)) return min;
  const clamped = Math.min(max, Math.max(min, value));
  return Number(clamped.toFixed(decimals));
}

function statusOf(
  settings: ModelProviderSettingsDTO,
  t: UIMessages["settings"]["api"],
): { label: string; tone: string } {
  if (settings.provider === "mock") return { label: t.statusMock, tone: "mock" };
  if (settings.configured) {
    return {
      label: `${t.statusReadyPrefix}${settings.model || "OK"}`,
      tone: "ready",
    };
  }
  if (settings.provider === "openai-compatible") {
    return { label: t.statusIncomplete, tone: "missing" };
  }
  return { label: t.statusOff, tone: "missing" };
}

function RangeNumberRow({
  id,
  label,
  hint,
  value,
  min,
  max,
  step,
  unit,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  disabled?: boolean;
  onChange: (next: number) => void;
}) {
  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  return (
    <div className="budget-row">
      <div className="budget-row__head">
        <div>
          <label className="field-label budget-row__label" htmlFor={id}>
            {label}
          </label>
          {hint ? <p className="field-hint">{hint}</p> : null}
        </div>
        <div className="budget-row__input-wrap">
          <input
            id={id}
            type="number"
            className="budget-number-input"
            min={min}
            max={max}
            step={step}
            value={value}
            disabled={disabled}
            onChange={(event) => {
              const parsed = Number(event.target.value);
              if (Number.isFinite(parsed)) onChange(parsed);
            }}
          />
          {unit ? <span className="budget-row__unit">{unit}</span> : null}
        </div>
      </div>
      <input
        type="range"
        className="range"
        min={min}
        max={max}
        step={step}
        value={Math.min(max, Math.max(min, value))}
        disabled={disabled}
        aria-label={label}
        style={{ "--pct": `${Math.min(100, Math.max(0, pct))}%` } as CSSProperties}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </div>
  );
}

function ProviderFields({
  prefix,
  title,
  description,
  draft,
  saved,
  disabled,
  t,
  onPatch,
}: {
  prefix: "llm" | "embedding";
  title: string;
  description: string;
  draft: ProviderDraft;
  saved: ModelProviderSettingsDTO;
  disabled: boolean;
  t: UIMessages["settings"]["api"];
  onPatch: (patch: Partial<ProviderDraft>) => void;
}) {
  const id = useId();
  const isReal = draft.provider === "openai-compatible";
  const fieldsDisabled = disabled || !isReal;
  const status = statusOf(saved, t);

  return (
    <section
      className="provider-settings glass-glint"
      onPointerMove={trackGlassGlint}
      aria-labelledby={`${id}-title`}
    >
      <div className="provider-settings__head">
        <div>
          <h3 id={`${id}-title`} className="provider-settings__title">
            {title}
          </h3>
          <p className="provider-settings__desc">{description}</p>
        </div>
        <span className={`provider-settings__status provider-settings__status--${status.tone}`}>
          {status.label}
        </span>
      </div>

      <div className="provider-settings__grid">
        <div className="provider-settings__field provider-settings__field--full">
          <span className="field-label" id={`${id}-provider-label`}>
            {t.connectionMode}
          </span>
          <LiquidDropletNav<ProviderMode>
            ariaLabel={`${title} ${t.connectionMode}`}
            options={[
              { value: "openai-compatible", label: t.modeOpenAI },
              { value: "mock", label: t.modeMock },
              { value: "none", label: t.modeOff },
            ]}
            value={draft.provider}
            onChange={(provider) => {
              if (disabled) return;
              const patch: Partial<ProviderDraft> = { provider };
              if (
                provider === "openai-compatible" &&
                draft.provider === "mock" &&
                (!draft.model || draft.model === MOCK_DEFAULT_MODELS[prefix])
              ) {
                patch.model = "";
              }
              onPatch(patch);
            }}
          />
        </div>

        <div className="provider-settings__field">
          <label className="field-label" htmlFor={`${id}-base-url`}>
            {t.baseUrl}
          </label>
          <input
            id={`${id}-base-url`}
            className="text-input"
            type="url"
            value={draft.baseUrl}
            disabled={fieldsDisabled}
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            placeholder="https://api.openai.com/v1"
            onChange={(event) => onPatch({ baseUrl: event.target.value })}
          />
          <p className="field-hint">{t.baseUrlHint}</p>
        </div>

        <div className="provider-settings__field">
          <label className="field-label" htmlFor={`${id}-model`}>
            {t.modelName}
          </label>
          <input
            id={`${id}-model`}
            className="text-input"
            type="text"
            value={draft.model}
            disabled={fieldsDisabled}
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            placeholder={prefix === "llm" ? "gpt-4o-mini" : "text-embedding-3-small"}
            onChange={(event) => onPatch({ model: event.target.value })}
          />
        </div>

        <div className="provider-settings__field provider-settings__field--full">
          <label className="field-label" htmlFor={`${id}-api-key`}>
            {t.apiKey}
          </label>
          <input
            id={`${id}-api-key`}
            className="text-input"
            type="password"
            value={draft.apiKey}
            disabled={fieldsDisabled}
            spellCheck={false}
            autoComplete="new-password"
            autoCapitalize="none"
            autoCorrect="off"
            placeholder={draft.hasApiKey ? t.apiKeyPlaceholderSaved : t.apiKeyPlaceholderEmpty}
            onChange={(event) => onPatch({ apiKey: event.target.value })}
          />
          <p className="field-hint" aria-live="polite">
            {draft.hasApiKey
              ? draft.apiKeySource === "openai-fallback"
                ? t.apiKeyHintFallback
                : t.apiKeyHintSaved
              : t.apiKeyHintEmpty}
          </p>
        </div>
      </div>

      {!isReal ? (
        <p className="field-hint provider-settings__note">{t.switchToOpenAIHint}</p>
      ) : null}
    </section>
  );
}

export default function ModelSettingsDialog({
  onClose,
  onSaved,
  appearance,
  onAppearanceChange,
  onResetAppearance,
  initialTab = "general",
}: ModelSettingsDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const sidebarNavRef = useRef<HTMLElement>(null);
  const mountedRef = useRef(true);
  const [activeSection, setActiveSection] = useState<SettingsSection>(initialTab);
  const [reloadKey, setReloadKey] = useState(0);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<ApiErrorInfo | null>(null);
  const [saved, setSaved] = useState<ModelSettingsResponse | null>(null);
  const [llm, setLlm] = useState<ProviderDraft | null>(null);
  const [embedding, setEmbedding] = useState<ProviderDraft | null>(null);
  const [tokenBudgets, setTokenBudgets] = useState<TokenBudgetSettingsDTO | null>(null);
  const [retrieval, setRetrieval] = useState<RetrievalTuningSettingsDTO | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<ApiErrorInfo | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [rebuildReminder, setRebuildReminder] = useState(false);

  const messages = getMessages(appearance.language);
  const t = messages.settings;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoadState("loading");
    setLoadError(null);
    setSaveError(null);
    setClientError(null);
    apiFetch<ModelSettingsResponse>("/api/model-settings", {
      signal: controller.signal,
      timeoutMs: 20_000,
    })
      .then((response) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setSaved(response);
        setLlm(toDraft(response.llm));
        setEmbedding(toDraft(response.embedding));
        setTokenBudgets(response.tokenBudgets);
        setRetrieval(response.retrieval);
        setLoadState("ready");
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setLoadError(toApiErrorInfo(error));
        setLoadState("error");
      });
    return () => controller.abort();
  }, [reloadKey]);

  function requestClose() {
    if (!saving) onClose();
  }

  function clearNotices() {
    setClientError(null);
    setSaveError(null);
    setSavedNotice(false);
    setRebuildReminder(false);
  }

  function patchLlm(patch: Partial<ProviderDraft>) {
    clearNotices();
    setLlm((current) => (current ? { ...current, ...patch } : current));
  }

  function patchEmbedding(patch: Partial<ProviderDraft>) {
    clearNotices();
    setEmbedding((current) => (current ? { ...current, ...patch } : current));
  }

  function patchBudgets(patch: Partial<TokenBudgetSettingsDTO>) {
    clearNotices();
    setTokenBudgets((current) => (current ? { ...current, ...patch } : current));
  }

  function patchModeBudget(mode: RetrievalMode, value: number) {
    clearNotices();
    setTokenBudgets((current) =>
      current
        ? {
            ...current,
            modeEvidenceTokenBudgets: {
              ...current.modeEvidenceTokenBudgets,
              [mode]: value,
            },
          }
        : current,
    );
  }

  function patchRetrieval(patch: Partial<RetrievalTuningSettingsDTO>) {
    clearNotices();
    setRetrieval((current) => (current ? { ...current, ...patch } : current));
  }

  const isServerSection =
    activeSection === "api" ||
    activeSection === "budgets" ||
    activeSection === "retrieval";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!isServerSection) return;
    if (saving || !llm || !embedding || !saved || !tokenBudgets || !retrieval) return;

    const validationError =
      validateDraft("LLM", llm) ??
      validateDraft("Embedding", embedding) ??
      (retrieval.rrfWeightBm25 === 0 && retrieval.rrfWeightDense === 0
        ? "BM25 与 Dense 的 RRF 权重不能同时为 0。"
        : null);
    if (validationError) {
      setClientError(validationError);
      setSavedNotice(false);
      setRebuildReminder(false);
      return;
    }

    setSaving(true);
    setClientError(null);
    setSaveError(null);
    setSavedNotice(false);
    setRebuildReminder(false);

    const sanitizedBudgets: TokenBudgetSettingsDTO = {
      llmMaxOutputTokens: clampInt(
        tokenBudgets.llmMaxOutputTokens,
        SEARCH_LIMITS.llmMaxOutputTokens.min,
        SEARCH_LIMITS.llmMaxOutputTokens.max,
      ),
      llmTemperature: clampFloat(
        tokenBudgets.llmTemperature,
        SEARCH_LIMITS.llmTemperature.min,
        SEARCH_LIMITS.llmTemperature.max,
        2,
      ),
      evidenceTokenBudget: clampInt(
        tokenBudgets.evidenceTokenBudget,
        SEARCH_LIMITS.evidenceTokenBudget.min,
        SEARCH_LIMITS.evidenceTokenBudget.max,
      ),
      modeEvidenceTokenBudgets: {
        bm25: clampInt(
          tokenBudgets.modeEvidenceTokenBudgets.bm25,
          SEARCH_LIMITS.evidenceTokenBudget.min,
          SEARCH_LIMITS.evidenceTokenBudget.max,
        ),
        dense: clampInt(
          tokenBudgets.modeEvidenceTokenBudgets.dense,
          SEARCH_LIMITS.evidenceTokenBudget.min,
          SEARCH_LIMITS.evidenceTokenBudget.max,
        ),
        hybrid: clampInt(
          tokenBudgets.modeEvidenceTokenBudgets.hybrid,
          SEARCH_LIMITS.evidenceTokenBudget.min,
          SEARCH_LIMITS.evidenceTokenBudget.max,
        ),
        hyde: clampInt(
          tokenBudgets.modeEvidenceTokenBudgets.hyde,
          SEARCH_LIMITS.evidenceTokenBudget.min,
          SEARCH_LIMITS.evidenceTokenBudget.max,
        ),
      },
      hydeMaxOutputTokens: clampInt(
        tokenBudgets.hydeMaxOutputTokens,
        SEARCH_LIMITS.hydeMaxOutputTokens.min,
        SEARCH_LIMITS.hydeMaxOutputTokens.max,
      ),
      rewriteHistoryMessages: clampInt(
        tokenBudgets.rewriteHistoryMessages,
        SEARCH_LIMITS.rewriteHistoryMessages.min,
        SEARCH_LIMITS.rewriteHistoryMessages.max,
      ),
      rewriteHistoryTokenBudget: clampInt(
        tokenBudgets.rewriteHistoryTokenBudget,
        SEARCH_LIMITS.rewriteHistoryTokenBudget.min,
        SEARCH_LIMITS.rewriteHistoryTokenBudget.max,
      ),
      rewriteMaxOutputTokens: clampInt(
        tokenBudgets.rewriteMaxOutputTokens,
        SEARCH_LIMITS.rewriteMaxOutputTokens.min,
        SEARCH_LIMITS.rewriteMaxOutputTokens.max,
      ),
    };

    const sanitizedRetrieval: RetrievalTuningSettingsDTO = {
      defaultTopK: clampInt(
        retrieval.defaultTopK,
        SEARCH_LIMITS.topK.min,
        SEARCH_LIMITS.topK.max,
      ),
      candidateK: clampInt(
        retrieval.candidateK,
        SEARCH_LIMITS.candidateK.min,
        SEARCH_LIMITS.candidateK.max,
      ),
      rrfK: clampInt(
        retrieval.rrfK,
        SEARCH_LIMITS.rrfK.min,
        SEARCH_LIMITS.rrfK.max,
      ),
      rrfWeightBm25: clampFloat(
        retrieval.rrfWeightBm25,
        SEARCH_LIMITS.rrfWeight.min,
        SEARCH_LIMITS.rrfWeight.max,
        2,
      ),
      rrfWeightDense: clampFloat(
        retrieval.rrfWeightDense,
        SEARCH_LIMITS.rrfWeight.min,
        SEARCH_LIMITS.rrfWeight.max,
        2,
      ),
      bm25K1: clampFloat(
        retrieval.bm25K1,
        SEARCH_LIMITS.bm25.k1Min,
        SEARCH_LIMITS.bm25.k1Max,
        2,
      ),
      bm25B: clampFloat(
        retrieval.bm25B,
        SEARCH_LIMITS.bm25.bMin,
        SEARCH_LIMITS.bm25.bMax,
        2,
      ),
      bm25StopwordsEnabled: retrieval.bm25StopwordsEnabled,
    };

    const payload: UpdateModelSettingsRequest = {
      llm: toInput(llm),
      embedding: toInput(embedding),
      tokenBudgets: sanitizedBudgets,
      retrieval: sanitizedRetrieval,
    };

    try {
      const response = await apiFetch<ModelSettingsResponse>("/api/model-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        timeoutMs: 30_000,
      });
      if (!mountedRef.current) return;
      const embeddingChanged =
        saved.embedding.provider !== response.embedding.provider ||
        saved.embedding.model !== response.embedding.model ||
        saved.embedding.baseUrl !== response.embedding.baseUrl;
      setSaved(response);
      setLlm(toDraft(response.llm));
      setEmbedding(toDraft(response.embedding));
      setTokenBudgets(response.tokenBudgets);
      setRetrieval(response.retrieval);
      setSavedNotice(true);
      setRebuildReminder(embeddingChanged);
      onSaved(response);
    } catch (error) {
      if (!mountedRef.current) return;
      setSaveError(toApiErrorInfo(error));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  function handleBackdropClick(event: ReactMouseEvent<HTMLDialogElement>) {
    if (event.target === event.currentTarget) requestClose();
  }

  const opacityPct = appearance.glassOpacity;
  const blurPct = (appearance.glassBlur / 48) * 100;
  const borderPct = appearance.glassBorderOpacity;
  const speedPct = (appearance.oceanSpeed / 200) * 100;
  const activeBackdropVariant = getActiveBackdropVariant(appearance);

  const activePresetId = (Object.keys(GLASS_PRESETS) as GlassPresetId[]).find((presetId) => {
    const p = GLASS_PRESETS[presetId];
    return (
      appearance.glassOpacity === p.glassOpacity &&
      appearance.composerOpacity === p.composerOpacity &&
      appearance.chatBubbleOpacity === p.chatBubbleOpacity &&
      appearance.sidebarOpacity === p.sidebarOpacity &&
      appearance.modalOpacity === p.modalOpacity &&
      appearance.controlsOpacity === p.controlsOpacity &&
      appearance.backdropDimOpacity === p.backdropDimOpacity &&
      appearance.glassBlur === p.glassBlur &&
      appearance.glassBorderOpacity === p.glassBorderOpacity
    );
  });

  const isDefaultAppearance =
    appearance.glassOpacity === DEFAULT_APPEARANCE.glassOpacity &&
    appearance.composerOpacity === DEFAULT_APPEARANCE.composerOpacity &&
    appearance.chatBubbleOpacity === DEFAULT_APPEARANCE.chatBubbleOpacity &&
    appearance.sidebarOpacity === DEFAULT_APPEARANCE.sidebarOpacity &&
    appearance.modalOpacity === DEFAULT_APPEARANCE.modalOpacity &&
    appearance.controlsOpacity === DEFAULT_APPEARANCE.controlsOpacity &&
    appearance.backdropDimOpacity === DEFAULT_APPEARANCE.backdropDimOpacity &&
    appearance.glassBlur === DEFAULT_APPEARANCE.glassBlur &&
    appearance.glassBorderOpacity === DEFAULT_APPEARANCE.glassBorderOpacity &&
    appearance.oceanSpeed === DEFAULT_APPEARANCE.oceanSpeed &&
    appearance.backdropTheme === DEFAULT_APPEARANCE.backdropTheme &&
    activeBackdropVariant === DEFAULT_APPEARANCE.backdropVariants[appearance.backdropTheme] &&
    appearance.refractionEnabled === DEFAULT_APPEARANCE.refractionEnabled &&
    appearance.colorScheme === DEFAULT_APPEARANCE.colorScheme &&
    appearance.language === DEFAULT_APPEARANCE.language &&
    appearance.fontScale === DEFAULT_APPEARANCE.fontScale &&
    appearance.defaultRetrievalMode === DEFAULT_APPEARANCE.defaultRetrievalMode;

  const navItems: ReadonlyArray<{
    id: SettingsSection;
    label: string;
    desc: string;
    icon: ReactNode;
  }> = [
    {
      id: "general",
      label: t.nav.general,
      desc: t.nav.generalDesc,
      icon: <GlobeIcon />,
    },
    {
      id: "api",
      label: t.nav.api,
      desc: t.nav.apiDesc,
      icon: <CpuIcon />,
    },
    {
      id: "budgets",
      label: t.nav.budgets,
      desc: t.nav.budgetsDesc,
      icon: <GaugeIcon />,
    },
    {
      id: "retrieval",
      label: t.nav.retrieval,
      desc: t.nav.retrievalDesc,
      icon: <SlidersIcon />,
    },
    {
      id: "appearance",
      label: t.nav.appearance,
      desc: t.nav.appearanceDesc,
      icon: <PaletteIcon />,
    },
  ];

  const activeNav = navItems.find((item) => item.id === activeSection) ?? navItems[0];

  const serverNotices = (
    <>
      {clientError ? (
        <p className="field-error settings-dialog__error" role="alert">
          {clientError}
        </p>
      ) : null}
      {saveError ? (
        <p className="field-error settings-dialog__error" role="alert">
          {t.saveFailed}
          {saveError.message}
        </p>
      ) : null}
      {savedNotice ? (
        <div className="notice notice--success" role="status">
          <CheckIcon />
          <span>
            {t.savedSuccess}
            {rebuildReminder ? t.rebuildHint : ""}
          </span>
        </div>
      ) : null}
    </>
  );

  const serverLoadingOrError = (
    <>
      {loadState === "loading" ? (
        <p className="settings-dialog__state" role="status">
          {t.loadingConfig}
        </p>
      ) : null}
      {loadState === "error" ? (
        <div className="settings-dialog__state settings-dialog__state--error" role="alert">
          <p>{loadError?.message ?? t.loadConfigError}</p>
          <button
            type="button"
            className="btn btn--soft btn--sm"
            onClick={() => setReloadKey((value) => value + 1)}
          >
            {t.reload}
          </button>
        </div>
      ) : null}
    </>
  );

  return (
    <dialog
      ref={dialogRef}
      className="settings-dialog settings-dialog--sidebar"
      aria-labelledby="model-settings-title"
      onCancel={(event) => {
        event.preventDefault();
        requestClose();
      }}
      onClick={handleBackdropClick}
    >
      <form className="settings-dialog__shell" onSubmit={handleSubmit} noValidate>
        {/* 左侧设置分类侧边栏 */}
        <aside className="settings-sidebar" aria-label={t.title}>
          <div className="settings-sidebar__head">
            <span className="settings-dialog__icon" aria-hidden="true">
              <SettingsIcon />
            </span>
            <div className="settings-sidebar__brand">
              <h2 id="model-settings-title" className="settings-dialog__title">
                {t.title}
              </h2>
              <p className="settings-sidebar__sub">{t.subtitle}</p>
            </div>
          </div>

          <nav
            ref={sidebarNavRef}
            className="settings-sidebar__nav"
            role="tablist"
            aria-orientation="vertical"
          >
            <LiquidTabIndicator
              containerRef={sidebarNavRef}
              activeKey={activeSection}
            />
            {navItems.map((item) => {
              const selected = item.id === activeSection;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`settings-nav-item ${selected ? "is-active" : ""}`}
                  onClick={() => setActiveSection(item.id)}
                >
                  <span className="settings-nav-item__icon" aria-hidden="true">
                    {item.icon}
                  </span>
                  <span className="settings-nav-item__text">
                    <span className="settings-nav-item__label">{item.label}</span>
                    <span className="settings-nav-item__desc">{item.desc}</span>
                  </span>
                </button>
              );
            })}
          </nav>
        </aside>

        {/* 右侧设置主面板 */}
        <div className="settings-main">
          <header className="settings-main__head">
            <div className="settings-main__heading">
              <span className="settings-main__icon" aria-hidden="true">
                {activeNav.icon}
              </span>
              <div>
                <h3 className="settings-main__title">{activeNav.label}</h3>
                <p className="settings-main__desc">{activeNav.desc}</p>
              </div>
            </div>
            <button
              type="button"
              className="icon-btn settings-dialog__close"
              aria-label={t.close}
              onClick={requestClose}
              disabled={saving}
            >
              <XIcon />
            </button>
          </header>

          <div className="settings-dialog__body" role="tabpanel">
            <div key={activeSection} className="settings-pane-stage">
              {activeSection === "general" ? (
              <div className="appearance-pane">
                {/* 语言选择 */}
                <section
                  className="provider-settings glass-glint"
                  onPointerMove={trackGlassGlint}
                >
                  <div className="provider-settings__head">
                    <div>
                      <h3 className="provider-settings__title">
                        {t.general.languageTitle}
                      </h3>
                      <p className="provider-settings__desc">
                        {t.general.languageDesc}
                      </p>
                    </div>
                  </div>
                  <div className="lang-grid" role="radiogroup" aria-label={t.general.languageTitle}>
                    {LANGUAGE_OPTIONS.map((option) => {
                      const active = appearance.language === option.value;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`lang-card ${active ? "is-active" : ""}`}
                          onClick={() => onAppearanceChange({ language: option.value })}
                        >
                          <span className="lang-card__badge">{option.short}</span>
                          <span className="lang-card__label">{option.nativeLabel}</span>
                          {active ? (
                            <span className="lang-card__check" aria-hidden="true">
                              <CheckIcon />
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* 字号与默认检索模式 */}
                <section
                  className="provider-settings glass-glint"
                  onPointerMove={trackGlassGlint}
                >
                  <div className="provider-settings__head">
                    <div>
                      <h3 className="provider-settings__title">
                        {t.general.readingTitle}
                      </h3>
                      <p className="provider-settings__desc">
                        {t.general.readingDesc}
                      </p>
                    </div>
                  </div>
                  <div className="appearance-sliders">
                    <div className="appearance-slider-row">
                      <span className="field-label">{t.general.fontScaleLabel}</span>
                      <LiquidDropletNav<FontScale>
                        ariaLabel={t.general.fontScaleLabel}
                        options={[
                          { value: "compact", label: t.general.fontCompact },
                          { value: "default", label: t.general.fontDefault },
                          { value: "large", label: t.general.fontLarge },
                        ]}
                        value={appearance.fontScale}
                        onChange={(fontScale) => onAppearanceChange({ fontScale })}
                      />
                    </div>
                    <div className="appearance-slider-row">
                      <span className="field-label">{t.general.defaultModeLabel}</span>
                      <LiquidDropletNav<RetrievalMode>
                        ariaLabel={t.general.defaultModeLabel}
                        options={[
                          { value: "bm25", label: "BM25" },
                          { value: "dense", label: "Dense" },
                          { value: "hybrid", label: "Hybrid" },
                          { value: "hyde", label: "HyDE" },
                        ]}
                        value={appearance.defaultRetrievalMode}
                        onChange={(defaultRetrievalMode) =>
                          onAppearanceChange({ defaultRetrievalMode })
                        }
                      />
                      <p className="field-hint">{t.general.defaultModeHint}</p>
                    </div>
                  </div>
                </section>
              </div>
            ) : null}

            {activeSection === "api" ? (
              <>
                {serverLoadingOrError}
                {loadState === "ready" && saved && llm && embedding && tokenBudgets ? (
                  <>
                    <p className="settings-dialog__intro">{t.api.intro}</p>

                    <ProviderFields
                      prefix="llm"
                      title={t.api.llmTitle}
                      description={t.api.llmDesc}
                      draft={llm}
                      saved={saved.llm}
                      disabled={saving}
                      t={t.api}
                      onPatch={patchLlm}
                    />
                    <ProviderFields
                      prefix="embedding"
                      title={t.api.embeddingTitle}
                      description={t.api.embeddingDesc}
                      draft={embedding}
                      saved={saved.embedding}
                      disabled={saving}
                      t={t.api}
                      onPatch={patchEmbedding}
                    />

                    <section
                      className="provider-settings glass-glint"
                      onPointerMove={trackGlassGlint}
                    >
                      <div className="provider-settings__head">
                        <div>
                          <h3 className="provider-settings__title">
                            {t.api.generationParamsTitle}
                          </h3>
                          <p className="provider-settings__desc">
                            {t.api.generationParamsDesc}
                          </p>
                        </div>
                      </div>
                      <div className="appearance-sliders">
                        <RangeNumberRow
                          id="llm-temperature-input"
                          label={t.api.temperatureLabel}
                          hint={t.api.temperatureHint}
                          value={tokenBudgets.llmTemperature}
                          min={SEARCH_LIMITS.llmTemperature.min}
                          max={SEARCH_LIMITS.llmTemperature.max}
                          step={0.05}
                          disabled={saving}
                          onChange={(llmTemperature) => patchBudgets({ llmTemperature })}
                        />
                        <RangeNumberRow
                          id="llm-max-output-tokens-input"
                          label={t.api.maxOutputTokensLabel}
                          hint={t.api.maxOutputTokensHint}
                          value={tokenBudgets.llmMaxOutputTokens}
                          min={SEARCH_LIMITS.llmMaxOutputTokens.min}
                          max={SEARCH_LIMITS.llmMaxOutputTokens.max}
                          step={64}
                          unit={t.budgets.unitTokens}
                          disabled={saving}
                          onChange={(llmMaxOutputTokens) =>
                            patchBudgets({ llmMaxOutputTokens })
                          }
                        />
                      </div>
                    </section>

                    {serverNotices}
                  </>
                ) : null}
              </>
            ) : null}

            {activeSection === "budgets" ? (
              <>
                {serverLoadingOrError}
                {loadState === "ready" && tokenBudgets ? (
                  <div className="appearance-pane">
                    <p className="settings-dialog__intro">{t.budgets.intro}</p>

                    <section
                      className="provider-settings glass-glint"
                      onPointerMove={trackGlassGlint}
                    >
                      <div className="provider-settings__head">
                        <div>
                          <h3 className="provider-settings__title">
                            {t.budgets.perModeTitle}
                          </h3>
                          <p className="provider-settings__desc">
                            {t.budgets.perModeDesc}
                          </p>
                        </div>
                        <button
                          type="button"
                          className="btn btn--soft btn--xs"
                          disabled={saving}
                          onClick={() => {
                            const val = tokenBudgets.evidenceTokenBudget;
                            patchBudgets({
                              modeEvidenceTokenBudgets: {
                                bm25: val,
                                dense: val,
                                hybrid: val,
                                hyde: val,
                              },
                            });
                          }}
                        >
                          {t.budgets.applyAllModes}
                        </button>
                      </div>

                      <div className="appearance-sliders">
                        <RangeNumberRow
                          id="global-evidence-budget"
                          label={t.budgets.globalBudgetLabel}
                          hint={t.budgets.globalBudgetHint}
                          value={tokenBudgets.evidenceTokenBudget}
                          min={SEARCH_LIMITS.evidenceTokenBudget.min}
                          max={SEARCH_LIMITS.evidenceTokenBudget.max}
                          step={200}
                          unit={t.budgets.unitTokens}
                          disabled={saving}
                          onChange={(evidenceTokenBudget) =>
                            patchBudgets({ evidenceTokenBudget })
                          }
                        />

                        <div className="budget-mode-grid">
                          <div className="budget-mode-card">
                            <RangeNumberRow
                              id="bm25-evidence-budget"
                              label={t.budgets.bm25BudgetLabel}
                              hint={t.budgets.bm25BudgetDesc}
                              value={tokenBudgets.modeEvidenceTokenBudgets.bm25}
                              min={SEARCH_LIMITS.evidenceTokenBudget.min}
                              max={SEARCH_LIMITS.evidenceTokenBudget.max}
                              step={200}
                              unit={t.budgets.unitTokens}
                              disabled={saving}
                              onChange={(val) => patchModeBudget("bm25", val)}
                            />
                          </div>

                          <div className="budget-mode-card">
                            <RangeNumberRow
                              id="dense-evidence-budget"
                              label={t.budgets.denseBudgetLabel}
                              hint={t.budgets.denseBudgetDesc}
                              value={tokenBudgets.modeEvidenceTokenBudgets.dense}
                              min={SEARCH_LIMITS.evidenceTokenBudget.min}
                              max={SEARCH_LIMITS.evidenceTokenBudget.max}
                              step={200}
                              unit={t.budgets.unitTokens}
                              disabled={saving}
                              onChange={(val) => patchModeBudget("dense", val)}
                            />
                          </div>

                          <div className="budget-mode-card">
                            <RangeNumberRow
                              id="hybrid-evidence-budget"
                              label={t.budgets.hybridBudgetLabel}
                              hint={t.budgets.hybridBudgetDesc}
                              value={tokenBudgets.modeEvidenceTokenBudgets.hybrid}
                              min={SEARCH_LIMITS.evidenceTokenBudget.min}
                              max={SEARCH_LIMITS.evidenceTokenBudget.max}
                              step={200}
                              unit={t.budgets.unitTokens}
                              disabled={saving}
                              onChange={(val) => patchModeBudget("hybrid", val)}
                            />
                          </div>

                          <div className="budget-mode-card">
                            <RangeNumberRow
                              id="hyde-evidence-budget"
                              label={t.budgets.hydeBudgetLabel}
                              hint={t.budgets.hydeBudgetDesc}
                              value={tokenBudgets.modeEvidenceTokenBudgets.hyde}
                              min={SEARCH_LIMITS.evidenceTokenBudget.min}
                              max={SEARCH_LIMITS.evidenceTokenBudget.max}
                              step={200}
                              unit={t.budgets.unitTokens}
                              disabled={saving}
                              onChange={(val) => patchModeBudget("hyde", val)}
                            />
                          </div>
                        </div>
                      </div>
                    </section>

                    <section
                      className="provider-settings glass-glint"
                      onPointerMove={trackGlassGlint}
                    >
                      <div className="provider-settings__head">
                        <div>
                          <h3 className="provider-settings__title">
                            {t.budgets.pipelineTitle}
                          </h3>
                          <p className="provider-settings__desc">
                            {t.budgets.pipelineDesc}
                          </p>
                        </div>
                      </div>
                      <div className="appearance-sliders">
                        <RangeNumberRow
                          id="hyde-max-output-tokens"
                          label={t.budgets.hydeOutputLabel}
                          hint={t.budgets.hydeOutputHint}
                          value={tokenBudgets.hydeMaxOutputTokens}
                          min={SEARCH_LIMITS.hydeMaxOutputTokens.min}
                          max={SEARCH_LIMITS.hydeMaxOutputTokens.max}
                          step={32}
                          unit={t.budgets.unitTokens}
                          disabled={saving}
                          onChange={(hydeMaxOutputTokens) =>
                            patchBudgets({ hydeMaxOutputTokens })
                          }
                        />
                        <RangeNumberRow
                          id="rewrite-history-token-budget"
                          label={t.budgets.rewriteHistoryBudgetLabel}
                          hint={t.budgets.rewriteHistoryBudgetHint}
                          value={tokenBudgets.rewriteHistoryTokenBudget}
                          min={SEARCH_LIMITS.rewriteHistoryTokenBudget.min}
                          max={SEARCH_LIMITS.rewriteHistoryTokenBudget.max}
                          step={100}
                          unit={t.budgets.unitTokens}
                          disabled={saving}
                          onChange={(rewriteHistoryTokenBudget) =>
                            patchBudgets({ rewriteHistoryTokenBudget })
                          }
                        />
                        <RangeNumberRow
                          id="rewrite-max-output-tokens"
                          label={t.budgets.rewriteOutputLabel}
                          hint={t.budgets.rewriteOutputHint}
                          value={tokenBudgets.rewriteMaxOutputTokens}
                          min={SEARCH_LIMITS.rewriteMaxOutputTokens.min}
                          max={SEARCH_LIMITS.rewriteMaxOutputTokens.max}
                          step={32}
                          unit={t.budgets.unitTokens}
                          disabled={saving}
                          onChange={(rewriteMaxOutputTokens) =>
                            patchBudgets({ rewriteMaxOutputTokens })
                          }
                        />
                        <RangeNumberRow
                          id="rewrite-history-messages"
                          label={t.budgets.rewriteHistoryMessagesLabel}
                          hint={t.budgets.rewriteHistoryMessagesHint}
                          value={tokenBudgets.rewriteHistoryMessages}
                          min={SEARCH_LIMITS.rewriteHistoryMessages.min}
                          max={SEARCH_LIMITS.rewriteHistoryMessages.max}
                          step={1}
                          unit={t.budgets.unitMessages}
                          disabled={saving}
                          onChange={(rewriteHistoryMessages) =>
                            patchBudgets({ rewriteHistoryMessages })
                          }
                        />
                      </div>
                    </section>

                    {serverNotices}
                  </div>
                ) : null}
              </>
            ) : null}

            {activeSection === "retrieval" ? (
              <>
                {serverLoadingOrError}
                {loadState === "ready" && retrieval ? (
                  <div className="appearance-pane">
                    <p className="settings-dialog__intro">{t.retrieval.intro}</p>

                    <section
                      className="provider-settings glass-glint"
                      onPointerMove={trackGlassGlint}
                    >
                      <div className="provider-settings__head">
                        <div>
                          <h3 className="provider-settings__title">
                            {t.retrieval.recallTitle}
                          </h3>
                          <p className="provider-settings__desc">
                            {t.retrieval.recallDesc}
                          </p>
                        </div>
                      </div>
                      <div className="appearance-sliders">
                        <RangeNumberRow
                          id="retrieval-default-topk"
                          label={t.retrieval.defaultTopKLabel}
                          hint={t.retrieval.defaultTopKHint}
                          value={retrieval.defaultTopK}
                          min={SEARCH_LIMITS.topK.min}
                          max={SEARCH_LIMITS.topK.max}
                          step={1}
                          disabled={saving}
                          onChange={(defaultTopK) => patchRetrieval({ defaultTopK })}
                        />
                        <RangeNumberRow
                          id="retrieval-candidate-k"
                          label={t.retrieval.candidateKLabel}
                          hint={t.retrieval.candidateKHint}
                          value={retrieval.candidateK}
                          min={SEARCH_LIMITS.candidateK.min}
                          max={SEARCH_LIMITS.candidateK.max}
                          step={1}
                          disabled={saving}
                          onChange={(candidateK) => patchRetrieval({ candidateK })}
                        />
                      </div>
                    </section>

                    <section
                      className="provider-settings glass-glint"
                      onPointerMove={trackGlassGlint}
                    >
                      <div className="provider-settings__head">
                        <div>
                          <h3 className="provider-settings__title">
                            {t.retrieval.fusionTitle}
                          </h3>
                          <p className="provider-settings__desc">
                            {t.retrieval.fusionDesc}
                          </p>
                        </div>
                      </div>
                      <div className="appearance-sliders">
                        <RangeNumberRow
                          id="retrieval-rrf-k"
                          label={t.retrieval.rrfKLabel}
                          value={retrieval.rrfK}
                          min={SEARCH_LIMITS.rrfK.min}
                          max={SEARCH_LIMITS.rrfK.max}
                          step={5}
                          disabled={saving}
                          onChange={(rrfK) => patchRetrieval({ rrfK })}
                        />
                        <RangeNumberRow
                          id="retrieval-rrf-bm25"
                          label={t.retrieval.rrfWeightBm25Label}
                          value={retrieval.rrfWeightBm25}
                          min={SEARCH_LIMITS.rrfWeight.min}
                          max={SEARCH_LIMITS.rrfWeight.max}
                          step={0.1}
                          disabled={saving}
                          onChange={(rrfWeightBm25) => patchRetrieval({ rrfWeightBm25 })}
                        />
                        <RangeNumberRow
                          id="retrieval-rrf-dense"
                          label={t.retrieval.rrfWeightDenseLabel}
                          value={retrieval.rrfWeightDense}
                          min={SEARCH_LIMITS.rrfWeight.min}
                          max={SEARCH_LIMITS.rrfWeight.max}
                          step={0.1}
                          disabled={saving}
                          onChange={(rrfWeightDense) => patchRetrieval({ rrfWeightDense })}
                        />
                      </div>
                    </section>

                    <section
                      className="provider-settings glass-glint"
                      onPointerMove={trackGlassGlint}
                    >
                      <div className="provider-settings__head">
                        <div>
                          <h3 className="provider-settings__title">
                            {t.retrieval.bm25Title}
                          </h3>
                          <p className="provider-settings__desc">
                            {t.retrieval.bm25Desc}
                          </p>
                        </div>
                      </div>
                      <div className="appearance-sliders">
                        <RangeNumberRow
                          id="retrieval-bm25-k1"
                          label={t.retrieval.bm25K1Label}
                          value={retrieval.bm25K1}
                          min={SEARCH_LIMITS.bm25.k1Min}
                          max={SEARCH_LIMITS.bm25.k1Max}
                          step={0.1}
                          disabled={saving}
                          onChange={(bm25K1) => patchRetrieval({ bm25K1 })}
                        />
                        <RangeNumberRow
                          id="retrieval-bm25-b"
                          label={t.retrieval.bm25BLabel}
                          value={retrieval.bm25B}
                          min={SEARCH_LIMITS.bm25.bMin}
                          max={SEARCH_LIMITS.bm25.bMax}
                          step={0.05}
                          disabled={saving}
                          onChange={(bm25B) => patchRetrieval({ bm25B })}
                        />
                      </div>
                      <div className="appearance-toggles">
                        <LiquidToggle
                          checked={retrieval.bm25StopwordsEnabled}
                          disabled={saving}
                          onChange={(bm25StopwordsEnabled) =>
                            patchRetrieval({ bm25StopwordsEnabled })
                          }
                          title={t.retrieval.bm25StopwordsTitle}
                          description={t.retrieval.bm25StopwordsDesc}
                        />
                      </div>
                    </section>

                    {serverNotices}
                  </div>
                ) : null}
              </>
            ) : null}

            {activeSection === "appearance" ? (
              <div className="appearance-pane">
                <section
                  className="provider-settings glass-glint"
                  onPointerMove={trackGlassGlint}
                >
                  <div className="provider-settings__head">
                    <div>
                      <h3 className="provider-settings__title">
                        {t.appearance.backdropTitle}
                      </h3>
                      <p className="provider-settings__desc">
                        {t.appearance.backdropDesc}
                      </p>
                    </div>
                  </div>

                  <div
                    className="backdrop-theme-grid"
                    role="radiogroup"
                    aria-label={t.appearance.backdropTitle}
                  >
                    {BACKDROP_THEMES.map((theme) => {
                      const active = appearance.backdropTheme === theme.id;
                      const variantMeta = getBackdropVariantMeta(
                        theme.id,
                        appearance.backdropVariants[theme.id] ?? "v1",
                      );
                      return (
                        <button
                          key={theme.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          className={`backdrop-theme-card ${active ? "is-active" : ""}`}
                          onClick={() => onAppearanceChange({ backdropTheme: theme.id })}
                        >
                          <span
                            className="backdrop-theme-card__swatch"
                            style={{ background: variantMeta.previewGradient }}
                            aria-hidden="true"
                          >
                            <span className="theme-card__swatches">
                              {theme.variants.map((v) => (
                                <span
                                  key={v.id}
                                  className={`theme-card__swatch-dot ${
                                    v.id === (appearance.backdropVariants[theme.id] ?? "v1")
                                      ? "is-current"
                                      : ""
                                  }`}
                                  style={{ backgroundColor: v.swatchColor }}
                                />
                              ))}
                            </span>
                            {active ? (
                              <span className="backdrop-theme-card__check">
                                <CheckIcon />
                              </span>
                            ) : null}
                          </span>
                          <span className="backdrop-theme-card__name">{theme.name}</span>
                          <span className="backdrop-theme-card__sub">
                            {variantMeta.name}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="appearance-sliders" style={{ marginTop: "14px" }}>
                    <div className="appearance-slider-row">
                      <span className="field-label">
                        {getBackdropThemeMeta(appearance.backdropTheme).name} · 配色方案
                      </span>
                      <LiquidDropletNav<BackdropVariant>
                        ariaLabel="场景配色"
                        options={getBackdropThemeMeta(appearance.backdropTheme).variants.map(
                          (variant) => ({
                            value: variant.id,
                            label: variant.name,
                            icon: (
                              <span
                                className="variant-nav-dot"
                                style={{ backgroundColor: variant.swatchColor }}
                                aria-hidden="true"
                              />
                            ),
                          }),
                        )}
                        value={getActiveBackdropVariant(appearance)}
                        onChange={(nextVariant) =>
                          onAppearanceChange({
                            backdropVariants: {
                              ...appearance.backdropVariants,
                              [appearance.backdropTheme]: nextVariant,
                            },
                          })
                        }
                      />
                    </div>
                  </div>

                  <div className="appearance-sliders" style={{ marginTop: "14px" }}>
                    <div className="appearance-slider-row">
                      <div className="appearance-slider-row__head">
                        <label className="field-label" htmlFor="ocean-speed-range">
                          {t.appearance.speedLabel}
                        </label>
                        <span className="appearance-value">
                          {appearance.oceanSpeed === 0
                            ? t.appearance.speedPaused
                            : `${appearance.oceanSpeed}%`}
                        </span>
                      </div>
                      <input
                        id="ocean-speed-range"
                        type="range"
                        className="range"
                        min={0}
                        max={200}
                        step={5}
                        value={appearance.oceanSpeed}
                        style={{ "--pct": `${speedPct}%` } as CSSProperties}
                        onChange={(event) =>
                          onAppearanceChange({ oceanSpeed: Number(event.target.value) })
                        }
                      />
                      <div className="appearance-scale">
                        <span>{t.appearance.scalePaused}</span>
                        <span>{t.appearance.scaleCalm}</span>
                        <span>{t.appearance.scaleLively}</span>
                      </div>
                    </div>
                  </div>
                </section>

                {/* 透明度预设与全局联动 */}
                <section
                  className="provider-settings glass-glint"
                  onPointerMove={trackGlassGlint}
                >
                  <div className="provider-settings__head">
                    <div>
                      <h3 className="provider-settings__title">
                        {t.appearance.glassTitle}
                      </h3>
                      <p className="provider-settings__desc">
                        {t.appearance.glassDesc}
                      </p>
                    </div>
                  </div>

                  <div className="glass-preset-wrap">
                    <span className="field-label">{t.appearance.presetLabel}</span>
                    <div
                      className="glass-preset-grid"
                      role="radiogroup"
                      aria-label={t.appearance.presetLabel}
                    >
                      {(
                        [
                          { id: "crystal", label: t.appearance.presetCrystal },
                          { id: "balanced", label: t.appearance.presetBalanced },
                          { id: "frosted", label: t.appearance.presetFrosted },
                          { id: "solid", label: t.appearance.presetSolid },
                        ] as const
                      ).map((preset) => {
                        const active = activePresetId === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`glass-preset-btn glass-preset-btn--${preset.id} ${active ? "is-active" : ""}`}
                            onClick={() => onAppearanceChange({ ...GLASS_PRESETS[preset.id] })}
                          >
                            <span className="glass-preset-btn__swatch" aria-hidden="true" />
                            <span className="glass-preset-btn__label">{preset.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="appearance-sliders" style={{ marginTop: "14px" }}>
                    <div className="appearance-slider-row">
                      <div className="appearance-slider-row__head">
                        <label className="field-label" htmlFor="glass-opacity-range">
                          {t.appearance.glassOpacityLabel}
                        </label>
                        <span className="appearance-value">{appearance.glassOpacity}%</span>
                      </div>
                      <input
                        id="glass-opacity-range"
                        type="range"
                        className="range"
                        min={0}
                        max={100}
                        step={1}
                        value={appearance.glassOpacity}
                        style={{ "--pct": `${opacityPct}%` } as CSSProperties}
                        onChange={(event) =>
                          onAppearanceChange(buildSyncedOpacityPatch(Number(event.target.value)))
                        }
                      />
                      <div className="appearance-scale">
                        <span>{t.appearance.scaleClear}</span>
                        <span>{t.appearance.scaleBalanced}</span>
                        <span>{t.appearance.scaleHighContrast}</span>
                      </div>
                      <p className="field-hint">{t.appearance.glassOpacityHint}</p>
                    </div>
                  </div>
                </section>

                {/* 分区独立透明度微调 */}
                <section
                  className="provider-settings glass-glint"
                  onPointerMove={trackGlassGlint}
                >
                  <div className="provider-settings__head">
                    <div>
                      <h3 className="provider-settings__title">
                        {t.appearance.areasTitle}
                      </h3>
                      <p className="provider-settings__desc">
                        {t.appearance.areasDesc}
                      </p>
                    </div>
                  </div>

                  <div className="opacity-area-grid">
                    {(
                      [
                        {
                          id: "composer-opacity-range",
                          key: "composerOpacity",
                          label: t.appearance.composerOpacityLabel,
                          hint: t.appearance.composerOpacityHint,
                          value: appearance.composerOpacity,
                          min: 0,
                          max: 100,
                        },
                        {
                          id: "chat-bubble-opacity-range",
                          key: "chatBubbleOpacity",
                          label: t.appearance.chatBubbleOpacityLabel,
                          hint: t.appearance.chatBubbleOpacityHint,
                          value: appearance.chatBubbleOpacity,
                          min: 0,
                          max: 100,
                        },
                        {
                          id: "sidebar-opacity-range",
                          key: "sidebarOpacity",
                          label: t.appearance.sidebarOpacityLabel,
                          hint: t.appearance.sidebarOpacityHint,
                          value: appearance.sidebarOpacity,
                          min: 0,
                          max: 100,
                        },
                        {
                          id: "modal-opacity-range",
                          key: "modalOpacity",
                          label: t.appearance.modalOpacityLabel,
                          hint: t.appearance.modalOpacityHint,
                          value: appearance.modalOpacity,
                          min: 10,
                          max: 100,
                        },
                        {
                          id: "controls-opacity-range",
                          key: "controlsOpacity",
                          label: t.appearance.controlsOpacityLabel,
                          hint: t.appearance.controlsOpacityHint,
                          value: appearance.controlsOpacity,
                          min: 0,
                          max: 100,
                        },
                        {
                          id: "backdrop-dim-opacity-range",
                          key: "backdropDimOpacity",
                          label: t.appearance.backdropDimLabel,
                          hint: t.appearance.backdropDimHint,
                          value: appearance.backdropDimOpacity,
                          min: 0,
                          max: 85,
                        },
                      ] as const
                    ).map((item) => {
                      const pct = ((item.value - item.min) / (item.max - item.min)) * 100;
                      return (
                        <div key={item.key} className="opacity-area-card">
                          <div className="appearance-slider-row__head">
                            <label className="field-label" htmlFor={item.id}>
                              {item.label}
                            </label>
                            <span className="appearance-value">{item.value}%</span>
                          </div>
                          <input
                            id={item.id}
                            type="range"
                            className="range"
                            min={item.min}
                            max={item.max}
                            step={1}
                            value={item.value}
                            style={{ "--pct": `${Math.min(100, Math.max(0, pct))}%` } as CSSProperties}
                            onChange={(event) =>
                              onAppearanceChange({ [item.key]: Number(event.target.value) })
                            }
                          />
                          <p className="field-hint">{item.hint}</p>
                        </div>
                      );
                    })}
                  </div>
                </section>

                {/* 光学质感与亮边 */}
                <section
                  className="provider-settings glass-glint"
                  onPointerMove={trackGlassGlint}
                >
                  <div className="provider-settings__head">
                    <div>
                      <h3 className="provider-settings__title">
                        {t.appearance.opticalTitle}
                      </h3>
                      <p className="provider-settings__desc">
                        {t.appearance.opticalDesc}
                      </p>
                    </div>
                  </div>

                  <div className="appearance-sliders">
                    <div className="appearance-slider-row">
                      <div className="appearance-slider-row__head">
                        <label className="field-label" htmlFor="glass-blur-range">
                          {t.appearance.glassBlurLabel}
                        </label>
                        <span className="appearance-value">
                          {appearance.glassBlur === 0
                            ? t.appearance.glassBlurOff
                            : `${appearance.glassBlur} px`}
                        </span>
                      </div>
                      <input
                        id="glass-blur-range"
                        type="range"
                        className="range"
                        min={0}
                        max={48}
                        step={1}
                        value={appearance.glassBlur}
                        style={{ "--pct": `${blurPct}%` } as CSSProperties}
                        onChange={(event) =>
                          onAppearanceChange({ glassBlur: Number(event.target.value) })
                        }
                      />
                    </div>

                    <div className="appearance-slider-row">
                      <div className="appearance-slider-row__head">
                        <label className="field-label" htmlFor="glass-border-range">
                          {t.appearance.glassBorderLabel}
                        </label>
                        <span className="appearance-value">{appearance.glassBorderOpacity}%</span>
                      </div>
                      <input
                        id="glass-border-range"
                        type="range"
                        className="range"
                        min={0}
                        max={100}
                        step={1}
                        value={appearance.glassBorderOpacity}
                        style={{ "--pct": `${borderPct}%` } as CSSProperties}
                        onChange={(event) =>
                          onAppearanceChange({ glassBorderOpacity: Number(event.target.value) })
                        }
                      />
                      <p className="field-hint">{t.appearance.glassBorderHint}</p>
                    </div>
                  </div>

                  <div className="appearance-toggles">
                    <LiquidToggle
                      checked={appearance.refractionEnabled}
                      onChange={(refractionEnabled) =>
                        onAppearanceChange({ refractionEnabled })
                      }
                      title={t.appearance.refractionTitle}
                      description={t.appearance.refractionDesc}
                    />
                  </div>
                </section>
              </div>
            ) : null}
            </div>
          </div>

          <footer className="settings-dialog__foot">
            {isServerSection ? (
              <>
                <p className="settings-dialog__foot-hint">{t.localOnlyHint}</p>
                <div className="settings-dialog__actions">
                  <button
                    type="button"
                    className="btn btn--ghost"
                    onClick={requestClose}
                    disabled={saving}
                  >
                    {savedNotice ? t.close : t.cancel}
                  </button>
                  <button
                    type="submit"
                    className="btn btn--primary"
                    disabled={saving || loadState !== "ready"}
                  >
                    {saving ? t.saving : t.saveAndApply}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="settings-dialog__foot-hint">{t.browserSavedHint}</p>
                <div className="settings-dialog__actions">
                  <button
                    type="button"
                    className="btn btn--ghost"
                    onClick={onResetAppearance}
                    disabled={isDefaultAppearance}
                  >
                    {t.resetDefaults}
                  </button>
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={requestClose}
                  >
                    {t.done}
                  </button>
                </div>
              </>
            )}
          </footer>
        </div>
      </form>
    </dialog>
  );
}
