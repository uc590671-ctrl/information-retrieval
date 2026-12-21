/**
 * 液态玻璃动态交互原件：
 * 1. trackGlassGlint：追踪指针位置，在玻璃边缘投射动态焦散高光
 * 2. LiquidDropletNav：物理弹簧驱动的液态玻璃分段导航栏（实时速度耦合拉伸 + 柔光尾迹 + 支持点击与滑动拖拽）
 * 3. LiquidToggle：物理弹簧驱动的液态玻璃水滴开关（按压蓄力拉伸 + 速度形变 + 无缝打断）
 * 4. LiquidSlider：物理弹簧驱动的液态玻璃滑块（凹槽烟熏玻璃轨道 + 流光液柱 + 按压透明折射透镜胶囊）
 * 5. LiquidTabIndicator：侧边栏/标签栏液态玻璃滑动指示器（自适应纵向与横向布局）
 * 6. LiquidGlassOrb：棱镜液态玻璃球体装饰/按钮核心（色散金属亮边 + 内部缓慢流动反光）
 */

"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";

/* ============================================================
   Shared Physics & Motion Utilities
   ============================================================ */

interface SpringState {
  value: number;
  velocity: number;
}

interface SpringConfig {
  stiffness: number;
  damping: number;
  precision?: number;
}

/**
 * 亚步长半隐式欧拉阻尼弹簧积分器：
 * - 以 <= 4ms 子步长积分，在 60Hz / 120Hz / 144Hz 屏幕上表现完全一致
 * - 返回 true 表示已收敛静止，可自动停止 rAF 循环（静止零开销）
 */
function stepSpring(
  state: SpringState,
  target: number,
  dtSeconds: number,
  config: SpringConfig,
): boolean {
  const precision = config.precision ?? 0.0004;
  const clampedDt = Math.min(Math.max(dtSeconds, 0), 0.04);
  if (clampedDt === 0) {
    return (
      Math.abs(target - state.value) < precision &&
      Math.abs(state.velocity) < precision
    );
  }

  const steps = Math.max(1, Math.ceil(clampedDt / 0.004));
  const h = clampedDt / steps;

  let x = state.value;
  let v = state.velocity;
  for (let i = 0; i < steps; i++) {
    const accel = (target - x) * config.stiffness - v * config.damping;
    v += accel * h;
    x += v * h;
  }

  if (Math.abs(target - x) < precision && Math.abs(v) < precision) {
    state.value = target;
    state.velocity = 0;
    return true;
  }

  state.value = x;
  state.velocity = v;
  return false;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 越界时施加温和的橡皮筋阻尼 */
function rubberBand(value: number, min: number, max: number, factor = 0.24): number {
  if (value < min) {
    const over = min - value;
    return min - (over * factor) / (1 + over * 0.85);
  }
  if (value > max) {
    const over = value - max;
    return max + (over * factor) / (1 + over * 0.85);
  }
  return value;
}

export function trackGlassGlint(event: PointerEvent<HTMLElement>) {
  const rect = event.currentTarget.getBoundingClientRect();
  event.currentTarget.style.setProperty("--gx", `${event.clientX - rect.left}px`);
  event.currentTarget.style.setProperty("--gy", `${event.clientY - rect.top}px`);
}

/* ============================================================
   1. LiquidDropletNav — 液态玻璃分段控制器
   ============================================================ */

export interface LiquidNavOption<T extends string> {
  value: T;
  label: string;
  title?: string;
  icon?: ReactNode;
}

const NAV_LEAD_SPRING: SpringConfig = {
  stiffness: 280,
  damping: 26.8,
  precision: 0.00035,
};

const NAV_DRAG_SPRING: SpringConfig = {
  stiffness: 520,
  damping: 35,
  precision: 0.00035,
};

const NAV_WAKE_SPRING: SpringConfig = {
  stiffness: 210,
  damping: 25.8,
  precision: 0.0004,
};

const NAV_PRESS_SPRING: SpringConfig = {
  stiffness: 460,
  damping: 31,
  precision: 0.001,
};

export function LiquidDropletNav<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = "",
}: {
  options: ReadonlyArray<LiquidNavOption<T>>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
  className?: string;
}) {
  const count = Math.max(1, options.length);
  const maxIdx = count - 1;
  const activeIdx = Math.max(
    0,
    options.findIndex((item) => item.value === value),
  );

  // 稳定初始样式对象：SSR 与首帧直接对齐 activeIdx，且后续重渲染不会被 React 覆盖 rAF 动画中的 transform
  const [initialCapsuleStyle] = useState<CSSProperties>(() => ({
    transform: `translate3d(${activeIdx * 100}%, 0, 0)`,
  }));
  const [initialWakeStyle] = useState<CSSProperties>(() => ({
    transform: `translate3d(${activeIdx * 100}%, 0, 0) scale(0.94, 0.9)`,
    opacity: 0.42,
  }));

  const navRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const capsuleRef = useRef<HTMLSpanElement | null>(null);
  const specularRef = useRef<HTMLSpanElement | null>(null);
  const wakeRef = useRef<HTMLSpanElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // 物理状态均存放在 ref 中，rAF 直接写入 GPU 合成属性，零 React 逐帧重渲染
  const leadRef = useRef<SpringState>({ value: activeIdx, velocity: 0 });
  const wakeSpringRef = useRef<SpringState>({ value: activeIdx, velocity: 0 });
  const pressRef = useRef<SpringState>({ value: 0, velocity: 0 });
  const targetIdxRef = useRef<number>(activeIdx);
  const pressTargetRef = useRef<number>(0);

  const rafIdRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);
  const suppressClickRef = useRef<boolean>(false);

  const dragRef = useRef<{
    pointerId: number | null;
    startX: number;
    dragging: boolean;
    slot: number;
    lastSlot: number;
    lastTime: number;
    emaVel: number;
  }>({
    pointerId: null,
    startX: 0,
    dragging: false,
    slot: activeIdx,
    lastSlot: activeIdx,
    lastTime: 0,
    emaVel: 0,
  });

  const [dragPreviewIdx, setDragPreviewIdx] = useState<number | null>(null);
  const [isDraggingUi, setIsDraggingUi] = useState(false);

  const applyFrame = useCallback(() => {
    const lead = leadRef.current;
    const wake = wakeSpringRef.current;
    const press = pressRef.current;

    const speed = Math.abs(lead.velocity);
    const vNorm = Math.tanh(speed / 13.5);
    const pressLift = Math.max(0, press.value);

    // 速度耦合体积守恒拉伸 + 按压透镜微抬升
    const stretchX = 1 + vNorm * 0.135 + pressLift * 0.022;
    const stretchY = 1 - vNorm * 0.056 + pressLift * 0.038;

    const capsuleEl = capsuleRef.current;
    if (capsuleEl) {
      capsuleEl.style.transform = `translate3d(${(lead.value * 100).toFixed(3)}%, 0, 0) scale(${stretchX.toFixed(4)}, ${stretchY.toFixed(4)})`;
    }

    const specularEl = specularRef.current;
    if (specularEl) {
      const dirShift = Math.tanh(lead.velocity / 11) * 16;
      const specScaleX = 1 + vNorm * 0.16;
      const specOpacity = Math.min(1, 0.72 + vNorm * 0.24 + pressLift * 0.22);
      specularEl.style.transform = `translate3d(${dirShift.toFixed(2)}%, 0, 0) scaleX(${specScaleX.toFixed(4)})`;
      specularEl.style.opacity = specOpacity.toFixed(3);
    }

    const wakeEl = wakeRef.current;
    if (wakeEl) {
      const lag = Math.abs(lead.value - wake.value);
      const wakeScaleX = 0.94 + Math.min(0.42, lag * 0.72 + vNorm * 0.14 + pressLift * 0.04);
      const wakeScaleY = 0.9 - vNorm * 0.05 + pressLift * 0.04;
      const wakeOpacity = Math.min(0.95, 0.42 + lag * 0.95 + vNorm * 0.22 + pressLift * 0.2);
      wakeEl.style.transform = `translate3d(${(wake.value * 100).toFixed(3)}%, 0, 0) scale(${wakeScaleX.toFixed(4)}, ${wakeScaleY.toFixed(4)})`;
      wakeEl.style.opacity = wakeOpacity.toFixed(3);
    }
  }, []);

  const stopLoop = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const startLoop = useCallback(() => {
    if (typeof window === "undefined") return;
    if (rafIdRef.current !== null) return;
    lastFrameRef.current = performance.now();

    const tick = (now: number) => {
      const dt = (now - lastFrameRef.current) / 1000;
      lastFrameRef.current = now;

      const isDragging = dragRef.current.dragging;
      const target = isDragging ? dragRef.current.slot : targetIdxRef.current;
      const leadCfg = isDragging ? NAV_DRAG_SPRING : NAV_LEAD_SPRING;

      const leadSettled = stepSpring(leadRef.current, target, dt, leadCfg);
      const wakeSettled = stepSpring(wakeSpringRef.current, leadRef.current.value, dt, NAV_WAKE_SPRING);
      const pressSettled = stepSpring(pressRef.current, pressTargetRef.current, dt, NAV_PRESS_SPRING);

      applyFrame();

      if (!isDragging && leadSettled && wakeSettled && pressSettled) {
        rafIdRef.current = null;
        return;
      }

      rafIdRef.current = window.requestAnimationFrame(tick);
    };

    rafIdRef.current = window.requestAnimationFrame(tick);
  }, [applyFrame]);

  // 当选中项变化（或 options 数量变化）时，无缝平滑更新目标位置
  useEffect(() => {
    targetIdxRef.current = activeIdx;
    // 若选项数缩减，防止位置越界
    if (leadRef.current.value > maxIdx) {
      leadRef.current.value = maxIdx;
      leadRef.current.velocity = 0;
    }
    if (wakeSpringRef.current.value > maxIdx) {
      wakeSpringRef.current.value = maxIdx;
      wakeSpringRef.current.velocity = 0;
    }

    if (prefersReducedMotion()) {
      stopLoop();
      leadRef.current.value = activeIdx;
      leadRef.current.velocity = 0;
      wakeSpringRef.current.value = activeIdx;
      wakeSpringRef.current.velocity = 0;
      pressRef.current.value = 0;
      pressRef.current.velocity = 0;
      applyFrame();
      return;
    }

    startLoop();
  }, [activeIdx, maxIdx, applyFrame, startLoop, stopLoop]);

  // 同步挂载与清理
  useLayoutEffect(() => {
    applyFrame();
  }, [applyFrame]);

  useEffect(() => {
    return () => {
      stopLoop();
    };
  }, [stopLoop]);

  function getContinuousSlot(clientX: number): number {
    const track = trackRef.current;
    if (!track) return activeIdx;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return activeIdx;
    const slotWidth = rect.width / count;
    return (clientX - rect.left) / slotWidth - 0.5;
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || count <= 1) return;
    trackGlassGlint(event);

    const rawSlot = getContinuousSlot(event.clientX);
    const pressedIdx = Math.min(maxIdx, Math.max(0, Math.round(rawSlot)));

    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      dragging: false,
      slot: activeIdx,
      lastSlot: rawSlot,
      lastTime: performance.now(),
      emaVel: 0,
    };

    // 按住当前液滴时提供细腻的透镜按压反馈
    if (pressedIdx === activeIdx && !prefersReducedMotion()) {
      pressTargetRef.current = 1;
      startLoop();
    }
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    trackGlassGlint(event);
    const drag = dragRef.current;
    if (drag.pointerId !== event.pointerId) return;

    const dx = Math.abs(event.clientX - drag.startX);
    if (!drag.dragging) {
      if (dx < 6) return;
      drag.dragging = true;
      suppressClickRef.current = true;
      pressTargetRef.current = 1;
      setIsDraggingUi(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // 忽略不支持捕获的场景
      }
    }

    const now = performance.now();
    const rawSlot = getContinuousSlot(event.clientX);
    const bounded = rubberBand(rawSlot, 0, maxIdx, 0.24);
    const dtSec = Math.max(0.004, (now - drag.lastTime) / 1000);
    const instVel = (rawSlot - drag.lastSlot) / dtSec;
    drag.emaVel = drag.emaVel * 0.62 + instVel * 0.38;
    drag.lastSlot = rawSlot;
    drag.lastTime = now;
    drag.slot = bounded;

    const hoverIdx = Math.min(maxIdx, Math.max(0, Math.round(rawSlot)));
    setDragPreviewIdx((prev) => (prev === hoverIdx ? prev : hoverIdx));

    if (prefersReducedMotion()) {
      leadRef.current.value = hoverIdx;
      wakeSpringRef.current.value = hoverIdx;
      applyFrame();
    } else {
      startLoop();
    }
  }

  function finishPointer(event: PointerEvent<HTMLDivElement>, cancelled: boolean) {
    const drag = dragRef.current;
    if (drag.pointerId !== event.pointerId) return;

    const wasDragging = drag.dragging;
    drag.pointerId = null;
    drag.dragging = false;
    pressTargetRef.current = 0;

    if (wasDragging) {
      setIsDraggingUi(false);
      setDragPreviewIdx(null);
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // 忽略
      }

      if (!cancelled) {
        const rawSlot = getContinuousSlot(event.clientX);
        // 结合松手瞬时惯性微预测目标项，轻扫即可自然切换
        const momentumBoost = Math.max(-0.42, Math.min(0.42, drag.emaVel * 0.036));
        const commitIdx = Math.min(maxIdx, Math.max(0, Math.round(rawSlot + momentumBoost)));

        // 无缝承接手势松手速度到弹簧；目标位始终由受控 value 驱动，避免受控拦截时失步
        const clampedReleaseVel = Math.max(-20, Math.min(20, drag.emaVel * 0.72));
        leadRef.current.velocity =
          leadRef.current.velocity * 0.45 + clampedReleaseVel * 0.55;

        const nextOption = options[commitIdx];
        if (nextOption && nextOption.value !== value) {
          onChange(nextOption.value);
        }
      }

      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }

    if (!prefersReducedMotion()) {
      startLoop();
    } else {
      pressRef.current.value = 0;
      applyFrame();
    }
  }

  function handlePointerLeave() {
    if (dragRef.current.dragging) return;
    dragRef.current.pointerId = null;
    if (pressTargetRef.current !== 0) {
      pressTargetRef.current = 0;
      if (!prefersReducedMotion()) {
        startLoop();
      } else {
        pressRef.current.value = 0;
        applyFrame();
      }
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (count <= 1) return;
    let nextIdx: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIdx = (activeIdx + 1) % count;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIdx = (activeIdx - 1 + count) % count;
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = maxIdx;
    }

    if (nextIdx === null) return;
    event.preventDefault();
    const targetOption = options[nextIdx];
    if (targetOption && targetOption.value !== value) {
      onChange(targetOption.value);
    }
    itemRefs.current[nextIdx]?.focus();
  }

  const visualActiveIdx = dragPreviewIdx ?? activeIdx;

  return (
    <div
      ref={navRef}
      className={`liquid-nav ${isDraggingUi ? "is-dragging" : ""} ${className}`.trim()}
      role="radiogroup"
      aria-label={ariaLabel}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishPointer(e, false)}
      onPointerCancel={(e) => finishPointer(e, true)}
      onPointerLeave={handlePointerLeave}
      onKeyDown={handleKeyDown}
      style={
        {
          "--count": count,
        } as CSSProperties
      }
    >
      {/* 液态玻璃运动轨道（纯 GPU 合成层：柔和折射尾迹 + 液态玻璃胶囊 + 动态高光） */}
      <div ref={trackRef} className="liquid-nav__track" aria-hidden="true">
        <span
          ref={wakeRef}
          className="liquid-nav__wake"
          style={initialWakeStyle}
        />
        <span
          ref={capsuleRef}
          className="liquid-nav__capsule"
          style={initialCapsuleStyle}
        >
          <span ref={specularRef} className="liquid-nav__specular" />
        </span>
      </div>

      {options.map((option, index) => {
        const selected = option.value === value;
        const visuallyLit = index === visualActiveIdx;
        return (
          <button
            key={option.value}
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            className={`liquid-nav__item ${visuallyLit ? "is-selected" : ""}`}
            title={option.title}
            onClick={() => {
              if (suppressClickRef.current) return;
              if (option.value !== value) onChange(option.value);
            }}
          >
            {option.icon ? <span className="liquid-nav__icon">{option.icon}</span> : null}
            <span className="liquid-nav__label">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/* ============================================================
   2. LiquidToggle — 液态玻璃水滴开关
   ============================================================ */

const TOGGLE_POS_SPRING: SpringConfig = {
  stiffness: 340,
  damping: 28.5,
  precision: 0.0005,
};

const TOGGLE_PRESS_SPRING: SpringConfig = {
  stiffness: 520,
  damping: 33,
  precision: 0.001,
};

const TOGGLE_TRAVEL_PX = 22;

export function LiquidToggle({
  checked,
  onChange,
  title,
  description,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  description?: string;
  disabled?: boolean;
}) {
  const initialPos = checked ? 1 : 0;

  const [initialDropStyle] = useState<CSSProperties>(() => ({
    transform: `translate3d(${initialPos * TOGGLE_TRAVEL_PX}px, 0, 0)`,
  }));
  const [initialFillStyle] = useState<CSSProperties>(() => ({
    opacity: initialPos,
  }));

  const dropRef = useRef<HTMLSpanElement | null>(null);
  const shineRef = useRef<HTMLSpanElement | null>(null);
  const fillRef = useRef<HTMLSpanElement | null>(null);

  const posRef = useRef<SpringState>({ value: initialPos, velocity: 0 });
  const pressRef = useRef<SpringState>({ value: 0, velocity: 0 });
  const targetPosRef = useRef<number>(initialPos);
  const pressTargetRef = useRef<number>(0);

  const rafIdRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);

  const applyFrame = useCallback(() => {
    const pos = posRef.current;
    const press = pressRef.current;

    const p = pos.value;
    const pClamped = Math.min(1, Math.max(0, p));
    const vNorm = Math.tanh(Math.abs(pos.velocity) / 9.5);
    const pressAmt = Math.max(0, press.value);

    // 按压时沿前进方向锚定拉伸，释放后平滑交接给速度拉伸，完全无跳变
    const pressStretch = pressAmt * 0.2;
    const anchorBias = (0.5 - pClamped) * 2;
    const pressOffsetPx = anchorBias * pressStretch * 11;

    const scaleX = 1 + Math.max(pressStretch, vNorm * 0.24);
    const scaleY = 1 - vNorm * 0.1 - pressAmt * 0.045;
    const tx = p * TOGGLE_TRAVEL_PX + pressOffsetPx;

    const dropEl = dropRef.current;
    if (dropEl) {
      dropEl.style.transform = `translate3d(${tx.toFixed(2)}px, 0, 0) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`;
    }

    const shineEl = shineRef.current;
    if (shineEl) {
      const shiftX = Math.tanh(pos.velocity / 8) * 2.4;
      shineEl.style.transform = `translate3d(${shiftX.toFixed(2)}px, 0, 0) rotate(-24deg)`;
    }

    const fillEl = fillRef.current;
    if (fillEl) {
      fillEl.style.opacity = pClamped.toFixed(3);
    }
  }, []);

  const stopLoop = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const startLoop = useCallback(() => {
    if (typeof window === "undefined") return;
    if (rafIdRef.current !== null) return;
    lastFrameRef.current = performance.now();

    const tick = (now: number) => {
      const dt = (now - lastFrameRef.current) / 1000;
      lastFrameRef.current = now;

      const posSettled = stepSpring(posRef.current, targetPosRef.current, dt, TOGGLE_POS_SPRING);
      const pressSettled = stepSpring(
        pressRef.current,
        pressTargetRef.current,
        dt,
        TOGGLE_PRESS_SPRING,
      );

      applyFrame();

      if (posSettled && pressSettled) {
        rafIdRef.current = null;
        return;
      }

      rafIdRef.current = window.requestAnimationFrame(tick);
    };

    rafIdRef.current = window.requestAnimationFrame(tick);
  }, [applyFrame]);

  useEffect(() => {
    const nextTarget = checked ? 1 : 0;
    targetPosRef.current = nextTarget;

    if (prefersReducedMotion()) {
      stopLoop();
      posRef.current.value = nextTarget;
      posRef.current.velocity = 0;
      pressRef.current.value = 0;
      pressRef.current.velocity = 0;
      applyFrame();
      return;
    }

    startLoop();
  }, [checked, applyFrame, startLoop, stopLoop]);

  useLayoutEffect(() => {
    applyFrame();
  }, [applyFrame]);

  useEffect(() => {
    return () => {
      stopLoop();
    };
  }, [stopLoop]);

  function setPressed(pressed: boolean) {
    if (disabled) return;
    pressTargetRef.current = pressed ? 1 : 0;
    if (!prefersReducedMotion()) {
      startLoop();
    }
  }

  return (
    <label
      className={`liquid-switch-row ${disabled ? "is-disabled" : ""}`}
      onPointerDown={(e) => {
        if (e.button === 0) setPressed(true);
      }}
      onPointerUp={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
    >
      <span className="liquid-switch-row__text">
        <span className="liquid-switch-row__title">{title}</span>
        {description ? (
          <span className="liquid-switch-row__desc">{description}</span>
        ) : null}
      </span>
      <input
        type="checkbox"
        role="switch"
        className="sr-only liquid-switch-input"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span
        className={`liquid-toggle ${checked ? "is-on" : ""}`}
        aria-hidden="true"
      >
        <span
          ref={fillRef}
          className="liquid-toggle__fill"
          style={initialFillStyle}
        />
        <span className="liquid-toggle__caustic" />
        <span
          ref={dropRef}
          className="liquid-toggle__drop"
          style={initialDropStyle}
        >
          <span ref={shineRef} className="liquid-toggle__shine" />
        </span>
      </span>
    </label>
  );
}

/* ============================================================
   3. LiquidSlider — 液态玻璃物理弹簧滑块
   ============================================================ */

const SLIDER_POS_SPRING: SpringConfig = {
  stiffness: 460,
  damping: 35,
  precision: 0.0003,
};

const SLIDER_DRAG_SPRING: SpringConfig = {
  stiffness: 880,
  damping: 46,
  precision: 0.0003,
};

const SLIDER_PRESS_SPRING: SpringConfig = {
  stiffness: 520,
  damping: 32,
  precision: 0.001,
};

function clampRatio(value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || max <= min) return 0;
  return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

export function LiquidSlider({
  id,
  value,
  min,
  max,
  step = 1,
  disabled = false,
  ariaLabel,
  className = "",
  onChange,
}: {
  id?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
  onChange: (next: number) => void;
}) {
  const clampedValue = Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : min;
  const targetRatio = clampRatio(clampedValue, min, max);

  const [initialFillStyle] = useState<CSSProperties>(() => ({
    width: `calc(var(--ls-thumb-half) + (100% - var(--ls-thumb-w)) * ${targetRatio})`,
    opacity: targetRatio <= 0.002 ? 0 : 1,
  }));
  const [initialAnchorStyle] = useState<CSSProperties>(() => ({
    left: `${(targetRatio * 100).toFixed(3)}%`,
  }));
  const [initialHaloStyle] = useState<CSSProperties>(() => ({
    width: `calc(var(--ls-thumb-half) + (100% - var(--ls-thumb-w)) * ${targetRatio})`,
    opacity: targetRatio <= 0.002 ? 0 : 1,
  }));

  const fillRef = useRef<HTMLSpanElement | null>(null);
  const haloRef = useRef<HTMLSpanElement | null>(null);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const thumbRef = useRef<HTMLSpanElement | null>(null);
  const specularRef = useRef<HTMLSpanElement | null>(null);

  const posRef = useRef<SpringState>({ value: targetRatio, velocity: 0 });
  const pressRef = useRef<SpringState>({ value: 0, velocity: 0 });
  const targetRatioRef = useRef<number>(targetRatio);
  const pressTargetRef = useRef<number>(0);
  const isDraggingRef = useRef<boolean>(false);

  const rafIdRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);

  const [isActiveUi, setIsActiveUi] = useState(false);

  const applyFrame = useCallback(() => {
    const pos = posRef.current;
    const press = pressRef.current;

    const p = Math.min(1, Math.max(0, pos.value));
    const v = pos.velocity;
    const vNorm = Math.tanh(Math.abs(v) / 6.2);
    const pressAmt = Math.max(0, press.value);

    const widthExpr = `calc(var(--ls-thumb-half) + (100% - var(--ls-thumb-w)) * ${p.toFixed(5)})`;
    // 当值为 0% 时平滑隐去极短端头，避免透明透镜下露出多余液柱
    const fillAlpha = Math.min(1, p / 0.018);

    const fillEl = fillRef.current;
    if (fillEl) {
      fillEl.style.width = widthExpr;
      fillEl.style.opacity = fillAlpha.toFixed(3);
    }

    const haloEl = haloRef.current;
    if (haloEl) {
      haloEl.style.width = widthExpr;
      haloEl.style.opacity = fillAlpha.toFixed(3);
    }

    const anchorEl = anchorRef.current;
    if (anchorEl) {
      anchorEl.style.left = `${(p * 100).toFixed(3)}%`;
    }

    // 按压时膨胀为透明折射透镜，高速滑动时沿运动方向微拉伸
    const sx = 1 + pressAmt * 0.16 + vNorm * 0.14;
    const sy = 1 + pressAmt * 0.12 - vNorm * 0.06;

    const thumbEl = thumbRef.current;
    if (thumbEl) {
      thumbEl.style.transform = `translate3d(-50%, -50%, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
    }

    const specularEl = specularRef.current;
    if (specularEl) {
      const shiftX = Math.tanh(v / 5.2) * 18;
      const specScaleX = 1 + vNorm * 0.12;
      specularEl.style.transform = `translate3d(${shiftX.toFixed(2)}%, 0, 0) scaleX(${specScaleX.toFixed(4)})`;
    }
  }, []);

  const stopLoop = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const startLoop = useCallback(() => {
    if (typeof window === "undefined") return;
    if (rafIdRef.current !== null) return;
    lastFrameRef.current = performance.now();

    const tick = (now: number) => {
      const dt = (now - lastFrameRef.current) / 1000;
      lastFrameRef.current = now;

      const posCfg = isDraggingRef.current ? SLIDER_DRAG_SPRING : SLIDER_POS_SPRING;
      const posSettled = stepSpring(posRef.current, targetRatioRef.current, dt, posCfg);
      const pressSettled = stepSpring(
        pressRef.current,
        pressTargetRef.current,
        dt,
        SLIDER_PRESS_SPRING,
      );

      applyFrame();

      if (!isDraggingRef.current && posSettled && pressSettled) {
        rafIdRef.current = null;
        return;
      }

      rafIdRef.current = window.requestAnimationFrame(tick);
    };

    rafIdRef.current = window.requestAnimationFrame(tick);
  }, [applyFrame]);

  useEffect(() => {
    targetRatioRef.current = targetRatio;
    if (prefersReducedMotion()) {
      stopLoop();
      posRef.current.value = targetRatio;
      posRef.current.velocity = 0;
      pressRef.current.value = 0;
      pressRef.current.velocity = 0;
      applyFrame();
      return;
    }
    startLoop();
  }, [targetRatio, applyFrame, startLoop, stopLoop]);

  useLayoutEffect(() => {
    applyFrame();
  }, [applyFrame]);

  useEffect(() => {
    return () => {
      stopLoop();
    };
  }, [stopLoop]);

  const endPress = useCallback(() => {
    if (!isDraggingRef.current && pressTargetRef.current === 0) return;
    isDraggingRef.current = false;
    pressTargetRef.current = 0;
    setIsActiveUi(false);
    if (prefersReducedMotion()) {
      pressRef.current.value = 0;
      pressRef.current.velocity = 0;
      applyFrame();
    } else {
      startLoop();
    }
  }, [applyFrame, startLoop]);

  // 防止指针拖出控件区域后释放导致按压态残留
  useEffect(() => {
    if (!isActiveUi) return;
    const handleGlobalUp = () => endPress();
    window.addEventListener("pointerup", handleGlobalUp);
    window.addEventListener("pointercancel", handleGlobalUp);
    return () => {
      window.removeEventListener("pointerup", handleGlobalUp);
      window.removeEventListener("pointercancel", handleGlobalUp);
    };
  }, [isActiveUi, endPress]);

  function beginPress(event: PointerEvent<HTMLInputElement>) {
    if (disabled || event.button !== 0) return;
    isDraggingRef.current = true;
    pressTargetRef.current = 1;
    setIsActiveUi(true);
    if (!prefersReducedMotion()) {
      startLoop();
    }
  }

  return (
    <div
      className={`liquid-slider ${isActiveUi ? "is-active" : ""} ${disabled ? "is-disabled" : ""} ${className}`.trim()}
      onPointerMove={trackGlassGlint}
    >
      {/* 轨道下方柔和环境溢光（不受轨道 overflow 裁剪） */}
      <span className="liquid-slider__halo-wrap" aria-hidden="true">
        <span
          ref={haloRef}
          className="liquid-slider__halo"
          style={initialHaloStyle}
        />
      </span>

      {/* 凹槽烟熏玻璃轨道 + 流光液柱 */}
      <span className="liquid-slider__track" aria-hidden="true">
        <span className="liquid-slider__glint" />
        <span
          ref={fillRef}
          className="liquid-slider__fill"
          style={initialFillStyle}
        />
      </span>

      {/* 液态玻璃折射胶囊滑块（严格对齐原生滑块中心行程） */}
      <span className="liquid-slider__rail" aria-hidden="true">
        <span
          ref={anchorRef}
          className="liquid-slider__thumb-anchor"
          style={initialAnchorStyle}
        >
          <span ref={thumbRef} className="liquid-slider__thumb">
            <span ref={specularRef} className="liquid-slider__specular" />
            <span className="liquid-slider__rim-bottom" />
          </span>
        </span>
      </span>

      {/* 原生 range 输入层：保留完整无障碍、键盘方向键与精准指针映射 */}
      <input
        id={id}
        type="range"
        className="liquid-slider__input"
        min={min}
        max={max}
        step={step}
        value={clampedValue}
        disabled={disabled}
        aria-label={ariaLabel}
        onPointerDown={beginPress}
        onPointerUp={endPress}
        onPointerCancel={endPress}
        onBlur={endPress}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </div>
  );
}

/* ============================================================
   4. LiquidTabIndicator — 通用弹簧滑动高亮指示器（纵向/横向自适应）
   ============================================================ */

const TAB_INDICATOR_SPRING: SpringConfig = {
  stiffness: 320,
  damping: 30,
  precision: 0.15,
};

export function LiquidTabIndicator({
  containerRef,
  activeKey,
  visible = true,
  className = "",
}: {
  containerRef: RefObject<HTMLElement | null>;
  activeKey: string;
  visible?: boolean;
  className?: string;
}) {
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const hasMeasuredRef = useRef(false);
  const rafIdRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);

  const springX = useRef<SpringState>({ value: 0, velocity: 0 });
  const springY = useRef<SpringState>({ value: 0, velocity: 0 });
  const springW = useRef<SpringState>({ value: 0, velocity: 0 });
  const springH = useRef<SpringState>({ value: 0, velocity: 0 });
  const targetRect = useRef({ x: 0, y: 0, w: 0, h: 0 });

  const applyRect = useCallback(() => {
    const el = pillRef.current;
    if (!el) return;
    if (!hasMeasuredRef.current || targetRect.current.w <= 0) {
      el.style.opacity = "0";
      return;
    }

    const vx = springX.current.velocity;
    const vy = springY.current.velocity;
    const sx = 1 + Math.tanh(Math.abs(vx) / 1600) * 0.045 - Math.tanh(Math.abs(vy) / 1600) * 0.014;
    const sy = 1 + Math.tanh(Math.abs(vy) / 1400) * 0.055 - Math.tanh(Math.abs(vx) / 1600) * 0.018;

    el.style.opacity = "1";
    el.style.width = `${springW.current.value.toFixed(2)}px`;
    el.style.height = `${springH.current.value.toFixed(2)}px`;
    el.style.transform = `translate3d(${springX.current.value.toFixed(2)}px, ${springY.current.value.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
  }, []);

  const stopLoop = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const startLoop = useCallback(() => {
    if (typeof window === "undefined") return;
    if (rafIdRef.current !== null) return;
    lastFrameRef.current = performance.now();

    const tick = (now: number) => {
      const dt = (now - lastFrameRef.current) / 1000;
      lastFrameRef.current = now;

      const t = targetRect.current;
      const dx = stepSpring(springX.current, t.x, dt, TAB_INDICATOR_SPRING);
      const dy = stepSpring(springY.current, t.y, dt, TAB_INDICATOR_SPRING);
      const dw = stepSpring(springW.current, t.w, dt, TAB_INDICATOR_SPRING);
      const dh = stepSpring(springH.current, t.h, dt, TAB_INDICATOR_SPRING);

      applyRect();

      if (dx && dy && dw && dh) {
        rafIdRef.current = null;
        return;
      }

      rafIdRef.current = window.requestAnimationFrame(tick);
    };

    rafIdRef.current = window.requestAnimationFrame(tick);
  }, [applyRect]);

  const measure = useCallback(
    (snap: boolean) => {
      const container = containerRef.current;
      if (!container) return;
      const activeEl = container.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!activeEl) return;

      const x = activeEl.offsetLeft;
      const y = activeEl.offsetTop;
      const w = activeEl.offsetWidth;
      const h = activeEl.offsetHeight;
      if (w <= 0 || h <= 0) return;

      targetRect.current = { x, y, w, h };

      if (!hasMeasuredRef.current || snap || prefersReducedMotion()) {
        hasMeasuredRef.current = true;
        stopLoop();
        springX.current = { value: x, velocity: 0 };
        springY.current = { value: y, velocity: 0 };
        springW.current = { value: w, velocity: 0 };
        springH.current = { value: h, velocity: 0 };
        applyRect();
        return;
      }

      startLoop();
    },
    [containerRef, applyRect, startLoop, stopLoop],
  );

  useLayoutEffect(() => {
    if (!visible) {
      hasMeasuredRef.current = false;
      stopLoop();
      return;
    }
    measure(false);
  }, [visible, activeKey, measure, stopLoop]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !visible) return;

    if (typeof ResizeObserver === "undefined") {
      measure(true);
      return;
    }

    const observer = new ResizeObserver(() => {
      measure(true);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [containerRef, visible, measure]);

  useEffect(() => {
    return () => stopLoop();
  }, [stopLoop]);

  return (
    <span
      ref={pillRef}
      className={`liquid-tab-indicator ${className}`.trim()}
      aria-hidden="true"
    />
  );
}

/* ============================================================
   4. LiquidGlassOrb — 棱镜液态玻璃球体装饰/按钮核心
   ============================================================ */

/**
 * 棱镜液态玻璃球体（用于设置按钮等核心入口）：
 * - 多层内部缓慢流动反光（折射暗斑 + 色散彩边 + 弧形高光）
 * - 外圈金属/棱镜高光环缓慢旋转
 * - 中心嵌入流光渐变设置图标
 */
export function LiquidGlassOrb({
  className = "",
  children,
}: {
  className?: string;
  children?: ReactNode;
}) {
  const gradId = useId();
  const glowId = useId();

  return (
    <span className={`glass-orb ${className}`.trim()} aria-hidden="true">
      {/* 内部球体剪切层：深色半透玻璃 + 缓慢流动的折射暗斑与弧形高光 */}
      <span className="glass-orb__core">
        <span className="glass-orb__refract" />
        <span className="glass-orb__sheen" />
        <span className="glass-orb__caustic" />
      </span>

      {/* 外圈棱镜色散金属高光环 */}
      <span className="glass-orb__rim" />

      {/* 凸面玻璃顶层内边缘高光 */}
      <span className="glass-orb__specular" />

      {/* 中心图标（默认使用暖金→纯白→亮蓝渐变流光齿轮） */}
      <span className="glass-orb__icon">
        {children ?? (
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            width="1em"
            height="1em"
            fill="none"
            aria-hidden="true"
            focusable="false"
          >
            <defs>
              <linearGradient id={gradId} x1="18%" y1="8%" x2="82%" y2="92%">
                <stop offset="0%" stopColor="#ffffff" />
                <stop offset="48%" stopColor="#e8f8ff" />
                <stop offset="100%" stopColor="#8ed8ff" />
              </linearGradient>
              <filter id={glowId} x="-35%" y="-35%" width="170%" height="170%">
                <feDropShadow
                  dx="0"
                  dy="1"
                  stdDeviation="1.3"
                  floodColor="#062036"
                  floodOpacity="0.32"
                />
              </filter>
            </defs>
            <g filter={`url(#${glowId})`}>
              <path
                fill={`url(#${gradId})`}
                fillRule="evenodd"
                clipRule="evenodd"
                d="M10.45 2.55a1.65 1.65 0 0 1 3.1 0l.23.95a1.5 1.5 0 0 0 2.08 1.02l.9-.4a1.65 1.65 0 0 1 2.2 2.2l-.4.9a1.5 1.5 0 0 0 1.02 2.08l.95.23a1.65 1.65 0 0 1 0 3.1l-.95.23a1.5 1.5 0 0 0-1.02 2.08l.4.9a1.65 1.65 0 0 1-2.2 2.2l-.9-.4a1.5 1.5 0 0 0-2.08 1.02l-.23.95a1.65 1.65 0 0 1-3.1 0l-.23-.95a1.5 1.5 0 0 0-2.08-1.02l-.9.4a1.65 1.65 0 0 1-2.2-2.2l.4-.9a1.5 1.5 0 0 0-1.02-2.08l-.95-.23a1.65 1.65 0 0 1 0-3.1l.95-.23a1.5 1.5 0 0 0 1.02-2.08l-.4-.9a1.65 1.65 0 0 1 2.2-2.2l.9.4a1.5 1.5 0 0 0 2.08-1.02l.23-.95ZM12 8.75a3.25 3.25 0 1 0 0 6.5 3.25 3.25 0 0 0 0-6.5Z"
              />
            </g>
          </svg>
        )}
      </span>
    </span>
  );
}
