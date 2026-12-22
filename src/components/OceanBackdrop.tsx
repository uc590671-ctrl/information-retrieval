/**
 * 多场景多配色 WebGL 程序化动态背景 + 全局液态玻璃 SVG 折射/融球滤镜。
 * - 内置 6 套独立程序化场景（深海 / 沙漠 / 极光 / 森林 / 晚霞 / 星云），每套均提供 3 种精调配色（共 18 种）
 * - 切换主题或配色时均支持平滑渐变过渡，支持实时调节流动速度（0%–200%）与鼠标视差
 * - 支持 prefers-reduced-motion 与 WebGL 不可用时的纯 CSS 动态回退
 */

"use client";

import { useEffect, useRef } from "react";
import {
  DEFAULT_APPEARANCE,
  getBackdropVariantMeta,
  type BackdropTheme,
  type BackdropVariant,
} from "./appearance";

const VERTEX_SHADER = `
attribute vec2 a_pos;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision highp float;
uniform vec2 u_res;
uniform float u_time;
uniform vec2 u_mouse;
uniform float u_theme;
uniform float u_variant;
uniform float u_prevTheme;
uniform float u_prevVariant;
uniform float u_mix;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

vec2 hash2(vec2 p) {
  float n = sin(dot(p, vec2(127.1, 311.7)));
  return fract(vec2(262144.0, 32768.0) * n);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

const mat2 ROT = mat2(0.80, -0.60, 0.60, 0.80);

float fbm(vec2 p, float t) {
  float v = 0.0;
  float amp = 0.52;
  vec2 shift = vec2(t * 0.11, -t * 0.08);
  for (int i = 0; i < 5; i++) {
    v += amp * noise(p + shift);
    p = ROT * p * 2.04 + vec2(1.7, 9.2);
    shift *= -1.18;
    amp *= 0.5;
  }
  return v;
}

float fbmStatic(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    v += amp * noise(p);
    p = ROT * p * 2.03 + vec2(3.1, 7.4);
    amp *= 0.5;
  }
  return v;
}

float ridgedWave(vec2 p, float t) {
  float sum = 0.0;
  float amp = 0.55;
  float freq = 1.0;
  for (int i = 0; i < 4; i++) {
    vec2 dir = (i == 0 || i == 2) ? vec2(1.0, -0.65) : vec2(0.62, 0.78);
    float n = noise(p * freq + dir * t * (0.14 + float(i) * 0.03));
    n = 1.0 - abs(n * 2.0 - 1.0);
    n = pow(n, 2.2);
    sum += n * amp;
    p = ROT * p;
    freq *= 2.12;
    amp *= 0.48;
  }
  return sum;
}

float starLayer(vec2 uv, float scale, float t) {
  vec2 gv = fract(uv * scale) - 0.5;
  vec2 id = floor(uv * scale);
  vec2 rnd = hash2(id);
  vec2 offset = (rnd - 0.5) * 0.68;
  float d = length(gv - offset);
  float twinkle = 0.55 + 0.45 * sin(t * (1.8 + rnd.x * 3.5) + rnd.y * 6.2831);
  float size = 0.02 + rnd.x * 0.038;
  float core = smoothstep(size, 0.0, d);
  float halo = smoothstep(size * 3.8, 0.0, d) * 0.28;
  float mask = step(0.76, rnd.y);
  return (core + halo) * twinkle * mask;
}

/* ---------- 0: 深海暗涌 (Ocean) ---------- */
vec3 renderOcean(vec2 p, vec2 uv, float t, float v) {
  vec2 swellUv = p * 2.55;
  float swell1 = sin(dot(swellUv, vec2(1.35, 1.75)) - t * 0.72 + fbm(swellUv * 0.75, t) * 2.6);
  float swell2 = sin(dot(swellUv * 1.45, vec2(-1.1, 1.6)) - t * 0.54 + fbm(swellUv * 1.1 + 4.2, t) * 2.1);
  float macroSwell = swell1 * 0.58 + swell2 * 0.42;

  vec2 warp = vec2(fbm(p * 3.1, t), fbm(p * 3.1 + vec2(5.2, 1.3), t));
  float ridge = ridgedWave(p * 3.8 + warp * 0.75, t);
  float microRipple = fbm(p * 11.5 + warp * 1.35, t * 1.35);

  float height = macroSwell * 0.34 + ridge * 0.52 + microRipple * 0.18;

  float eps = 0.008;
  float hx = ridgedWave((p + vec2(eps, 0.0)) * 3.8 + warp * 0.75, t);
  float hy = ridgedWave((p + vec2(0.0, eps)) * 3.8 + warp * 0.75, t);
  vec3 normal = normalize(vec3((ridge - hx) * 4.6, (ridge - hy) * 4.6, 1.0));

  vec3 lightDir = normalize(vec3(-0.35, 0.55, 0.76));
  float diff = clamp(dot(normal, lightDir), 0.0, 1.0);
  vec3 viewDir = vec3(0.0, 0.0, 1.0);
  vec3 halfVec = normalize(lightDir + viewDir);
  float spec = pow(clamp(dot(normal, halfVec), 0.0, 1.0), 42.0);
  float fresnel = pow(1.0 - clamp(dot(normal, viewDir), 0.0, 1.0), 3.0);

  // v=0 深海墨青, v=1 极光蔚蓝, v=2 午夜暮紫
  vec3 abyssColor = vec3(0.024, 0.068, 0.098);
  vec3 deepColor  = vec3(0.055, 0.155, 0.212);
  vec3 midColor   = vec3(0.105, 0.258, 0.335);
  vec3 crestColor = vec3(0.245, 0.435, 0.515);
  vec3 foamColor  = vec3(0.790, 0.885, 0.930);

  if (v > 0.5 && v < 1.5) {
    abyssColor = vec3(0.020, 0.055, 0.125);
    deepColor  = vec3(0.045, 0.138, 0.285);
    midColor   = vec3(0.092, 0.255, 0.465);
    crestColor = vec3(0.220, 0.465, 0.680);
    foamColor  = vec3(0.810, 0.910, 0.985);
  } else if (v >= 1.5) {
    abyssColor = vec3(0.035, 0.036, 0.092);
    deepColor  = vec3(0.088, 0.082, 0.205);
    midColor   = vec3(0.165, 0.145, 0.330);
    crestColor = vec3(0.325, 0.295, 0.510);
    foamColor  = vec3(0.845, 0.840, 0.955);
  }

  float hNorm = clamp(height * 0.65 + 0.35, 0.0, 1.0);
  vec3 col = mix(abyssColor, deepColor, smoothstep(0.05, 0.45, hNorm));
  col = mix(col, midColor, smoothstep(0.38, 0.76, hNorm) * (0.55 + 0.45 * diff));
  col = mix(col, crestColor, smoothstep(0.68, 0.94, hNorm) * 0.72);

  float foamMask = smoothstep(0.64, 0.93, ridge) * smoothstep(0.36, 0.74, microRipple);
  float thinVein = smoothstep(0.76, 0.96, ridge) * 0.55;
  col = mix(col, foamColor, clamp(foamMask * 0.78 + thinVein * 0.38, 0.0, 0.85));

  col += foamColor * spec * 0.40;
  col += crestColor * fresnel * 0.26;
  return col;
}

/* ---------- 1: 暮光沙海 (Desert Dunes) ---------- */
float duneHeight(vec2 p, float t) {
  vec2 wind = vec2(t * 0.075, -t * 0.018);
  float warp = fbmStatic(p * 1.35 + wind * 0.55);
  float s1 = sin(p.y * 5.2 + p.x * 1.35 + warp * 2.8 - t * 0.16);
  float d1 = 1.0 - abs(s1);
  d1 = pow(clamp(d1, 0.0, 1.0), 1.45);

  float s2 = sin(p.y * 8.4 - p.x * 1.9 + warp * 2.1 - t * 0.11 + 1.7);
  float d2 = 1.0 - abs(s2);
  d2 = pow(clamp(d2, 0.0, 1.0), 1.7);

  float ripples = sin((p.x * 26.0 + p.y * 12.0) + warp * 5.2 - t * 0.55) * 0.5 + 0.5;
  ripples = smoothstep(0.15, 0.85, ripples) * 0.055;

  return d1 * 0.68 + d2 * 0.28 + ripples;
}

vec3 renderDesert(vec2 p, vec2 uv, float t, float v) {
  float h = duneHeight(p, t);
  float eps = 0.012;
  float hx = duneHeight(p + vec2(eps, 0.0), t);
  float hy = duneHeight(p + vec2(0.0, eps), t);
  vec3 normal = normalize(vec3((h - hx) * 7.2, (h - hy) * 7.2, 1.0));

  vec3 sunDir = normalize(vec3(0.62, 0.56, 0.54));
  float diff = clamp(dot(normal, sunDir), 0.0, 1.0);
  float rim = pow(1.0 - clamp(normal.z, 0.0, 1.0), 2.4);

  // v=0 暖金余晖, v=1 赤红峡谷, v=2 月夜银沙
  vec3 shadowTone = vec3(0.102, 0.046, 0.026);
  vec3 canyonTone = vec3(0.285, 0.125, 0.062);
  vec3 sandTone   = vec3(0.585, 0.305, 0.132);
  vec3 ridgeTone  = vec3(0.845, 0.545, 0.255);
  vec3 crestTone  = vec3(0.965, 0.805, 0.565);
  vec3 glowTone   = vec3(0.950, 0.620, 0.300);
  vec3 hazeTone   = vec3(0.680, 0.420, 0.220);

  if (v > 0.5 && v < 1.5) {
    shadowTone = vec3(0.105, 0.028, 0.032);
    canyonTone = vec3(0.295, 0.078, 0.072);
    sandTone   = vec3(0.585, 0.182, 0.145);
    ridgeTone  = vec3(0.835, 0.365, 0.280);
    crestTone  = vec3(0.965, 0.685, 0.585);
    glowTone   = vec3(0.940, 0.420, 0.320);
    hazeTone   = vec3(0.650, 0.260, 0.220);
  } else if (v >= 1.5) {
    shadowTone = vec3(0.042, 0.058, 0.108);
    canyonTone = vec3(0.105, 0.150, 0.245);
    sandTone   = vec3(0.225, 0.315, 0.445);
    ridgeTone  = vec3(0.455, 0.575, 0.725);
    crestTone  = vec3(0.785, 0.865, 0.955);
    glowTone   = vec3(0.620, 0.780, 0.960);
    hazeTone   = vec3(0.320, 0.440, 0.590);
  }

  vec3 col = mix(shadowTone, canyonTone, smoothstep(0.08, 0.52, h));
  col = mix(col, sandTone, smoothstep(0.24, 0.78, diff) * (0.45 + 0.55 * h));
  col = mix(col, ridgeTone, smoothstep(0.58, 0.92, diff * 0.72 + h * 0.42));
  col = mix(col, crestTone, smoothstep(0.76, 0.98, h) * smoothstep(0.45, 0.95, diff) * 0.78);

  vec2 sunPos = vec2(0.76, 0.82);
  float sunGlow = exp(-length((uv - sunPos) * vec2(1.3, 1.0)) * 2.6);
  float dustHaze = fbm(p * 2.4 + vec2(-t * 0.22, t * 0.04), t * 0.6);
  col += glowTone * sunGlow * 0.28;
  col = mix(col, hazeTone, smoothstep(0.42, 0.88, dustHaze) * 0.14);
  col += ridgeTone * rim * 0.16;
  return col;
}

/* ---------- 2: 极光冰原 (Polar Aurora) ---------- */
vec3 renderAurora(vec2 p, vec2 uv, float t, float v) {
  // v=0 翡翠极光, v=1 绯紫磁暴, v=2 冰川幽蓝
  vec3 skyBottom = vec3(0.032, 0.095, 0.155);
  vec3 skyTop    = vec3(0.015, 0.032, 0.075);
  vec3 lowTone   = vec3(0.110, 0.840, 0.620);
  vec3 midTone   = vec3(0.180, 0.680, 0.880);
  vec3 highTone  = vec3(0.480, 0.300, 0.820);
  vec3 iceBase   = vec3(0.040, 0.120, 0.180);

  if (v > 0.5 && v < 1.5) {
    skyBottom = vec3(0.088, 0.032, 0.138);
    skyTop    = vec3(0.032, 0.014, 0.068);
    lowTone   = vec3(0.920, 0.320, 0.640);
    midTone   = vec3(0.760, 0.260, 0.880);
    highTone  = vec3(0.360, 0.240, 0.820);
    iceBase   = vec3(0.120, 0.045, 0.155);
  } else if (v >= 1.5) {
    skyBottom = vec3(0.024, 0.088, 0.185);
    skyTop    = vec3(0.012, 0.028, 0.082);
    lowTone   = vec3(0.160, 0.760, 0.960);
    midTone   = vec3(0.320, 0.560, 0.940);
    highTone  = vec3(0.680, 0.840, 0.980);
    iceBase   = vec3(0.045, 0.115, 0.220);
  }

  vec3 col = mix(skyBottom, skyTop, smoothstep(0.0, 0.95, uv.y));

  float auroraGlow = 0.0;
  vec3 auroraCol = vec3(0.0);
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float speed = 0.28 + fi * 0.09;
    float wave = sin(p.x * (2.1 + fi * 0.75) + t * speed + fi * 2.1) * 0.16;
    wave += (fbm(vec2(p.x * 1.6 + fi * 3.1, t * 0.12), t * 0.4) - 0.5) * 0.32;
    float bandY = uv.y - (0.36 + fi * 0.13 + wave);

    float curtain = exp(-abs(bandY) * (bandY > 0.0 ? 5.2 : 14.5));
    float rays = 0.55 + 0.45 * sin(p.x * (14.0 + fi * 5.0) + fbmStatic(vec2(p.x * 3.0, fi)) * 4.5 - t * 0.45);
    float intensity = curtain * rays * (0.78 - fi * 0.14);

    vec3 bandColor = mix(lowTone, midTone, smoothstep(0.0, 0.18, max(bandY, 0.0)));
    bandColor = mix(bandColor, highTone, smoothstep(0.14, 0.36, max(bandY, 0.0)));

    auroraCol += bandColor * intensity;
    auroraGlow += intensity;
  }

  col += auroraCol * 0.68;

  float iceMask = smoothstep(0.32, 0.0, uv.y);
  float iceRipple = fbm(vec2(p.x * 4.5, uv.y * 12.0), t * 0.35);
  col = mix(col, col * 0.55 + auroraCol * 0.24 + iceBase, iceMask * (0.45 + 0.35 * iceRipple));

  float stars = starLayer(p + vec2(0.12, 0.0), 10.0, t) * smoothstep(0.25, 0.85, uv.y);
  col += vec3(0.84, 0.93, 1.0) * stars * (1.0 - clamp(auroraGlow * 0.6, 0.0, 0.75)) * 0.75;
  return col;
}

/* ---------- 3: 幽林薄雾 (Misty Forest) ---------- */
vec3 renderForest(vec2 p, vec2 uv, float t, float v) {
  // v=0 翡翠晨露, v=1 红枫秋林, v=2 蓝雾松影
  vec3 deepTone   = vec3(0.024, 0.068, 0.048);
  vec3 midTone    = vec3(0.062, 0.175, 0.122);
  vec3 canopyTone = vec3(0.135, 0.335, 0.232);
  vec3 rayTone    = vec3(0.365, 0.665, 0.465);
  vec3 dewTone    = vec3(0.765, 0.915, 0.795);
  vec3 mistTone   = vec3(0.180, 0.380, 0.290);

  if (v > 0.5 && v < 1.5) {
    deepTone   = vec3(0.088, 0.028, 0.022);
    midTone    = vec3(0.245, 0.082, 0.045);
    canopyTone = vec3(0.495, 0.185, 0.085);
    rayTone    = vec3(0.865, 0.485, 0.215);
    dewTone    = vec3(0.980, 0.825, 0.610);
    mistTone   = vec3(0.440, 0.220, 0.140);
  } else if (v >= 1.5) {
    deepTone   = vec3(0.022, 0.058, 0.082);
    midTone    = vec3(0.058, 0.148, 0.195);
    canopyTone = vec3(0.125, 0.295, 0.365);
    rayTone    = vec3(0.365, 0.655, 0.785);
    dewTone    = vec3(0.765, 0.920, 0.975);
    mistTone   = vec3(0.175, 0.345, 0.425);
  }

  vec2 warp = vec2(fbm(p * 2.2, t * 0.45), fbm(p * 2.2 + vec2(4.1, 2.7), t * 0.45));
  float canopy = fbm(p * 3.1 + warp * 0.85, t * 0.35);
  float mist = fbm(vec2(p.x * 2.0 - t * 0.09, p.y * 1.4 + warp.y * 0.4), t * 0.25);

  vec3 col = mix(deepTone, midTone, smoothstep(0.18, 0.68, canopy));
  col = mix(col, canopyTone, smoothstep(0.45, 0.85, canopy) * 0.75);

  float rayCoord = p.x * 2.3 + p.y * 1.45;
  float rays = sin(rayCoord * 3.6 + fbmStatic(vec2(rayCoord, t * 0.15)) * 2.4) * 0.5 + 0.5;
  rays = pow(rays, 2.6) * smoothstep(-0.2, 0.95, uv.y) * smoothstep(1.25, 0.05, uv.x);
  col += rayTone * rays * 0.36;
  col += dewTone * pow(rays, 2.0) * 0.16;

  float dapple = smoothstep(0.62, 0.88, fbm(p * 6.5 + warp * 0.9, t * 0.5));
  col += dewTone * dapple * 0.14;
  col = mix(col, mistTone, smoothstep(0.38, 0.82, mist) * smoothstep(0.75, 0.05, uv.y) * 0.32);
  return col;
}

/* ---------- 4: 晚霞云海 (Sunset Cloud Sea) ---------- */
vec3 renderSunset(vec2 p, vec2 uv, float t, float v) {
  // v=0 绯红暮紫, v=1 琥珀熔金, v=2 粉蓝樱霞
  vec3 topTone     = vec3(0.082, 0.044, 0.148);
  vec3 midTone     = vec3(0.325, 0.118, 0.275);
  vec3 warmTone    = vec3(0.745, 0.295, 0.365);
  vec3 horizonTone = vec3(0.955, 0.615, 0.425);
  vec3 rimTone     = vec3(1.000, 0.855, 0.725);

  if (v > 0.5 && v < 1.5) {
    topTone     = vec3(0.105, 0.055, 0.042);
    midTone     = vec3(0.345, 0.145, 0.075);
    warmTone    = vec3(0.755, 0.395, 0.135);
    horizonTone = vec3(0.975, 0.765, 0.320);
    rimTone     = vec3(1.000, 0.935, 0.720);
  } else if (v >= 1.5) {
    topTone     = vec3(0.068, 0.088, 0.225);
    midTone     = vec3(0.235, 0.205, 0.465);
    warmTone    = vec3(0.625, 0.415, 0.735);
    horizonTone = vec3(0.945, 0.735, 0.875);
    rimTone     = vec3(0.990, 0.900, 0.965);
  }

  vec3 sky = mix(warmTone * 0.72, midTone, smoothstep(0.12, 0.58, uv.y));
  sky = mix(sky, topTone, smoothstep(0.46, 0.98, uv.y));

  float sunGlow = exp(-length((uv - vec2(0.52, 0.18)) * vec2(1.05, 1.65)) * 2.2);
  sky += horizonTone * sunGlow * 0.48;

  vec2 cloudUv = vec2(p.x * 1.85 - t * 0.06, p.y * 2.45);
  vec2 q = vec2(fbm(cloudUv, t * 0.35), fbm(cloudUv + vec2(3.7, 1.9), t * 0.35));
  float cloud = fbm(cloudUv * 1.45 + q * 1.25, t * 0.28);
  float cloud2 = fbm(cloudUv * 2.7 - q * 0.85 + vec2(2.3, 5.1), t * 0.38);

  float density = smoothstep(0.34, 0.78, cloud * 0.72 + cloud2 * 0.28);
  float litMask = smoothstep(0.72, 0.08, uv.y) * smoothstep(0.28, 0.78, cloud2);
  vec3 cloudColor = mix(topTone * 1.25, midTone * 1.15, smoothstep(0.2, 0.7, cloud));
  cloudColor = mix(cloudColor, warmTone, litMask * 0.82);
  cloudColor = mix(cloudColor, horizonTone, pow(litMask, 1.8) * 0.78);
  cloudColor += rimTone * pow(litMask, 3.0) * sunGlow * 0.55;

  vec3 col = mix(sky, cloudColor, density * 0.86);
  return col;
}

/* ---------- 5: 午夜星云 (Midnight Nebula) ---------- */
vec3 renderCosmos(vec2 p, vec2 uv, float t, float v) {
  // v=0 靛紫深空, v=1 玫瑰星尘, v=2 青碧星海
  vec3 voidTone = vec3(0.022, 0.018, 0.058);
  vec3 deepTone = vec3(0.095, 0.068, 0.245);
  vec3 gasTone  = vec3(0.305, 0.165, 0.545);
  vec3 ionTone  = vec3(0.165, 0.495, 0.745);
  vec3 coreTone = vec3(0.645, 0.265, 0.685);

  if (v > 0.5 && v < 1.5) {
    voidTone = vec3(0.048, 0.016, 0.045);
    deepTone = vec3(0.215, 0.055, 0.165);
    gasTone  = vec3(0.525, 0.135, 0.365);
    ionTone  = vec3(0.845, 0.465, 0.365);
    coreTone = vec3(0.925, 0.365, 0.645);
  } else if (v >= 1.5) {
    voidTone = vec3(0.012, 0.036, 0.058);
    deepTone = vec3(0.042, 0.165, 0.235);
    gasTone  = vec3(0.085, 0.365, 0.445);
    ionTone  = vec3(0.165, 0.745, 0.665);
    coreTone = vec3(0.245, 0.485, 0.845);
  }

  vec2 np = p * 1.85;
  vec2 q = vec2(
    fbm(np + vec2(t * 0.03, -t * 0.02), t * 0.25),
    fbm(np + vec2(5.2, 1.3) + vec2(-t * 0.02, t * 0.03), t * 0.25)
  );
  vec2 r = vec2(
    fbm(np * 1.4 + q * 1.6 + vec2(1.7, 9.2), t * 0.22),
    fbm(np * 1.4 + q * 1.6 + vec2(8.3, 2.8), t * 0.22)
  );
  float gas = fbm(np * 1.2 + r * 1.5, t * 0.20);

  vec3 col = mix(voidTone, deepTone, smoothstep(0.18, 0.65, gas));
  col = mix(col, gasTone, smoothstep(0.38, 0.78, q.x * 0.6 + gas * 0.5) * 0.85);
  col += ionTone * smoothstep(0.52, 0.90, r.y) * 0.36;
  col += coreTone * smoothstep(0.56, 0.92, q.y * r.x * 1.6) * 0.42;

  float s1 = starLayer(p + vec2(t * 0.004, 0.0), 11.5, t);
  float s2 = starLayer(p * 1.45 - vec2(t * 0.002, t * 0.003), 16.0, t * 1.3 + 4.0);
  col += vec3(0.90, 0.91, 1.0) * s1 * 0.85;
  col += vec3(0.78, 0.88, 1.0) * s2 * 0.55;
  return col;
}

vec3 renderScene(float themeId, float variantId, vec2 p, vec2 uv, float t) {
  if (themeId < 0.5) return renderOcean(p, uv, t, variantId);
  if (themeId < 1.5) return renderDesert(p, uv, t, variantId);
  if (themeId < 2.5) return renderAurora(p, uv, t, variantId);
  if (themeId < 3.5) return renderForest(p, uv, t, variantId);
  if (themeId < 4.5) return renderSunset(p, uv, t, variantId);
  return renderCosmos(p, uv, t, variantId);
}

void main() {
  vec2 uv = gl_FragCoord.xy / u_res.xy;
  float aspect = u_res.x / max(u_res.y, 1.0);
  vec2 p = (uv - 0.5) * vec2(aspect, 1.0);

  p += (u_mouse - 0.5) * 0.028;

  float t = u_time;

  vec3 col = renderScene(u_theme, u_variant, p, uv, t);
  if (u_mix < 0.999) {
    vec3 prevCol = renderScene(u_prevTheme, u_prevVariant, p, uv, t);
    float m = smoothstep(0.0, 1.0, clamp(u_mix, 0.0, 1.0));
    col = mix(prevCol, col, m);
  }

  float vignette = smoothstep(1.22, 0.24, length(uv - vec2(0.5, 0.5)));
  col *= mix(0.62, 1.04, vignette);

  gl_FragColor = vec4(col, 1.0);
}
`;

function themeToIndex(theme: BackdropTheme): number {
  switch (theme) {
    case "desert":
      return 1;
    case "aurora":
      return 2;
    case "forest":
      return 3;
    case "sunset":
      return 4;
    case "cosmos":
      return 5;
    case "ocean":
    default:
      return 0;
  }
}

function variantToIndex(variant: BackdropVariant): number {
  if (variant === "v2") return 1;
  if (variant === "v3") return 2;
  return 0;
}

export default function OceanBackdrop({
  speed = DEFAULT_APPEARANCE.oceanSpeed,
  theme = "ocean",
  variant = "v1",
}: {
  speed?: number;
  theme?: BackdropTheme;
  variant?: BackdropVariant;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const speedRef = useRef(speed);
  const targetThemeRef = useRef(themeToIndex(theme));
  const targetVariantRef = useRef(variantToIndex(variant));
  const prevThemeRef = useRef(themeToIndex(theme));
  const prevVariantRef = useRef(variantToIndex(variant));
  const transitionMixRef = useRef(1);

  const variantMeta = getBackdropVariantMeta(theme, variant);

  useEffect(() => {
    speedRef.current = speed;
  }, [speed]);

  useEffect(() => {
    const nextTheme = themeToIndex(theme);
    const nextVariant = variantToIndex(variant);
    if (
      nextTheme !== targetThemeRef.current ||
      nextVariant !== targetVariantRef.current
    ) {
      prevThemeRef.current = targetThemeRef.current;
      prevVariantRef.current = targetVariantRef.current;
      targetThemeRef.current = nextTheme;
      targetVariantRef.current = nextVariant;
      transitionMixRef.current = 0;
    }
  }, [theme, variant]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext("webgl", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
    });

    if (!gl) {
      canvas.dataset.fallback = "true";
      return;
    }

    function compile(type: number, source: string): WebGLShader | null {
      if (!gl) return null;
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    }

    const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    if (!vs || !fs) {
      canvas.dataset.fallback = "true";
      return;
    }

    const program = gl.createProgram();
    if (!program) return;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      canvas.dataset.fallback = "true";
      return;
    }

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const posLoc = gl.getAttribLocation(program, "a_pos");
    const resLoc = gl.getUniformLocation(program, "u_res");
    const timeLoc = gl.getUniformLocation(program, "u_time");
    const mouseLoc = gl.getUniformLocation(program, "u_mouse");
    const themeLoc = gl.getUniformLocation(program, "u_theme");
    const variantLoc = gl.getUniformLocation(program, "u_variant");
    const prevThemeLoc = gl.getUniformLocation(program, "u_prevTheme");
    const prevVariantLoc = gl.getUniformLocation(program, "u_prevVariant");
    const mixLoc = gl.getUniformLocation(program, "u_mix");

    let width = 1;
    let height = 1;
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.25);
      width = Math.max(1, Math.floor(window.innerWidth * dpr));
      height = Math.max(1, Math.floor(window.innerHeight * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      }
    };
    resize();
    window.addEventListener("resize", resize);

    let targetMouseX = 0.5;
    let targetMouseY = 0.5;
    let curMouseX = 0.5;
    let curMouseY = 0.5;

    const onPointerMove = (event: PointerEvent) => {
      targetMouseX = event.clientX / Math.max(window.innerWidth, 1);
      targetMouseY = 1.0 - event.clientY / Math.max(window.innerHeight, 1);
    };
    window.addEventListener("pointermove", onPointerMove, { passive: true });

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let rafId = 0;
    let lastNow = performance.now();
    let elapsedPhase = 0;

    const renderFrame = (now: number) => {
      const dt = Math.min(0.08, Math.max(0, (now - lastNow) * 0.001));
      lastNow = now;
      const speedFactor = reducedMotion.matches ? 0 : speedRef.current / 100;
      elapsedPhase += dt * 0.34 * speedFactor;

      if (transitionMixRef.current < 1) {
        transitionMixRef.current = reducedMotion.matches
          ? 1
          : Math.min(1, transitionMixRef.current + dt / 0.55);
      }

      curMouseX += (targetMouseX - curMouseX) * 0.03;
      curMouseY += (targetMouseY - curMouseY) * 0.03;

      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

      gl.uniform2f(resLoc, width, height);
      gl.uniform1f(timeLoc, elapsedPhase);
      gl.uniform2f(mouseLoc, curMouseX, curMouseY);
      gl.uniform1f(themeLoc, targetThemeRef.current);
      gl.uniform1f(variantLoc, targetVariantRef.current);
      gl.uniform1f(prevThemeLoc, prevThemeRef.current);
      gl.uniform1f(prevVariantLoc, prevVariantRef.current);
      gl.uniform1f(mixLoc, transitionMixRef.current);
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      rafId = window.requestAnimationFrame(renderFrame);
    };

    rafId = window.requestAnimationFrame(renderFrame);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onPointerMove);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, []);

  return (
    <div
      className={`ocean-stage ocean-stage--${theme} ocean-stage--${variant}`}
      style={{ background: variantMeta.previewGradient }}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} className="ocean-canvas" />
      <div
        className="ocean-fallback-waves"
        style={{
          background: variantMeta.previewGradient,
          animationDuration: `${2400 / Math.max(1, speed)}s`,
          animationPlayState: speed === 0 ? "paused" : "running",
        }}
      />
      <div className="ocean-vignette" />

      <svg className="liquid-svg-defs" width="0" height="0">
        <defs>
          <filter id="liquid-glass-refract" x="-10%" y="-10%" width="120%" height="120%">
            <feTurbulence
              type="fractalNoise"
              baseFrequency="0.014 0.018"
              numOctaves="2"
              seed="7"
              result="noise"
            />
            <feGaussianBlur in="noise" stdDeviation="3.5" result="smoothNoise" />
            <feDisplacementMap
              in="SourceGraphic"
              in2="smoothNoise"
              scale="9"
              xChannelSelector="R"
              yChannelSelector="G"
            />
          </filter>

          <filter id="liquid-droplet-goo">
            <feGaussianBlur in="SourceGraphic" stdDeviation="4.5" result="blur" />
            <feColorMatrix
              in="blur"
              mode="matrix"
              values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -8"
              result="goo"
            />
            <feComposite in="SourceGraphic" in2="goo" operator="atop" />
          </filter>
        </defs>
      </svg>
    </div>
  );
}
