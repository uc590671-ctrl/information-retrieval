/**
 * 外观、多场景动态背景、每主题多配色、系统黑白模式、语言与精细化液态玻璃透明度用户偏好
 * （localStorage 持久化 + 实时 CSS 变量同步）。
 */

import type { RetrievalMode } from "@/lib/domain/types";
import { isAppLanguage, type AppLanguage } from "./i18n";

export type BackdropTheme =
  | "ocean"
  | "desert"
  | "aurora"
  | "forest"
  | "sunset"
  | "cosmos";

export type BackdropVariant = "v1" | "v2" | "v3";

export type ColorSchemeMode = "system" | "light" | "dark" | "midnight";
export type ResolvedColorScheme = "light" | "dark" | "midnight";
export type FontScale = "compact" | "default" | "large";

/** 保留旧版导出类型以兼容历史引用 */
export type OceanPalette = "teal" | "azure" | "midnight";

export interface GlassPaletteTokens {
  deep: string;
  mid: string;
  /** 玻璃表面高光叠色 (R G B) */
  tintRgb: string;
  /** 玻璃卡片主底色 (R G B) */
  cardRgb: string;
  /** 玻璃卡片深底色 (R G B) */
  cardDarkRgb: string;
  /** 玻璃卡片次高光底色 (R G B) */
  cardAltRgb: string;
  /** 玻璃亮边柔光 (R, G, B) */
  rimRgb: string;
  accent: string;
  accentStrong: string;
  accentRgb: string;
}

export interface BackdropVariantMeta {
  id: BackdropVariant;
  name: string;
  previewGradient: string;
  swatchColor: string;
  themeColor: string;
  glass: GlassPaletteTokens;
}

export interface BackdropThemeMeta {
  id: BackdropTheme;
  name: string;
  subtitle: string;
  variants: readonly [BackdropVariantMeta, BackdropVariantMeta, BackdropVariantMeta];
}

export const BACKDROP_THEMES: readonly BackdropThemeMeta[] = [
  {
    id: "ocean",
    name: "深海暗涌",
    subtitle: "潮汐波纹与涌浪海沫",
    variants: [
      {
        id: "v1",
        name: "深海墨青",
        previewGradient:
          "radial-gradient(circle at 28% 24%, #5ec8e8 0%, #16546b 38%, #071e2b 76%, #040f17 100%)",
        swatchColor: "#38b2cc",
        themeColor: "#081b26",
        glass: {
          deep: "#06131c",
          mid: "#0e2838",
          tintRgb: "162 224 248",
          cardRgb: "12 34 47",
          cardDarkRgb: "8 24 35",
          cardAltRgb: "16 44 60",
          rimRgb: "164, 228, 255",
          accent: "#67d4ff",
          accentStrong: "#9be4ff",
          accentRgb: "103, 212, 255",
        },
      },
      {
        id: "v2",
        name: "极光蔚蓝",
        previewGradient:
          "radial-gradient(circle at 28% 24%, #6cb8ff 0%, #154d96 40%, #071e42 76%, #040e21 100%)",
        swatchColor: "#4f9cf9",
        themeColor: "#071836",
        glass: {
          deep: "#051024",
          mid: "#0d2954",
          tintRgb: "148 202 255",
          cardRgb: "11 29 58",
          cardDarkRgb: "7 19 41",
          cardAltRgb: "16 40 78",
          rimRgb: "152, 206, 255",
          accent: "#60a5fa",
          accentStrong: "#93c5fd",
          accentRgb: "96, 165, 250",
        },
      },
      {
        id: "v3",
        name: "午夜暮紫",
        previewGradient:
          "radial-gradient(circle at 28% 24%, #a695f2 0%, #3a2d7d 40%, #16123a 76%, #09081c 100%)",
        swatchColor: "#8b7ae8",
        themeColor: "#0d0b24",
        glass: {
          deep: "#09081a",
          mid: "#1b1642",
          tintRgb: "184 170 255",
          cardRgb: "22 19 52",
          cardDarkRgb: "13 11 36",
          cardAltRgb: "31 26 70",
          rimRgb: "186, 172, 255",
          accent: "#a78bfa",
          accentStrong: "#c4b5fd",
          accentRgb: "167, 139, 250",
        },
      },
    ],
  },
  {
    id: "desert",
    name: "暮光沙海",
    subtitle: "风蚀沙丘与细腻沙纹",
    variants: [
      {
        id: "v1",
        name: "暖金余晖",
        previewGradient:
          "radial-gradient(circle at 72% 22%, #f4be74 0%, #b86228 40%, #4b2110 76%, #1a0c06 100%)",
        swatchColor: "#e69a49",
        themeColor: "#1d0f08",
        glass: {
          deep: "#1a0c06",
          mid: "#431e0f",
          tintRgb: "246 184 104",
          cardRgb: "44 21 12",
          cardDarkRgb: "28 13 7",
          cardAltRgb: "58 28 14",
          rimRgb: "246, 184, 104",
          accent: "#f6b868",
          accentStrong: "#ffd79e",
          accentRgb: "246, 184, 104",
        },
      },
      {
        id: "v2",
        name: "赤红峡谷",
        previewGradient:
          "radial-gradient(circle at 72% 22%, #f5947a 0%, #a83228 40%, #471212 76%, #1c0708 100%)",
        swatchColor: "#e05a47",
        themeColor: "#1f090a",
        glass: {
          deep: "#1a0708",
          mid: "#451414",
          tintRgb: "251 146 124",
          cardRgb: "46 15 16",
          cardDarkRgb: "30 9 11",
          cardAltRgb: "62 20 20",
          rimRgb: "251, 148, 128",
          accent: "#fb8574",
          accentStrong: "#ffb5a8",
          accentRgb: "251, 133, 116",
        },
      },
      {
        id: "v3",
        name: "月夜银沙",
        previewGradient:
          "radial-gradient(circle at 72% 22%, #b8d0ee 0%, #425a7a 40%, #1a2438 76%, #0b101c 100%)",
        swatchColor: "#89aed8",
        themeColor: "#0e1524",
        glass: {
          deep: "#0b101c",
          mid: "#1e2c42",
          tintRgb: "168 198 236",
          cardRgb: "19 28 44",
          cardDarkRgb: "12 18 30",
          cardAltRgb: "27 39 58",
          rimRgb: "172, 202, 240",
          accent: "#93c5fd",
          accentStrong: "#bfdbfe",
          accentRgb: "147, 197, 253",
        },
      },
    ],
  },
  {
    id: "aurora",
    name: "极光冰原",
    subtitle: "流动光幕与星夜冰面",
    variants: [
      {
        id: "v1",
        name: "翡翠极光",
        previewGradient:
          "linear-gradient(145deg, #06101f 0%, #0e3854 36%, #28d3a1 68%, #6758d8 100%)",
        swatchColor: "#2dd4a8",
        themeColor: "#071422",
        glass: {
          deep: "#06101f",
          mid: "#10324a",
          tintRgb: "94 234 212",
          cardRgb: "10 32 46",
          cardDarkRgb: "8 20 38",
          cardAltRgb: "16 44 58",
          rimRgb: "94, 234, 212",
          accent: "#5eead4",
          accentStrong: "#99f6e4",
          accentRgb: "94, 234, 212",
        },
      },
      {
        id: "v2",
        name: "绯紫磁暴",
        previewGradient:
          "linear-gradient(145deg, #10071f 0%, #3c1454 36%, #d946ef 68%, #fb7185 100%)",
        swatchColor: "#d946ef",
        themeColor: "#140924",
        glass: {
          deep: "#10071f",
          mid: "#331247",
          tintRgb: "232 121 249",
          cardRgb: "34 14 48",
          cardDarkRgb: "21 9 33",
          cardAltRgb: "48 18 64",
          rimRgb: "238, 134, 252",
          accent: "#e879f9",
          accentStrong: "#f5d0fe",
          accentRgb: "232, 121, 249",
        },
      },
      {
        id: "v3",
        name: "冰川幽蓝",
        previewGradient:
          "linear-gradient(145deg, #050f20 0%, #0d2f5e 38%, #38bdf8 72%, #bae6fd 100%)",
        swatchColor: "#38bdf8",
        themeColor: "#061428",
        glass: {
          deep: "#050f20",
          mid: "#0e2d54",
          tintRgb: "125 211 252",
          cardRgb: "10 28 52",
          cardDarkRgb: "6 18 36",
          cardAltRgb: "15 39 70",
          rimRgb: "125, 211, 252",
          accent: "#38bdf8",
          accentStrong: "#bae6fd",
          accentRgb: "56, 189, 248",
        },
      },
    ],
  },
  {
    id: "forest",
    name: "幽林薄雾",
    subtitle: "林间光束与流动雾霭",
    variants: [
      {
        id: "v1",
        name: "翡翠晨露",
        previewGradient:
          "radial-gradient(circle at 32% 24%, #82d9a0 0%, #245c40 42%, #0e291c 78%, #06120c 100%)",
        swatchColor: "#4ade80",
        themeColor: "#081710",
        glass: {
          deep: "#06120c",
          mid: "#133324",
          tintRgb: "110 231 183",
          cardRgb: "12 36 25",
          cardDarkRgb: "8 24 16",
          cardAltRgb: "18 48 33",
          rimRgb: "110, 231, 183",
          accent: "#6ee7b7",
          accentStrong: "#a7f3d0",
          accentRgb: "110, 231, 183",
        },
      },
      {
        id: "v2",
        name: "红枫秋林",
        previewGradient:
          "radial-gradient(circle at 32% 24%, #f7b267 0%, #9c3d1e 42%, #3b160e 78%, #170806 100%)",
        swatchColor: "#f08543",
        themeColor: "#1b0b08",
        glass: {
          deep: "#170806",
          mid: "#3d1810",
          tintRgb: "251 168 108",
          cardRgb: "42 18 12",
          cardDarkRgb: "27 11 8",
          cardAltRgb: "56 24 16",
          rimRgb: "251, 168, 108",
          accent: "#fb923c",
          accentStrong: "#fed7aa",
          accentRgb: "251, 146, 60",
        },
      },
      {
        id: "v3",
        name: "蓝雾松影",
        previewGradient:
          "radial-gradient(circle at 32% 24%, #88d0e4 0%, #1e4b5c 42%, #0d232e 78%, #061117 100%)",
        swatchColor: "#5eb8d4",
        themeColor: "#081720",
        glass: {
          deep: "#061117",
          mid: "#14313d",
          tintRgb: "125 211 252",
          cardRgb: "13 32 42",
          cardDarkRgb: "8 22 30",
          cardAltRgb: "19 44 56",
          rimRgb: "136, 212, 236",
          accent: "#7dd3fc",
          accentStrong: "#bae6fd",
          accentRgb: "125, 211, 252",
        },
      },
    ],
  },
  {
    id: "sunset",
    name: "晚霞云海",
    subtitle: "翻涌云层与天际余晖",
    variants: [
      {
        id: "v1",
        name: "绯红暮紫",
        previewGradient:
          "linear-gradient(150deg, #1b0f2e 0%, #5a224d 38%, #c95264 70%, #f5a976 100%)",
        swatchColor: "#e86a7a",
        themeColor: "#1a0e26",
        glass: {
          deep: "#1a0e26",
          mid: "#4e2046",
          tintRgb: "253 164 175",
          cardRgb: "44 19 46",
          cardDarkRgb: "27 12 34",
          cardAltRgb: "58 24 52",
          rimRgb: "253, 164, 175",
          accent: "#fda4af",
          accentStrong: "#fecdd3",
          accentRgb: "253, 164, 175",
        },
      },
      {
        id: "v2",
        name: "琥珀熔金",
        previewGradient:
          "linear-gradient(150deg, #1c100c 0%, #5c2816 38%, #c96a22 70%, #fcd34d 100%)",
        swatchColor: "#f59e0b",
        themeColor: "#1f120b",
        glass: {
          deep: "#1c100c",
          mid: "#4a2212",
          tintRgb: "252 211 77",
          cardRgb: "46 24 14",
          cardDarkRgb: "30 15 9",
          cardAltRgb: "62 32 18",
          rimRgb: "252, 206, 98",
          accent: "#fbbf24",
          accentStrong: "#fde68a",
          accentRgb: "251, 191, 36",
        },
      },
      {
        id: "v3",
        name: "粉蓝樱霞",
        previewGradient:
          "linear-gradient(150deg, #14193b 0%, #3f367a 38%, #a66cc2 70%, #fbcfe8 100%)",
        swatchColor: "#d896e8",
        themeColor: "#161938",
        glass: {
          deep: "#14193b",
          mid: "#362e66",
          tintRgb: "240 171 252",
          cardRgb: "32 27 64",
          cardDarkRgb: "20 18 46",
          cardAltRgb: "46 36 82",
          rimRgb: "242, 182, 252",
          accent: "#f0abfc",
          accentStrong: "#f5d0fe",
          accentRgb: "240, 171, 252",
        },
      },
    ],
  },
  {
    id: "cosmos",
    name: "午夜星云",
    subtitle: "深空星尘与璀璨星海",
    variants: [
      {
        id: "v1",
        name: "靛紫深空",
        previewGradient:
          "radial-gradient(circle at 65% 30%, #9b7bf7 0%, #3d2478 40%, #150e36 76%, #070614 100%)",
        swatchColor: "#8b5cf6",
        themeColor: "#09071a",
        glass: {
          deep: "#070614",
          mid: "#231854",
          tintRgb: "167 139 250",
          cardRgb: "24 18 54",
          cardDarkRgb: "14 11 36",
          cardAltRgb: "34 24 72",
          rimRgb: "167, 139, 250",
          accent: "#a78bfa",
          accentStrong: "#c4b5fd",
          accentRgb: "167, 139, 250",
        },
      },
      {
        id: "v2",
        name: "玫瑰星尘",
        previewGradient:
          "radial-gradient(circle at 65% 30%, #f472b6 0%, #7a1f52 40%, #2a0b24 76%, #0f050e 100%)",
        swatchColor: "#ec4899",
        themeColor: "#160714",
        glass: {
          deep: "#0f050e",
          mid: "#3d1230",
          tintRgb: "244 114 182",
          cardRgb: "42 14 34",
          cardDarkRgb: "26 9 22",
          cardAltRgb: "58 19 46",
          rimRgb: "244, 132, 192",
          accent: "#f472b6",
          accentStrong: "#fbcfe8",
          accentRgb: "244, 114, 182",
        },
      },
      {
        id: "v3",
        name: "青碧星海",
        previewGradient:
          "radial-gradient(circle at 65% 30%, #2dd4bf 0%, #114b5f 40%, #071e2b 76%, #030b12 100%)",
        swatchColor: "#14b8a6",
        themeColor: "#05141e",
        glass: {
          deep: "#030b12",
          mid: "#0c3140",
          tintRgb: "45 212 191",
          cardRgb: "10 32 42",
          cardDarkRgb: "6 20 28",
          cardAltRgb: "14 44 56",
          rimRgb: "74, 222, 206",
          accent: "#2dd4bf",
          accentStrong: "#99f6e4",
          accentRgb: "45, 212, 191",
        },
      },
    ],
  },
] as const;

export const DEFAULT_THEME_VARIANTS: Record<BackdropTheme, BackdropVariant> = {
  ocean: "v1",
  desert: "v1",
  aurora: "v1",
  forest: "v1",
  sunset: "v1",
  cosmos: "v1",
};

export type GlassPresetId = "crystal" | "balanced" | "frosted" | "solid";

export interface GlassPresetValues {
  glassOpacity: number;
  composerOpacity: number;
  chatBubbleOpacity: number;
  sidebarOpacity: number;
  modalOpacity: number;
  controlsOpacity: number;
  backdropDimOpacity: number;
  glassBlur: number;
  glassBorderOpacity: number;
}

export const GLASS_PRESETS: Record<GlassPresetId, GlassPresetValues> = {
  crystal: {
    glassOpacity: 20,
    composerOpacity: 22,
    chatBubbleOpacity: 28,
    sidebarOpacity: 18,
    modalOpacity: 44,
    controlsOpacity: 18,
    backdropDimOpacity: 16,
    glassBlur: 16,
    glassBorderOpacity: 48,
  },
  balanced: {
    glassOpacity: 48,
    composerOpacity: 74,
    chatBubbleOpacity: 88,
    sidebarOpacity: 70,
    modalOpacity: 96,
    controlsOpacity: 44,
    backdropDimOpacity: 60,
    glassBlur: 28,
    glassBorderOpacity: 22,
  },
  frosted: {
    glassOpacity: 72,
    composerOpacity: 74,
    chatBubbleOpacity: 76,
    sidebarOpacity: 70,
    modalOpacity: 84,
    controlsOpacity: 68,
    backdropDimOpacity: 42,
    glassBlur: 38,
    glassBorderOpacity: 68,
  },
  solid: {
    glassOpacity: 92,
    composerOpacity: 92,
    chatBubbleOpacity: 94,
    sidebarOpacity: 90,
    modalOpacity: 96,
    controlsOpacity: 88,
    backdropDimOpacity: 60,
    glassBlur: 44,
    glassBorderOpacity: 80,
  },
};

export function isBackdropTheme(value: unknown): value is BackdropTheme {
  return (
    value === "ocean" ||
    value === "desert" ||
    value === "aurora" ||
    value === "forest" ||
    value === "sunset" ||
    value === "cosmos"
  );
}

export function isBackdropVariant(value: unknown): value is BackdropVariant {
  return value === "v1" || value === "v2" || value === "v3";
}

export function isColorSchemeMode(value: unknown): value is ColorSchemeMode {
  return (
    value === "system" ||
    value === "light" ||
    value === "dark" ||
    value === "midnight"
  );
}

export function isFontScale(value: unknown): value is FontScale {
  return value === "compact" || value === "default" || value === "large";
}

function isRetrievalMode(value: unknown): value is RetrievalMode {
  return (
    value === "bm25" ||
    value === "dense" ||
    value === "hybrid" ||
    value === "hyde"
  );
}

export function getBackdropThemeMeta(theme: BackdropTheme): BackdropThemeMeta {
  return BACKDROP_THEMES.find((item) => item.id === theme) ?? BACKDROP_THEMES[0];
}

export function getBackdropVariantMeta(
  theme: BackdropTheme,
  variant: BackdropVariant,
): BackdropVariantMeta {
  const themeMeta = getBackdropThemeMeta(theme);
  return themeMeta.variants.find((item) => item.id === variant) ?? themeMeta.variants[0];
}

export interface AppearanceSettings {
  /** 全局玻璃不透明度基准（0–100，默认 48） */
  glassOpacity: number;
  /** 对话输入框不透明度（0–100，默认 74） */
  composerOpacity: number;
  /** 对话消息气泡不透明度（0–100，默认 88）：AI 回答卡与用户气泡 */
  chatBubbleOpacity: number;
  /** 左侧边栏不透明度（0–100，默认 70） */
  sidebarOpacity: number;
  /** 弹窗、滑出抽屉与浮层菜单不透明度（10–100，默认 96） */
  modalOpacity: number;
  /** 顶栏与悬浮胶囊控件不透明度（0–100，默认 44） */
  controlsOpacity: number;
  /** 动态背景压暗与弹窗遮罩深度（0–85，默认 60） */
  backdropDimOpacity: number;
  /** 毛玻璃模糊半径（px，0–48，默认 28） */
  glassBlur: number;
  /** 玻璃亮边与边框强度（0–100，默认 22） */
  glassBorderOpacity: number;
  /** 动态背景流速（0–200%，默认 25%） */
  oceanSpeed: number;
  /** 当前动态背景主题 */
  backdropTheme: BackdropTheme;
  /** 每个主题各自记住的配色方案 */
  backdropVariants: Record<BackdropTheme, BackdropVariant>;
  /** 玻璃边缘折射与指针高光 */
  refractionEnabled: boolean;
  /** 系统黑白外观模式 */
  colorScheme: ColorSchemeMode;
  /** 界面语言 */
  language: AppLanguage;
  /** 全局字号缩放 */
  fontScale: FontScale;
  /** 默认检索模式 */
  defaultRetrievalMode: RetrievalMode;
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  ...GLASS_PRESETS.balanced,
  oceanSpeed: 25,
  backdropTheme: "ocean",
  backdropVariants: { ...DEFAULT_THEME_VARIANTS },
  refractionEnabled: true,
  colorScheme: "dark",
  language: "zh-CN",
  fontScale: "default",
  defaultRetrievalMode: "hybrid",
};

export function getActiveBackdropVariant(settings: AppearanceSettings): BackdropVariant {
  return settings.backdropVariants[settings.backdropTheme] ?? "v1";
}

/** 拖动全局玻璃不透明度滑块时，联动生成各分区协调的不透明度补丁 */
export function buildSyncedOpacityPatch(globalOpacity: number): Partial<AppearanceSettings> {
  const base = clamp(globalOpacity, 0, 100, DEFAULT_APPEARANCE.glassOpacity);
  // 以均衡预设为锚点，避免轻微拖动时各分区的不透明度突然跳变。
  const preset = GLASS_PRESETS.balanced;
  function scale(value: number, min = 0) {
    const ratio = base / preset.glassOpacity;
    return Math.round(base <= preset.glassOpacity
      ? min + (value - min) * ratio
      : value + (100 - value) * (base - preset.glassOpacity) / (100 - preset.glassOpacity));
  }
  return {
    glassOpacity: base,
    composerOpacity: scale(preset.composerOpacity),
    chatBubbleOpacity: scale(preset.chatBubbleOpacity),
    sidebarOpacity: scale(preset.sidebarOpacity),
    modalOpacity: scale(preset.modalOpacity, 10),
    controlsOpacity: scale(preset.controlsOpacity),
  };
}

export function resolveColorScheme(_mode: ColorSchemeMode): ResolvedColorScheme {
  return "dark";
}

const STORAGE_KEY = "doc-rag:appearance:v1";

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function loadAppearance(): AppearanceSettings {
  if (typeof window === "undefined") return DEFAULT_APPEARANCE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_APPEARANCE;
    const parsed = JSON.parse(raw) as Partial<AppearanceSettings> & {
      oceanPalette?: unknown;
      version?: number;
    };

    // 只迁移完整的旧默认外观。用户自行调过任一数值时保留整套参数。
    if (
      !parsed.version &&
      parsed.glassOpacity === 48 && parsed.composerOpacity === 50 &&
      parsed.chatBubbleOpacity === 54 && parsed.sidebarOpacity === 46 &&
      parsed.modalOpacity === 68 && parsed.controlsOpacity === 44 &&
      parsed.backdropDimOpacity === 28 && parsed.glassBlur === 28 &&
      parsed.glassBorderOpacity === 56 && parsed.oceanSpeed === 100
    ) {
      Object.assign(parsed, GLASS_PRESETS.balanced, { oceanSpeed: DEFAULT_APPEARANCE.oceanSpeed });
    }

    const backdropVariants: Record<BackdropTheme, BackdropVariant> = {
      ...DEFAULT_THEME_VARIANTS,
    };
    if (parsed.backdropVariants && typeof parsed.backdropVariants === "object") {
      for (const theme of BACKDROP_THEMES) {
        const candidate = (parsed.backdropVariants as Record<string, unknown>)[theme.id];
        if (isBackdropVariant(candidate)) {
          backdropVariants[theme.id] = candidate;
        }
      }
    }

    let backdropTheme: BackdropTheme = "ocean";
    if (isBackdropTheme(parsed.backdropTheme)) {
      backdropTheme = parsed.backdropTheme;
    } else if (parsed.oceanPalette === "azure") {
      backdropTheme = "ocean";
      backdropVariants.ocean = "v2";
    } else if (parsed.oceanPalette === "midnight") {
      backdropTheme = "ocean";
      backdropVariants.ocean = "v3";
    }

    const baseGlass = clamp(
      Number(parsed.glassOpacity),
      0,
      100,
      DEFAULT_APPEARANCE.glassOpacity,
    );
    const syncedFallback = buildSyncedOpacityPatch(baseGlass);

    return {
      glassOpacity: baseGlass,
      composerOpacity: clamp(
        Number(parsed.composerOpacity),
        0,
        100,
        syncedFallback.composerOpacity ?? DEFAULT_APPEARANCE.composerOpacity,
      ),
      chatBubbleOpacity: clamp(
        Number(parsed.chatBubbleOpacity),
        0,
        100,
        syncedFallback.chatBubbleOpacity ?? DEFAULT_APPEARANCE.chatBubbleOpacity,
      ),
      sidebarOpacity: clamp(
        Number(parsed.sidebarOpacity),
        0,
        100,
        syncedFallback.sidebarOpacity ?? DEFAULT_APPEARANCE.sidebarOpacity,
      ),
      modalOpacity: clamp(
        Number(parsed.modalOpacity),
        10,
        100,
        syncedFallback.modalOpacity ?? DEFAULT_APPEARANCE.modalOpacity,
      ),
      controlsOpacity: clamp(
        Number(parsed.controlsOpacity),
        0,
        100,
        syncedFallback.controlsOpacity ?? DEFAULT_APPEARANCE.controlsOpacity,
      ),
      backdropDimOpacity: clamp(
        Number(parsed.backdropDimOpacity),
        0,
        85,
        DEFAULT_APPEARANCE.backdropDimOpacity,
      ),
      glassBlur: clamp(Number(parsed.glassBlur), 0, 48, DEFAULT_APPEARANCE.glassBlur),
      glassBorderOpacity: clamp(
        Number(parsed.glassBorderOpacity),
        0,
        100,
        DEFAULT_APPEARANCE.glassBorderOpacity,
      ),
      oceanSpeed: clamp(Number(parsed.oceanSpeed), 0, 200, DEFAULT_APPEARANCE.oceanSpeed),
      backdropTheme,
      backdropVariants,
      refractionEnabled:
        typeof parsed.refractionEnabled === "boolean"
          ? parsed.refractionEnabled
          : DEFAULT_APPEARANCE.refractionEnabled,
      colorScheme: DEFAULT_APPEARANCE.colorScheme,
      language: isAppLanguage(parsed.language)
        ? parsed.language
        : DEFAULT_APPEARANCE.language,
      fontScale: isFontScale(parsed.fontScale)
        ? parsed.fontScale
        : DEFAULT_APPEARANCE.fontScale,
      defaultRetrievalMode: isRetrievalMode(parsed.defaultRetrievalMode)
        ? parsed.defaultRetrievalMode
        : DEFAULT_APPEARANCE.defaultRetrievalMode,
    };
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

export function saveAppearance(settings: AppearanceSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...settings, version: 2 }));
  } catch {
    // 忽略存储不可用。
  }
}

export function applyAppearanceToDocument(settings: AppearanceSettings): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const resolvedScheme = resolveColorScheme(settings.colorScheme);
  const isLight = resolvedScheme === "light";
  const isMidnight = resolvedScheme === "midnight";

  root.dataset.colorScheme = resolvedScheme;
  root.dataset.fontScale = settings.fontScale;
  root.dataset.refraction = settings.refractionEnabled ? "on" : "off";
  root.lang = settings.language;

  const activeVariant = getActiveBackdropVariant(settings);
  const variantMeta = getBackdropVariantMeta(settings.backdropTheme, activeVariant);
  const g = variantMeta.glass;

  root.dataset.backdropTheme = settings.backdropTheme;
  root.dataset.backdropVariant = activeVariant;

  // 各区域 0–1 系数
  const globalF = settings.glassOpacity / 100;
  const composerF = settings.composerOpacity / 100;
  const bubbleF = settings.chatBubbleOpacity / 100;
  const sidebarF = settings.sidebarOpacity / 100;
  const modalF = settings.modalOpacity / 100;
  const controlsF = settings.controlsOpacity / 100;
  const dimF = settings.backdropDimOpacity / 100;
  const borderF = settings.glassBorderOpacity / 100;

  // 通用 alpha 令牌（保持向后兼容）
  const surfaceAlpha = 0.02 + globalF * 0.34;
  const controlsAlpha = 0.02 + controlsF * 0.72;
  const innerCardAlpha = isLight
    ? 0.25 + modalF * 0.55
    : 0.03 + modalF * 0.12;

  root.style.setProperty("--glass-surface-alpha", surfaceAlpha.toFixed(3));
  root.style.setProperty("--glass-card-alpha", bubbleF.toFixed(3));
  root.style.setProperty("--glass-modal-alpha", modalF.toFixed(3));
  root.style.setProperty("--glass-sidebar-alpha", sidebarF.toFixed(3));
  root.style.setProperty("--glass-composer-alpha", composerF.toFixed(3));
  root.style.setProperty("--glass-controls-alpha", controlsAlpha.toFixed(3));
  root.style.setProperty("--glass-bubble-alpha", bubbleF.toFixed(3));
  root.style.setProperty("--glass-user-bubble-alpha", bubbleF.toFixed(3));

  // 模糊半径（支持 0px 纯透水晶）
  const blurPx = settings.glassBlur;
  const blurDeepPx = blurPx === 0 ? 0 : Math.min(54, blurPx + 6);
  root.style.setProperty("--glass-blur-px", `${blurPx}px`);
  root.style.setProperty("--glass-blur-deep-px", `${blurDeepPx}px`);

  // 背景压暗与遮罩深度
  const vignetteEdge = dimF;
  const vignetteCenter = Math.min(1, dimF * 1.55);
  const scrimAlpha = Math.min(0.88, 0.12 + dimF * 0.78);
  root.style.setProperty("--backdrop-vignette-center", vignetteCenter.toFixed(3));
  root.style.setProperty("--backdrop-vignette-edge", vignetteEdge.toFixed(3));
  root.style.setProperty("--glass-scrim-alpha", scrimAlpha.toFixed(3));

  // 亮边与边框强度
  const rimTop = (0.08 + borderF * 0.62).toFixed(3);
  const rimBottom = (0.04 + borderF * 0.34).toFixed(3);
  const borderAlpha = (0.04 + borderF * 0.24).toFixed(3);
  const borderStrongAlpha = (0.08 + borderF * 0.34).toFixed(3);

  // 根据深浅/极黑模式选择玻璃基色
  const cardRgb = isLight ? "248 252 255" : isMidnight ? "10 12 16" : g.cardRgb;
  const cardDarkRgb = isLight ? "236 244 252" : isMidnight ? "5 7 10" : g.cardDarkRgb;
  const cardAltRgb = isLight ? "242 248 255" : isMidnight ? "16 18 24" : g.cardAltRgb;
  const hiRgb = isLight ? "255 255 255" : "255 255 255";

  root.style.setProperty("--ocean-deep", isMidnight ? "#030407" : isLight ? "#dbe9f4" : g.deep);
  root.style.setProperty("--ocean-mid", isMidnight ? "#0b0e14" : isLight ? "#c8dff0" : g.mid);

  // 1) 通用玻璃表面 (--glass-bg)
  root.style.setProperty(
    "--glass-bg",
    isLight
      ? `linear-gradient(135deg, rgb(255 255 255 / ${(0.22 + controlsF * 0.62).toFixed(3)}) 0%, rgb(240 247 254 / ${(0.14 + controlsF * 0.56).toFixed(3)}) 100%)`
      : `linear-gradient(135deg, rgb(${hiRgb} / ${(surfaceAlpha * 0.95).toFixed(3)}) 0%, rgb(${cardRgb} / ${(controlsAlpha * 0.85).toFixed(3)}) 52%, rgb(${g.tintRgb} / ${(surfaceAlpha * 0.62).toFixed(3)}) 100%)`,
  );

  // 2) 侧边栏专用玻璃 (--glass-sidebar-bg)
  root.style.setProperty(
    "--glass-sidebar-bg",
    isLight
      ? `linear-gradient(155deg, rgb(255 255 255 / ${(0.2 + sidebarF * 0.72).toFixed(3)}) 0%, rgb(238 246 254 / ${(0.16 + sidebarF * 0.72).toFixed(3)}) 100%)`
      : `linear-gradient(165deg, rgb(${cardRgb} / var(--glass-sidebar-alpha)), rgb(${cardDarkRgb} / var(--glass-sidebar-alpha)))`,
  );

  // 3) 对话输入框专用玻璃 (--glass-composer-bg)
  root.style.setProperty(
    "--glass-composer-bg",
    isLight
      ? `linear-gradient(140deg, rgb(255 255 255 / ${(0.26 + composerF * 0.68).toFixed(3)}) 0%, rgb(241 248 255 / ${(0.2 + composerF * 0.68).toFixed(3)}) 100%)`
      : `linear-gradient(133deg, rgb(${g.tintRgb} / ${(composerF * 0.19).toFixed(3)}), rgb(${g.tintRgb} / ${(composerF * 0.04).toFixed(3)}) 65%, rgb(${g.tintRgb} / ${(composerF * 0.08).toFixed(3)})), rgb(${cardAltRgb} / var(--glass-composer-alpha))`,
  );

  // 4) AI 对话消息气泡 (--glass-assistant-bubble-bg)
  root.style.setProperty(
    "--glass-assistant-bubble-bg",
    isLight
      ? `linear-gradient(145deg, rgb(255 255 255 / ${(0.28 + bubbleF * 0.68).toFixed(3)}) 0%, rgb(242 248 255 / ${(0.24 + bubbleF * 0.68).toFixed(3)}) 100%)`
      : `linear-gradient(145deg, rgb(${cardRgb} / ${bubbleF.toFixed(3)}) 0%, rgb(${cardDarkRgb} / ${bubbleF.toFixed(3)}) 55%, rgb(${cardAltRgb} / ${bubbleF.toFixed(3)}) 100%)`,
  );

  // 5) 用户对话消息气泡 (--glass-user-bubble-bg)
  root.style.setProperty(
    "--glass-user-bubble-bg",
    isLight
      ? `linear-gradient(135deg, rgb(${g.accentRgb.replaceAll(",", "")} / ${(0.18 + bubbleF * 0.34).toFixed(3)}) 0%, rgb(235 245 255 / ${(0.34 + bubbleF * 0.56).toFixed(3)}) 100%)`
      : `linear-gradient(135deg, rgb(${g.tintRgb} / ${(bubbleF * 0.17).toFixed(3)}), rgb(${g.tintRgb} / ${(bubbleF * 0.09).toFixed(3)})), rgb(${cardAltRgb} / var(--glass-user-bubble-alpha))`,
  );

  // 6) 顶栏与悬浮胶囊控件 (--glass-controls-bg)
  root.style.setProperty(
    "--glass-controls-bg",
    isLight
      ? `linear-gradient(135deg, rgb(255 255 255 / ${(0.24 + controlsF * 0.66).toFixed(3)}) 0%, rgb(238 246 254 / ${(0.18 + controlsF * 0.64).toFixed(3)}) 100%)`
      : `linear-gradient(135deg, rgb(${hiRgb} / ${(0.02 + controlsF * 0.18).toFixed(3)}) 0%, rgb(${cardRgb} / ${(controlsAlpha * 0.88).toFixed(3)}) 56%, rgb(${g.tintRgb} / ${(0.015 + controlsF * 0.14).toFixed(3)}) 100%)`,
  );

  // 7) 抽屉与强对比卡片 (--glass-bg-strong)
  root.style.setProperty(
    "--glass-bg-strong",
    `linear-gradient(140deg, rgb(${cardRgb} / ${modalF.toFixed(3)}) 0%, rgb(${cardDarkRgb} / ${modalF.toFixed(3)}) 52%, rgb(${cardAltRgb} / ${modalF.toFixed(3)}) 100%)`,
  );

  // 8) 弹窗与浮层菜单 (--glass-bg-popover)
  root.style.setProperty(
    "--glass-bg-popover",
    `linear-gradient(140deg, rgb(${cardRgb} / ${modalF.toFixed(3)}) 0%, rgb(${cardDarkRgb} / ${modalF.toFixed(3)}) 100%)`,
  );

  // 9) 弹窗/抽屉内部子卡片 (--glass-inner-card-bg)
  root.style.setProperty(
    "--glass-inner-card-bg",
    isLight
      ? `rgba(255, 255, 255, ${innerCardAlpha.toFixed(3)})`
      : `rgba(255, 255, 255, ${innerCardAlpha.toFixed(3)})`,
  );

  // 亮边与边框
  root.style.setProperty(
    "--glass-rim",
    isLight
      ? `inset 1px 1px 0.6px rgba(255, 255, 255, ${Math.min(0.95, 0.3 + borderF * 0.65).toFixed(3)}), inset -1px -1px 0.6px rgba(15, 23, 42, ${(0.03 + borderF * 0.1).toFixed(3)}), inset 0 0 18px rgba(255, 255, 255, ${(0.08 + borderF * 0.18).toFixed(3)})`
      : `inset 1.1px 1.1px 0.6px rgba(255, 255, 255, ${rimTop}), inset -1px -1px 0.6px rgba(${g.rimRgb}, ${rimBottom}), inset 0 0 22px rgba(255, 255, 255, ${(0.01 + borderF * 0.06).toFixed(3)})`,
  );
  root.style.setProperty(
    "--border",
    isLight
      ? `rgba(15, 23, 42, ${(0.06 + borderF * 0.14).toFixed(3)})`
      : `rgba(255, 255, 255, ${borderAlpha})`,
  );
  root.style.setProperty(
    "--border-strong",
    isLight
      ? `rgba(15, 23, 42, ${(0.12 + borderF * 0.18).toFixed(3)})`
      : `rgba(255, 255, 255, ${borderStrongAlpha})`,
  );

  // 主题强调色
  root.style.setProperty("--aqua", g.accent);
  root.style.setProperty("--aqua-strong", g.accentStrong);
  root.style.setProperty("--aqua-soft", `rgba(${g.accentRgb}, ${isLight ? "0.18" : "0.17"})`);
  root.style.setProperty("--aqua-border", `rgba(${g.accentRgb}, ${isLight ? "0.52" : "0.40"})`);
  root.style.setProperty("--focus", `rgba(${g.accentRgb}, 0.74)`);

  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  if (themeColorMeta) {
    themeColorMeta.setAttribute(
      "content",
      isLight ? "#dbe9f4" : isMidnight ? "#030407" : variantMeta.themeColor,
    );
  }
}
