import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSyncedOpacityPatch,
  DEFAULT_APPEARANCE,
  loadAppearance,
  saveAppearance,
} from "@/components/appearance";

const oldDefaults = {
  glassOpacity: 48,
  composerOpacity: 50,
  chatBubbleOpacity: 54,
  sidebarOpacity: 46,
  modalOpacity: 68,
  controlsOpacity: 44,
  backdropDimOpacity: 28,
  glassBlur: 28,
  glassBorderOpacity: 56,
  oceanSpeed: 100,
};

function mockStorage(settings?: object) {
  let raw = settings ? JSON.stringify(settings) : null;
  vi.stubGlobal("window", {
    localStorage: {
      getItem: () => raw,
      setItem: (_key: string, value: string) => { raw = value; },
    },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("工作台外观偏好", () => {
  it("首次进入与恢复默认使用同一套阅读参数", () => {
    mockStorage();
    expect(loadAppearance()).toMatchObject({
      oceanSpeed: 25,
      backdropDimOpacity: 60,
      composerOpacity: 74,
      chatBubbleOpacity: 88,
      sidebarOpacity: 70,
      modalOpacity: 96,
      glassBorderOpacity: 22,
      glassBlur: 28,
    });
    expect(DEFAULT_APPEARANCE).toMatchObject(
      buildSyncedOpacityPatch(DEFAULT_APPEARANCE.glassOpacity),
    );
  });

  it("迁移旧默认外观时保留场景和检索偏好", () => {
    const preferences = { backdropTheme: "forest", defaultRetrievalMode: "dense" };
    mockStorage({ ...oldDefaults, ...preferences });
    expect(loadAppearance()).toEqual({ ...DEFAULT_APPEARANCE, ...preferences });
  });

  it("保留用户微调过的参数，包括以后手动调回的旧参数", () => {
    const custom = { ...oldDefaults, oceanSpeed: 0, sidebarOpacity: 20 };
    mockStorage(custom);
    expect(loadAppearance()).toMatchObject(custom);
    saveAppearance({ ...DEFAULT_APPEARANCE, ...oldDefaults });
    expect(loadAppearance()).toMatchObject(oldDefaults);
  });
});
