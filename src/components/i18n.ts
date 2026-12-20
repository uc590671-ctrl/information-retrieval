/**
 * 多语言界面文案字典（简体中文 / English / 繁體中文 / 日本語）。
 * 所有界面组件可通过 getMessages(language) 获取当前语言文案。
 */

export type AppLanguage = "zh-CN" | "en-US" | "zh-TW" | "ja-JP";

export interface LanguageOption {
  value: AppLanguage;
  label: string;
  nativeLabel: string;
  short: string;
}

export const LANGUAGE_OPTIONS: readonly LanguageOption[] = [
  { value: "zh-CN", label: "简体中文", nativeLabel: "简体中文", short: "简" },
  { value: "en-US", label: "English", nativeLabel: "English", short: "EN" },
  { value: "zh-TW", label: "繁體中文", nativeLabel: "繁體中文", short: "繁" },
  { value: "ja-JP", label: "日本語", nativeLabel: "日本語", short: "日" },
] as const;

export function isAppLanguage(value: unknown): value is AppLanguage {
  return (
    value === "zh-CN" ||
    value === "en-US" ||
    value === "zh-TW" ||
    value === "ja-JP"
  );
}

export interface UIMessages {
  app: {
    brandName: string;
    newChat: string;
    knowledgeBases: string;
    newKb: string;
    allConversations: string;
    noConversations: string;
    settings: string;
    settingsSubPrefix: string;
    docs: string;
    expandSidebar: string;
    collapseSidebar: string;
    openDocsTooltip: string;
    createKbPrompt: string;
    selectKbPrompt: string;
    loadingKbs: string;
    kbConnectError: string;
    createKbPlaceholder: string;
    create: string;
    creating: string;
    llmNotConfigured: string;
    mockMode: string;
    connected: string;
    localWorkbench: string;
  };
  settings: {
    title: string;
    subtitle: string;
    close: string;
    cancel: string;
    done: string;
    saveAndApply: string;
    saving: string;
    resetDefaults: string;
    reload: string;
    loadingConfig: string;
    loadConfigError: string;
    saveFailed: string;
    savedSuccess: string;
    rebuildHint: string;
    localOnlyHint: string;
    browserSavedHint: string;
    nav: {
      general: string;
      generalDesc: string;
      api: string;
      apiDesc: string;
      budgets: string;
      budgetsDesc: string;
      retrieval: string;
      retrievalDesc: string;
      appearance: string;
      appearanceDesc: string;
    };
    general: {
      languageTitle: string;
      languageDesc: string;
      colorSchemeTitle: string;
      colorSchemeDesc: string;
      schemeSystem: string;
      schemeSystemDesc: string;
      schemeLight: string;
      schemeLightDesc: string;
      schemeDark: string;
      schemeDarkDesc: string;
      schemeMidnight: string;
      schemeMidnightDesc: string;
      readingTitle: string;
      readingDesc: string;
      fontScaleLabel: string;
      fontCompact: string;
      fontDefault: string;
      fontLarge: string;
      defaultModeLabel: string;
      defaultModeHint: string;
    };
    api: {
      intro: string;
      llmTitle: string;
      llmDesc: string;
      embeddingTitle: string;
      embeddingDesc: string;
      connectionMode: string;
      modeOpenAI: string;
      modeMock: string;
      modeOff: string;
      baseUrl: string;
      baseUrlHint: string;
      modelName: string;
      apiKey: string;
      apiKeyPlaceholderSaved: string;
      apiKeyPlaceholderEmpty: string;
      apiKeyHintFallback: string;
      apiKeyHintSaved: string;
      apiKeyHintEmpty: string;
      switchToOpenAIHint: string;
      statusMock: string;
      statusReadyPrefix: string;
      statusIncomplete: string;
      statusOff: string;
      generationParamsTitle: string;
      generationParamsDesc: string;
      temperatureLabel: string;
      temperatureHint: string;
      maxOutputTokensLabel: string;
      maxOutputTokensHint: string;
    };
    budgets: {
      intro: string;
      perModeTitle: string;
      perModeDesc: string;
      globalBudgetLabel: string;
      globalBudgetHint: string;
      applyAllModes: string;
      bm25BudgetLabel: string;
      bm25BudgetDesc: string;
      denseBudgetLabel: string;
      denseBudgetDesc: string;
      hybridBudgetLabel: string;
      hybridBudgetDesc: string;
      hydeBudgetLabel: string;
      hydeBudgetDesc: string;
      pipelineTitle: string;
      pipelineDesc: string;
      hydeOutputLabel: string;
      hydeOutputHint: string;
      rewriteHistoryBudgetLabel: string;
      rewriteHistoryBudgetHint: string;
      rewriteOutputLabel: string;
      rewriteOutputHint: string;
      rewriteHistoryMessagesLabel: string;
      rewriteHistoryMessagesHint: string;
      unitTokens: string;
      unitMessages: string;
    };
    retrieval: {
      intro: string;
      recallTitle: string;
      recallDesc: string;
      defaultTopKLabel: string;
      defaultTopKHint: string;
      candidateKLabel: string;
      candidateKHint: string;
      fusionTitle: string;
      fusionDesc: string;
      rrfKLabel: string;
      rrfWeightBm25Label: string;
      rrfWeightDenseLabel: string;
      bm25Title: string;
      bm25Desc: string;
      bm25K1Label: string;
      bm25BLabel: string;
      bm25StopwordsTitle: string;
      bm25StopwordsDesc: string;
    };
    appearance: {
      backdropTitle: string;
      backdropDesc: string;
      variantLabel: string;
      speedLabel: string;
      speedPaused: string;
      scalePaused: string;
      scaleCalm: string;
      scaleLively: string;
      glassTitle: string;
      glassDesc: string;
      presetLabel: string;
      presetCrystal: string;
      presetBalanced: string;
      presetFrosted: string;
      presetSolid: string;
      glassOpacityLabel: string;
      glassOpacityHint: string;
      scaleClear: string;
      scaleBalanced: string;
      scaleHighContrast: string;
      areasTitle: string;
      areasDesc: string;
      composerOpacityLabel: string;
      composerOpacityHint: string;
      chatBubbleOpacityLabel: string;
      chatBubbleOpacityHint: string;
      sidebarOpacityLabel: string;
      sidebarOpacityHint: string;
      modalOpacityLabel: string;
      modalOpacityHint: string;
      controlsOpacityLabel: string;
      controlsOpacityHint: string;
      backdropDimLabel: string;
      backdropDimHint: string;
      opticalTitle: string;
      opticalDesc: string;
      glassBlurLabel: string;
      glassBlurOff: string;
      glassBorderLabel: string;
      glassBorderHint: string;
      refractionTitle: string;
      refractionDesc: string;
    };
  };
}

const ZH_CN: UIMessages = {
  app: {
    brandName: "RAG 问答",
    newChat: "发起新对话",
    knowledgeBases: "知识库",
    newKb: "新建知识库",
    allConversations: "全部对话",
    noConversations: "暂无历史对话",
    settings: "设置",
    settingsSubPrefix: "偏好与模型",
    docs: "文档",
    expandSidebar: "展开侧边栏",
    collapseSidebar: "收起侧边栏",
    openDocsTooltip: "打开文档管理与上传抽屉",
    createKbPrompt: "创建一个知识库，开始提问",
    selectKbPrompt: "选择一个知识库",
    loadingKbs: "正在准备知识库…",
    kbConnectError: "无法连接知识库",
    createKbPlaceholder: "给第一个知识库起个名字，例如：产品手册",
    create: "创建",
    creating: "创建中…",
    llmNotConfigured: "LLM 未配置",
    mockMode: "Mock 模式",
    connected: "已连接",
    localWorkbench: "本地工作台",
  },
  settings: {
    title: "设置中心",
    subtitle: "通用、模型与预算",
    close: "关闭",
    cancel: "取消",
    done: "完成",
    saveAndApply: "保存并生效",
    saving: "保存中…",
    resetDefaults: "恢复默认",
    reload: "重新加载",
    loadingConfig: "正在读取当前配置…",
    loadConfigError: "读取配置失败。",
    saveFailed: "保存失败：",
    savedSuccess: "已保存，新配置已立即生效。",
    rebuildHint: " 你更换了 Embedding 配置，已有文档需要点击「重建索引」。",
    localOnlyHint: "配置与密钥保存在本机 .env，立即生效，无需重启。",
    browserSavedHint: "语言、黑白模式与外观参数实时生效，自动保存在当前浏览器。",
    nav: {
      general: "通用与语言",
      generalDesc: "语言、字号与默认检索",
      api: "模型与 API",
      apiDesc: "LLM 与 Embedding",
      budgets: "Token 预算",
      budgetsDesc: "各搜索模式 API 预算",
      retrieval: "检索调优",
      retrievalDesc: "Top-K、RRF 与 BM25",
      appearance: "外观与场景",
      appearanceDesc: "动态背景与液态玻璃",
    },
    general: {
      languageTitle: "界面语言",
      languageDesc: "选择工作台和设置界面的显示语言，切换后立即生效。",
      colorSchemeTitle: "系统外观模式",
      colorSchemeDesc: "自由切换白天模式、夜晚模式、极黑模式，或自动跟随系统设置。",
      schemeSystem: "跟随系统",
      schemeSystemDesc: "自动适配操作系统浅色 / 深色",
      schemeLight: "白天模式",
      schemeLightDesc: "清透日光磨砂玻璃与深墨文字",
      schemeDark: "夜晚模式",
      schemeDarkDesc: "深邃夜海玻璃与柔和冷光",
      schemeMidnight: "极黑模式",
      schemeMidnightDesc: "低眩光深黑背景，适合暗光环境",
      readingTitle: "阅读与默认检索",
      readingDesc: "调整全局文字缩放比例与新建对话时的默认检索模式。",
      fontScaleLabel: "界面字号",
      fontCompact: "紧凑",
      fontDefault: "标准",
      fontLarge: "大号",
      defaultModeLabel: "默认检索模式",
      defaultModeHint: "切换后同步更新当前工作台检索模式，并在下次打开时记住。",
    },
    api: {
      intro: "在本机配置 OpenAI 兼容的 LLM 与 Embedding 服务。保存后会写入项目 .env 并立即生效，无需重启。",
      llmTitle: "LLM · 问答生成",
      llmDesc: "用于回答生成、Query rewrite 和 HyDE 假设文档。",
      embeddingTitle: "Embedding · 向量检索",
      embeddingDesc: "用于文档切块向量化与 Dense / Hybrid / HyDE 检索。",
      connectionMode: "连接方式",
      modeOpenAI: "OpenAI 兼容 API",
      modeMock: "Mock 演示",
      modeOff: "关闭",
      baseUrl: "Base URL",
      baseUrlHint: "需要是 OpenAI 兼容的 Chat Completions / Embeddings 地址。",
      modelName: "模型名",
      apiKey: "API Key",
      apiKeyPlaceholderSaved: "已保存，留空则保持不变",
      apiKeyPlaceholderEmpty: "请输入 API Key",
      apiKeyHintFallback: "已检测到环境变量 OPENAI_API_KEY；留空则继续使用它。",
      apiKeyHintSaved: "API Key 已保存（页面不会回显）；留空则继续使用已保存的密钥。",
      apiKeyHintEmpty: "尚未保存 API Key。保存后只会写入本机 .env，不会回显。",
      switchToOpenAIHint: "选择「OpenAI 兼容 API」后即可填写 Base URL、模型名和 API Key。",
      statusMock: "当前生效：Mock 演示",
      statusReadyPrefix: "当前生效：",
      statusIncomplete: "当前生效：未配置完整",
      statusOff: "当前生效：已关闭",
      generationParamsTitle: "生成采样参数",
      generationParamsDesc: "控制回答生成与检索辅助任务的温度与单次输出上限。",
      temperatureLabel: "Temperature（随机度）",
      temperatureHint: "值越低越严谨、忠实于文档（推荐 0.0 – 0.3）。",
      maxOutputTokensLabel: "回答最大输出 Token",
      maxOutputTokensHint: "单次 RAG 问答生成允许的最大 completion tokens（128 – 8000）。",
    },
    budgets: {
      intro: "精细控制每种检索模式送入大模型的证据上下文 Token 预算，以及 HyDE 与 Query Rewrite 的 API Token 消耗上限。",
      perModeTitle: "各搜索模式 · 证据上下文 Token 预算",
      perModeDesc: "不同检索模式召回片段特点不同，可独立设定送入 LLM 的最大证据 Token 数（200 – 32000）。",
      globalBudgetLabel: "全局默认证据预算",
      globalBudgetHint: "未单独覆盖时使用的回退预算，点击右侧按钮可一键同步到全部四种模式。",
      applyAllModes: "同步到全部模式",
      bm25BudgetLabel: "BM25 · 关键词模式",
      bm25BudgetDesc: "精确词项命中，通常较小预算即可覆盖高相关片段。",
      denseBudgetLabel: "Dense · 向量语义模式",
      denseBudgetDesc: "语义召回片段较长时，可适当提高预算保留完整上下文。",
      hybridBudgetLabel: "Hybrid · 混合融合模式",
      hybridBudgetDesc: "BM25 + Dense RRF 融合结果，建议配置均衡或偏高预算。",
      hydeBudgetLabel: "HyDE · 假设文档模式",
      hydeBudgetDesc: "先生成假设文档再检索，可独立控制最终送入问答的证据预算。",
      pipelineTitle: "辅助检索 API · Token 预算控制",
      pipelineDesc: "限制 HyDE 假设文档生成与多轮 Query Rewrite 的上下文及输出 Token 消耗。",
      hydeOutputLabel: "HyDE 假设文档最大输出 Token",
      hydeOutputHint: "控制 HyDE 阶段调用 LLM 生成假设性说明时的 max_tokens（64 – 2000）。",
      rewriteHistoryBudgetLabel: "Query Rewrite 历史上下文 Token 预算",
      rewriteHistoryBudgetHint: "改写查询时最多携带多少 Token 的历史对话（100 – 8000）。",
      rewriteOutputLabel: "Query Rewrite 最大输出 Token",
      rewriteOutputHint: "限制查询改写 API 返回的 JSON 最大 Token 数（64 – 2000）。",
      rewriteHistoryMessagesLabel: "Query Rewrite 最大历史消息条数",
      rewriteHistoryMessagesHint: "参与查询改写的最近对话消息上限（0 – 20 条）。",
      unitTokens: "tokens",
      unitMessages: "条",
    },
    retrieval: {
      intro: "调整底层召回数量、RRF 混合融合权重与 BM25 词频饱和参数。保存后立即作用于后续检索。",
      recallTitle: "召回数量设置",
      recallDesc: "控制默认返回片段数与融合前的候选池大小。",
      defaultTopKLabel: "默认 Top-K",
      defaultTopKHint: "单次检索默认返回的最相关片段数（1 – 20）。",
      candidateKLabel: "候选池 Candidate-K",
      candidateKHint: "Hybrid / HyDE 在 RRF 融合前各路召回的候选片段数（1 – 100）。",
      fusionTitle: "Hybrid / HyDE RRF 融合权重",
      fusionDesc: "调节关键词检索（BM25）与语义向量检索（Dense）在融合排序中的相对比重。",
      rrfKLabel: "RRF 平滑常数 k",
      rrfWeightBm25Label: "BM25 权重",
      rrfWeightDenseLabel: "Dense 向量权重",
      bm25Title: "BM25 算法参数",
      bm25Desc: "控制词频饱和度（k1）、文档长度归一化（b）与停用词过滤。",
      bm25K1Label: "BM25 k1（词频饱和）",
      bm25BLabel: "BM25 b（长度归一化）",
      bm25StopwordsTitle: "启用 BM25 停用词过滤",
      bm25StopwordsDesc: "过滤常见中英文虚词，提升关键词检索精准度。",
    },
    appearance: {
      backdropTitle: "动态背景场景",
      backdropDesc: "选择 6 套 WebGL 程序化动态背景场景与配色变体，并调节流动节奏。",
      variantLabel: "当前场景配色",
      speedLabel: "动态场景流速",
      speedPaused: "已静止",
      scalePaused: "静止",
      scaleCalm: "缓慢呼吸",
      scaleLively: "轻快涌动",
      glassTitle: "透明度与液态玻璃",
      glassDesc: "一键套用预设或联动调节全局不透明度，实时查看对话框与各区域透光效果。",
      presetLabel: "快捷透明度预设",
      presetCrystal: "清透水晶",
      presetBalanced: "均衡液态",
      presetFrosted: "磨砂护眼",
      presetSolid: "实体高对比",
      glassOpacityLabel: "全局玻璃不透明度（联动全部区域）",
      glassOpacityHint: "拖动将按协调比例同步调整输入框、气泡、侧边栏、弹窗与悬浮胶囊；也可在下方分区微调。",
      scaleClear: "极清透",
      scaleBalanced: "均衡磨砂",
      scaleHighContrast: "实体高对比",
      areasTitle: "分区独立透明度微调",
      areasDesc: "精细控制工作台每一个界面的不透明度（0% 极透 – 100% 实底）。",
      composerOpacityLabel: "对话输入框",
      composerOpacityHint: "底部 / 首页胶囊提问输入框",
      chatBubbleOpacityLabel: "对话消息气泡",
      chatBubbleOpacityHint: "AI 回答对话框与用户提问气泡",
      sidebarOpacityLabel: "左侧边栏",
      sidebarOpacityHint: "知识库与历史会话导航面板",
      modalOpacityLabel: "弹窗、抽屉与浮层",
      modalOpacityHint: "设置窗口、文档/调试抽屉与下拉菜单",
      controlsOpacityLabel: "顶栏与悬浮胶囊",
      controlsOpacityHint: "顶栏按钮、主题切换与底部提示胶囊",
      backdropDimLabel: "背景压暗与遮罩深度",
      backdropDimHint: "调节背景暗角与弹窗/抽屉遮罩浓度，低透明时更护眼",
      opticalTitle: "光学质感与亮边",
      opticalDesc: "控制毛玻璃模糊程度、玻璃亮边棱线强度与边缘折射特效。",
      glassBlurLabel: "毛玻璃模糊半径",
      glassBlurOff: "关闭（0 px）",
      glassBorderLabel: "玻璃亮边与边框强度",
      glassBorderHint: "控制液态玻璃的高光棱线与卡片轮廓清晰度",
      refractionTitle: "边缘折射与指针高光",
      refractionDesc: "开启液态玻璃边缘位移折射与鼠标随动焦散光斑",
    },
  },
};

const EN_US: UIMessages = {
  app: {
    brandName: "RAG Chat",
    newChat: "New Chat",
    knowledgeBases: "Knowledge Bases",
    newKb: "New Knowledge Base",
    allConversations: "Conversations",
    noConversations: "No conversations yet",
    settings: "Settings",
    settingsSubPrefix: "Preferences & API",
    docs: "Docs",
    expandSidebar: "Expand sidebar",
    collapseSidebar: "Collapse sidebar",
    openDocsTooltip: "Open documents & upload drawer",
    createKbPrompt: "Create a knowledge base to start asking",
    selectKbPrompt: "Select a knowledge base",
    loadingKbs: "Loading knowledge bases…",
    kbConnectError: "Unable to load knowledge bases",
    createKbPlaceholder: "Name your first knowledge base, e.g. Product Manual",
    create: "Create",
    creating: "Creating…",
    llmNotConfigured: "LLM not configured",
    mockMode: "Mock Mode",
    connected: "Connected",
    localWorkbench: "Local Workbench",
  },
  settings: {
    title: "Settings",
    subtitle: "General, Models & Budgets",
    close: "Close",
    cancel: "Cancel",
    done: "Done",
    saveAndApply: "Save & Apply",
    saving: "Saving…",
    resetDefaults: "Reset Defaults",
    reload: "Reload",
    loadingConfig: "Loading configuration…",
    loadConfigError: "Failed to load configuration.",
    saveFailed: "Save failed: ",
    savedSuccess: "Saved. New configuration is active immediately.",
    rebuildHint: " Embedding settings changed — please reindex existing documents.",
    localOnlyHint: "Saved to local .env and applied immediately without restart.",
    browserSavedHint: "Language, color scheme, and appearance apply live and save in this browser.",
    nav: {
      general: "General",
      generalDesc: "Language, font & retrieval",
      api: "Models & API",
      apiDesc: "LLM & Embedding",
      budgets: "Token Budgets",
      budgetsDesc: "Per-mode API limits",
      retrieval: "Retrieval",
      retrievalDesc: "Top-K, RRF & BM25",
      appearance: "Appearance",
      appearanceDesc: "Backdrop & Liquid Glass",
    },
    general: {
      languageTitle: "Interface Language",
      languageDesc: "Choose the display language for the workspace and settings.",
      colorSchemeTitle: "Color Scheme",
      colorSchemeDesc: "Switch between Light, Dark, Midnight Black, or follow your OS theme.",
      schemeSystem: "System",
      schemeSystemDesc: "Match OS light / dark preference",
      schemeLight: "Daylight",
      schemeLightDesc: "Crisp frosted daylight glass & dark ink",
      schemeDark: "Night",
      schemeDarkDesc: "Deep ocean glass & soft cool glow",
      schemeMidnight: "Midnight",
      schemeMidnightDesc: "Ultra-dark OLED-friendly contrast",
      readingTitle: "Reading & Default Retrieval",
      readingDesc: "Adjust UI font scale and default retrieval mode for new chats.",
      fontScaleLabel: "Text Size",
      fontCompact: "Compact",
      fontDefault: "Default",
      fontLarge: "Large",
      defaultModeLabel: "Default Search Mode",
      defaultModeHint: "Syncs with the workspace composer and persists across sessions.",
    },
    api: {
      intro: "Configure local OpenAI-compatible LLM and Embedding providers. Saved to project .env and applied immediately.",
      llmTitle: "LLM · Answer Generation",
      llmDesc: "Used for grounded answers, query rewrite, and HyDE hypothetical passages.",
      embeddingTitle: "Embedding · Vector Search",
      embeddingDesc: "Used for chunk embeddings and Dense / Hybrid / HyDE retrieval.",
      connectionMode: "Provider Mode",
      modeOpenAI: "OpenAI-Compatible",
      modeMock: "Mock Demo",
      modeOff: "Disabled",
      baseUrl: "Base URL",
      baseUrlHint: "OpenAI-compatible Chat Completions / Embeddings endpoint.",
      modelName: "Model",
      apiKey: "API Key",
      apiKeyPlaceholderSaved: "Saved — leave blank to keep",
      apiKeyPlaceholderEmpty: "Enter API Key",
      apiKeyHintFallback: "Using OPENAI_API_KEY fallback; leave blank to keep using it.",
      apiKeyHintSaved: "API Key is saved (never echoed back); leave blank to keep.",
      apiKeyHintEmpty: "Not saved yet. Stored only in local .env and never echoed.",
      switchToOpenAIHint: "Select OpenAI-Compatible to enter Base URL, model name, and API Key.",
      statusMock: "Active: Mock Demo",
      statusReadyPrefix: "Active: ",
      statusIncomplete: "Active: Incomplete",
      statusOff: "Active: Disabled",
      generationParamsTitle: "Generation Parameters",
      generationParamsDesc: "Control sampling temperature and answer completion token cap.",
      temperatureLabel: "Temperature",
      temperatureHint: "Lower values stay more faithful to evidence (recommended 0.0 – 0.3).",
      maxOutputTokensLabel: "Max Answer Output Tokens",
      maxOutputTokensHint: "Maximum completion tokens for grounded answer generation (128 – 8000).",
    },
    budgets: {
      intro: "Control evidence context token budgets independently for each search mode, plus output/history token caps for HyDE and Query Rewrite APIs.",
      perModeTitle: "Evidence Context Token Budgets by Mode",
      perModeDesc: "Tune maximum evidence tokens passed to the LLM per retrieval mode (200 – 32000).",
      globalBudgetLabel: "Global Default Evidence Budget",
      globalBudgetHint: "Fallback budget when not overridden; click to apply to all 4 modes.",
      applyAllModes: "Apply to All Modes",
      bm25BudgetLabel: "BM25 · Keyword Mode",
      bm25BudgetDesc: "Exact lexical hits; concise budgets often suffice.",
      denseBudgetLabel: "Dense · Vector Mode",
      denseBudgetDesc: "Semantic passages; higher budgets preserve surrounding context.",
      hybridBudgetLabel: "Hybrid · RRF Fusion Mode",
      hybridBudgetDesc: "Combines BM25 + Dense hits; balanced or generous budget recommended.",
      hydeBudgetLabel: "HyDE · Hypothetical Doc Mode",
      hydeBudgetDesc: "Controls final evidence token budget after HyDE retrieval.",
      pipelineTitle: "Auxiliary Search API Token Caps",
      pipelineDesc: "Limit token usage for HyDE passage generation and multi-turn Query Rewrite.",
      hydeOutputLabel: "HyDE Passage Max Output Tokens",
      hydeOutputHint: "Limits max_tokens when generating a HyDE hypothetical passage (64 – 2000).",
      rewriteHistoryBudgetLabel: "Query Rewrite History Token Budget",
      rewriteHistoryBudgetHint: "Max conversation history tokens sent to Query Rewrite (100 – 8000).",
      rewriteOutputLabel: "Query Rewrite Max Output Tokens",
      rewriteOutputHint: "Limits max_tokens for Query Rewrite JSON response (64 – 2000).",
      rewriteHistoryMessagesLabel: "Query Rewrite Max History Messages",
      rewriteHistoryMessagesHint: "Maximum recent messages included in rewrite context (0 – 20).",
      unitTokens: "tokens",
      unitMessages: "msgs",
    },
    retrieval: {
      intro: "Fine-tune recall depth, RRF fusion weights, and BM25 lexical scoring parameters.",
      recallTitle: "Recall Depth",
      recallDesc: "Configure default Top-K and pre-fusion candidate pool size.",
      defaultTopKLabel: "Default Top-K",
      defaultTopKHint: "Number of top chunks returned per search (1 – 20).",
      candidateKLabel: "Candidate Pool (Candidate-K)",
      candidateKHint: "Candidates fetched per route before RRF fusion (1 – 100).",
      fusionTitle: "Hybrid / HyDE RRF Weights",
      fusionDesc: "Balance lexical (BM25) and semantic (Dense) ranking contributions.",
      rrfKLabel: "RRF Constant k",
      rrfWeightBm25Label: "BM25 Weight",
      rrfWeightDenseLabel: "Dense Weight",
      bm25Title: "BM25 Scoring Parameters",
      bm25Desc: "Tune term frequency saturation (k1), length normalization (b), and stopwords.",
      bm25K1Label: "BM25 k1",
      bm25BLabel: "BM25 b",
      bm25StopwordsTitle: "Enable BM25 Stopwords Filter",
      bm25StopwordsDesc: "Filter common function words to improve keyword search precision.",
    },
    appearance: {
      backdropTitle: "Dynamic Backdrop Scene",
      backdropDesc: "Choose from 6 procedural WebGL scenes, color variants, and motion speed.",
      variantLabel: "Scene Color Variant",
      speedLabel: "Scene Motion Speed",
      speedPaused: "Paused",
      scalePaused: "Static",
      scaleCalm: "Calm",
      scaleLively: "Lively",
      glassTitle: "Transparency & Liquid Glass",
      glassDesc: "Apply a quick preset or adjust global and per-area opacity in real time.",
      presetLabel: "Quick Opacity Presets",
      presetCrystal: "Crystal Clear",
      presetBalanced: "Balanced",
      presetFrosted: "Frosted",
      presetSolid: "High Contrast",
      glassOpacityLabel: "Global Glass Opacity (Syncs All Areas)",
      glassOpacityHint: "Dragging updates all surfaces proportionally; fine-tune any area below.",
      scaleClear: "Crystal",
      scaleBalanced: "Balanced",
      scaleHighContrast: "Solid",
      areasTitle: "Per-Area Opacity Fine-Tuning",
      areasDesc: "Independently control opacity for every workspace surface (0% clear – 100% solid).",
      composerOpacityLabel: "Chat Input Box",
      composerOpacityHint: "Main & hero capsule message composer",
      chatBubbleOpacityLabel: "Chat Message Bubbles",
      chatBubbleOpacityHint: "Assistant answer cards & user message bubbles",
      sidebarOpacityLabel: "Left Sidebar",
      sidebarOpacityHint: "Knowledge base & conversation rail",
      modalOpacityLabel: "Modals, Drawers & Popovers",
      modalOpacityHint: "Settings dialog, slide drawers & floating menus",
      controlsOpacityLabel: "Header & Floating Pills",
      controlsOpacityHint: "Topbar pills, mode bar & status capsules",
      backdropDimLabel: "Backdrop Dim & Scrim",
      backdropDimHint: "Vignette & overlay dimness for better legibility",
      opticalTitle: "Optical Blur & Rim Highlight",
      opticalDesc: "Control backdrop blur radius, glass rim intensity, and edge refraction.",
      glassBlurLabel: "Backdrop Blur Radius",
      glassBlurOff: "Off (0 px)",
      glassBorderLabel: "Glass Rim & Border Intensity",
      glassBorderHint: "Adjusts specular edge highlights and card borders",
      refractionTitle: "Edge Refraction & Pointer Glint",
      refractionDesc: "Enable SVG edge displacement refraction and interactive pointer caustics.",
    },
  },
};

const ZH_TW: UIMessages = {
  ...ZH_CN,
  app: {
    ...ZH_CN.app,
    brandName: "RAG 問答",
    newChat: "發起新對話",
    knowledgeBases: "知識庫",
    newKb: "新建知識庫",
    allConversations: "全部對話",
    noConversations: "暫無歷史對話",
    settings: "設定",
    settingsSubPrefix: "偏好與模型",
    docs: "文件",
    expandSidebar: "展開側邊欄",
    collapseSidebar: "收起側邊欄",
    openDocsTooltip: "開啟文件管理與上傳抽屜",
    createKbPrompt: "建立一個知識庫，開始提問",
    selectKbPrompt: "選擇一個知識庫",
    loadingKbs: "正在準備知識庫…",
    kbConnectError: "無法連線知識庫",
    createKbPlaceholder: "為第一個知識庫命名，例如：產品手冊",
    create: "建立",
    creating: "建立中…",
    llmNotConfigured: "LLM 未設定",
    mockMode: "Mock 模式",
    connected: "已連線",
    localWorkbench: "本機工作台",
  },
  settings: {
    ...ZH_CN.settings,
    title: "設定中心",
    subtitle: "一般、模型與預算",
    close: "關閉",
    cancel: "取消",
    done: "完成",
    saveAndApply: "儲存並生效",
    saving: "儲存中…",
    resetDefaults: "恢復預設",
    reload: "重新載入",
    loadingConfig: "正在讀取目前設定…",
    loadConfigError: "讀取設定失敗。",
    saveFailed: "儲存失敗：",
    savedSuccess: "已儲存，新設定已立即生效。",
    rebuildHint: " 您更換了 Embedding 設定，既有文件需要點擊「重建索引」。",
    localOnlyHint: "設定與金鑰儲存在本機 .env，立即生效，無需重啟。",
    browserSavedHint: "語言、黑白模式與外觀參數即時生效，自動儲存在目前瀏覽器。",
    nav: {
      general: "一般與語言",
      generalDesc: "語言、字級與預設檢索",
      api: "模型與 API",
      apiDesc: "LLM 與 Embedding",
      budgets: "Token 預算",
      budgetsDesc: "各搜尋模式 API 預算",
      retrieval: "檢索調校",
      retrievalDesc: "Top-K、RRF 與 BM25",
      appearance: "外觀與場景",
      appearanceDesc: "動態背景與液態玻璃",
    },
    general: {
      ...ZH_CN.settings.general,
      languageTitle: "介面語言",
      languageDesc: "選擇工作台與設定介面的顯示語言，切換後立即生效。",
      colorSchemeTitle: "系統外觀模式",
      colorSchemeDesc: "自由切換白天模式、夜晚模式、極黑模式，或自動跟隨系統設定。",
      schemeSystem: "跟隨系統",
      schemeSystemDesc: "自動適配作業系統淺色 / 深色",
      schemeLight: "白天模式",
      schemeLightDesc: "清透日光磨砂玻璃與深墨文字",
      schemeDark: "夜晚模式",
      schemeDarkDesc: "深邃夜海玻璃與柔和冷光",
      schemeMidnight: "極黑模式",
      schemeMidnightDesc: "低眩光深黑背景，適合暗光環境",
      readingTitle: "閱讀與預設檢索",
      readingDesc: "調整全域文字縮放比例與新對話預設檢索模式。",
      fontScaleLabel: "介面字級",
      fontCompact: "緊湊",
      fontDefault: "標準",
      fontLarge: "大號",
      defaultModeLabel: "預設檢索模式",
      defaultModeHint: "切換後同步更新目前工作台檢索模式並自動記住。",
    },
  },
};

const JA_JP: UIMessages = {
  ...EN_US,
  app: {
    brandName: "RAG チャット",
    newChat: "新しいチャット",
    knowledgeBases: "ナレッジベース",
    newKb: "新規ナレッジベース",
    allConversations: "会話履歴",
    noConversations: "会話履歴はまだありません",
    settings: "設定",
    settingsSubPrefix: "設定とモデル",
    docs: "ドキュメント",
    expandSidebar: "サイドバーを展開",
    collapseSidebar: "サイドバーを折りたたむ",
    openDocsTooltip: "ドキュメント管理ドロワーを開く",
    createKbPrompt: "ナレッジベースを作成して質問を始めましょう",
    selectKbPrompt: "ナレッジベースを選択",
    loadingKbs: "ナレッジベースを読み込み中…",
    kbConnectError: "ナレッジベースに接続できません",
    createKbPlaceholder: "最初のナレッジベース名（例：製品マニュアル）",
    create: "作成",
    creating: "作成中…",
    llmNotConfigured: "LLM 未設定",
    mockMode: "Mock モード",
    connected: "接続済み",
    localWorkbench: "ローカルワークベンチ",
  },
  settings: {
    ...EN_US.settings,
    title: "設定",
    subtitle: "一般・モデル・予算",
    close: "閉じる",
    cancel: "キャンセル",
    done: "完了",
    saveAndApply: "保存して適用",
    saving: "保存中…",
    resetDefaults: "デフォルトに戻す",
    reload: "再読み込み",
    loadingConfig: "設定を読み込み中…",
    loadConfigError: "設定の読み込みに失敗しました。",
    saveFailed: "保存に失敗しました：",
    savedSuccess: "保存しました。新しい設定はすぐに反映されます。",
    rebuildHint: " Embedding 設定を変更しました。既存ドキュメントを再インデックスしてください。",
    localOnlyHint: "ローカルの .env に保存され、再起動なしで即時反映されます。",
    browserSavedHint: "言語・テーマ・外観設定は即時反映されブラウザに保存されます。",
    nav: {
      general: "一般と言語",
      generalDesc: "言語・文字サイズ・既定検索",
      api: "モデルと API",
      apiDesc: "LLM と Embedding",
      budgets: "トークン予算",
      budgetsDesc: "検索モード別 API 制限",
      retrieval: "検索チューニング",
      retrievalDesc: "Top-K・RRF・BM25",
      appearance: "外観と背景",
      appearanceDesc: "動的背景とガラス質感",
    },
    general: {
      languageTitle: "表示言語",
      languageDesc: "ワークスペースと設定画面の表示言語を切り替えます。",
      colorSchemeTitle: "外観モード",
      colorSchemeDesc: "ライト・ダーク・ミッドナイトブラック、またはシステム連動を選択します。",
      schemeSystem: "システム連動",
      schemeSystemDesc: "OS のライト / ダーク設定に自動追従",
      schemeLight: "ライトモード",
      schemeLightDesc: "明るいすりガラスと濃色テキスト",
      schemeDark: "ダークモード",
      schemeDarkDesc: "深海ガラスと柔らかな光沢",
      schemeMidnight: "極黒モード",
      schemeMidnightDesc: "低輝度の高コントラスト黒テーマ",
      readingTitle: "表示サイズと既定の検索モード",
      readingDesc: "テキストサイズと新規チャット時のデフォルト検索モードを調整します。",
      fontScaleLabel: "文字サイズ",
      fontCompact: "コンパクト",
      fontDefault: "標準",
      fontLarge: "大きめ",
      defaultModeLabel: "デフォルト検索モード",
      defaultModeHint: "ワークスペースの検索モードと同期して記憶されます。",
    },
  },
};

const DICTIONARIES: Record<AppLanguage, UIMessages> = {
  "zh-CN": ZH_CN,
  "en-US": EN_US,
  "zh-TW": ZH_TW,
  "ja-JP": JA_JP,
};

export function getMessages(language: AppLanguage): UIMessages {
  return DICTIONARIES[language] ?? ZH_CN;
}
