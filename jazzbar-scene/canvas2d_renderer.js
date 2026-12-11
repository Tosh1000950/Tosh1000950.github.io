/**
 * Tier-3 Real-Time Canvas 2D Software Renderer for Jazz Bar Relighting (v5).
 * Activates automatically when BOTH WebGPU and WebGL2 are unavailable or fail
 * (e.g., headless Linux/cloud Chromium with --disable-gpu --disable-software-rasterizer
 *  or --disable-gpu --disable-webgl --disable-webgl2), or when ?backend=canvas2d is requested.
 *
 * Full feature parity with WebGPU & WebGL2 TSL 5-layer architecture:
 *  - Layer 0: Dynamic sky gradient, moving sun glow, drifting clouds, night stars
 *  - Layer 1: Pure exterior buildings/street + normal/depth sun contact-shadow relighting
 *             + REAL 3D exterior light sources (SL_MAIN, SL_TRAF, 29 lit windows spill + road reflection)
 *  - Layer 2: Exterior depth fog (scattering exterior spill) + 8-layer 3D parallax rain + 3D circular bokeh snow
 *  - Layer 3: Interior window glass assembly (Lamp-1 reflection + raindrops + frost, strictly behind frame/leaves)
 *  - Layer 4: Foreground interior Jazz Bar (100% opaque wooden window frame protected from exterior sunset tint,
 *             separable Room Ambient down to Sleep-Jazz near-dark, NB3 4-lamp linear relighting + Reinhard HDR boost,
 *             live 3D exterior light spill into interior, KANA-style 3D Light Orb with depth+normal+GGX+shadow,
 *             and razor-sharp whole-disc rigid 3D rotating record player)
 */

const ASPECT = 2720 / 1530;
const WORK_W = 1280;
const WORK_H = 720;
const EXT_W = 408;
const EXT_H = 384;

const CAM_Z = 5.0;
const CAM_FOV_DEG = 38;
const CAM_TAN = Math.tan((CAM_FOV_DEG * 0.5 * Math.PI) / 180);
const FULL_H_UNIT = 2.0 * CAM_TAN;
const FULL_W_UNIT = FULL_H_UNIT * ASPECT;

const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const LIN_LUT_SIZE = 4096;
const LIN_TO_SRGB = new Uint8Array(LIN_LUT_SIZE + 1);
for (let i = 0; i <= LIN_LUT_SIZE; i++) {
  const l = i / LIN_LUT_SIZE;
  const s = l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055;
  LIN_TO_SRGB[i] = Math.max(0, Math.min(255, Math.round(s * 255)));
}

function linToByte(v) {
  if (v <= 0) return 0;
  if (v >= 1) return 255;
  return LIN_TO_SRGB[(v * LIN_LUT_SIZE + 0.5) | 0];
}
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function lerp(a, b, t) {
  return a + (b - a) * t;
}
function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}
function fract(x) {
  return x - Math.floor(x);
}
function hash21(x, y) {
  let p3x = fract(x * 0.1031);
  let p3y = fract(y * 0.1031);
  let p3z = fract(x * 0.1031);
  const d = p3x * (p3y + 33.33) + p3y * (p3z + 33.33) + p3z * (p3x + 33.33);
  p3x += d;
  p3y += d;
  p3z += d;
  return fract((p3x + p3y) * p3z);
}
function filamentRGB(k) {
  const t = clamp(k, 0, 1);
  return [Math.pow(t, 0.84), Math.pow(t, 1.12), Math.pow(t, 1.52)];
}
function colorToCss(c, alpha = 1) {
  const r = linToByte(c.r);
  const g = linToByte(c.g);
  const b = linToByte(c.b);
  return alpha >= 0.999 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
}

// Fast GGX specular scalar for CPU shading
function ggxScalar(nx, ny, nz, vx, vy, vz, lx, ly, lz, rough, f0) {
  const ndl = Math.max(nx * lx + ny * ly + nz * lz, 0);
  if (ndl <= 0.001) return 0;
  const ndv = Math.max(nx * vx + ny * vy + nz * vz, 0.04);
  let hx = lx + vx, hy = ly + vy, hz = lz + vz;
  const hl = Math.hypot(hx, hy, hz) || 1;
  hx /= hl; hy /= hl; hz /= hl;
  const ndh = Math.max(nx * hx + ny * hy + nz * hz, 0);
  const vdh = Math.max(vx * hx + vy * hy + vz * hz, 0);
  const r = clamp(rough, 0.08, 0.95);
  const a = r * r;
  const a2 = a * a;
  const denom = ndh * ndh * (a2 - 1) + 1;
  const D = a2 / Math.max(denom * denom * 3.1415926, 0.0004);
  const omp = 1 - vdh;
  const omp2 = omp * omp;
  const F = f0 + (1 - f0) * (omp2 * omp2 * omp);
  const k = ((r + 1) * (r + 1)) * 0.125;
  const gV = ndv / (ndv * (1 - k) + k);
  const gL = ndl / (ndl * (1 - k) + k);
  return Math.min((D * F * gV * gL) / Math.max(ndv * ndl * 4, 0.02), 16.0) * ndl;
}

function extractImageData(img, w, h, sx = 0, sy = 0, sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}

function createBokehSprite(size, innerR, power) {
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const half = size * 0.5;
  for (let y = 0; y < size; y++) {
    const dy = (y + 0.5 - half) / half;
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - half) / half;
      const r = Math.hypot(dx, dy);
      const disc = smoothstep(1.0, innerR, r);
      const a = Math.pow(disc, power);
      const idx = (y * size + x) * 4;
      d[idx] = 255;
      d[idx + 1] = 255;
      d[idx + 2] = 255;
      d[idx + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export class Canvas2DSceneRenderer {
  constructor({ canvas, images, sceneCfg, extData, extWinRenderer, onStatus }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    if (!this.ctx) {
      throw new Error("canvas.getContext('2d') returned null (Canvas 2D is unavailable)");
    }
    this.images = images;
    this.sceneCfg = sceneCfg;
    this.extData = extData;
    this.extWinRenderer = extWinRenderer;
    this.disposed = false;

    if (onStatus) onStatus("Preparing Canvas 2D layers…");

    const nPix = WORK_W * WORK_H;
    this.origRGBA = extractImageData(images.orig, WORK_W, WORK_H);
    const intAlphaRGBA = extractImageData(images.intAlpha, WORK_W, WORK_H);
    this.intAlpha = new Uint8Array(nPix);
    for (let i = 0; i < nPix; i++) this.intAlpha[i] = intAlphaRGBA[i * 4];

    const packRGB = (img) => {
      const src = extractImageData(img, WORK_W, WORK_H);
      const out = new Uint8Array(nPix * 3);
      for (let i = 0, j = 0; i < nPix; i++, j += 3) {
        out[j] = src[i * 4];
        out[j + 1] = src[i * 4 + 1];
        out[j + 2] = src[i * 4 + 2];
      }
      return out;
    };
    this.lLeft = packRGB(images.lightL);
    this.lCenter = packRGB(images.lightC);
    this.lRight = packRGB(images.lightR);
    this.lGlobe = packRGB(images.lightG);
    this.lBounce = packRGB(images.lightBounce);
    this.lDay = packRGB(images.lightDay);

    // Full-frame depth, normals, and material map (roughness, specF0, window frame mask)
    const normFull = extractImageData(images.normal, WORK_W, WORK_H);
    const dmFull = extractImageData(images.depthMasks, WORK_W, WORK_H);
    const matFull = extractImageData(images.material, WORK_W, WORK_H);

    this.intNx = new Float32Array(nPix);
    this.intNy = new Float32Array(nPix);
    this.intNz = new Float32Array(nPix);
    this.intZ = new Float32Array(nPix);
    this.intRough = new Float32Array(nPix);
    this.intF0 = new Float32Array(nPix);
    this.frameMask = new Float32Array(nPix);
    this.nearWinX = new Float32Array(nPix);
    this.faceWin = new Float32Array(nPix);
    this.inLeafEdge = new Float32Array(nPix);

    const wLx = -0.75, wLy = 0.55, wLz = 0.35;
    const wLen = Math.hypot(wLx, wLy, wLz);
    const wx = wLx / wLen, wy = wLy / wLen, wz = wLz / wLen;

    for (let y = 0; y < WORK_H; y++) {
      for (let x = 0; x < WORK_W; x++) {
        const i = y * WORK_W + x;
        const a = this.intAlpha[i] / 255;
        const p4 = i * 4;
        const dRaw = dmFull[p4] / 255;
        this.intZ[i] = 1.35 / (0.12 + Math.max(dRaw, 0.18) * 0.88);
        this.intRough[i] = matFull[p4] / 255;
        this.intF0[i] = matFull[p4 + 1] / 255;
        this.frameMask[i] = matFull[p4 + 2] / 255;
        if (a <= 0.004) continue;
        const u = (x + 0.5) / WORK_W;
        this.nearWinX[i] = smoothstep(0.64, 0.14, u);
        let nx = (normFull[p4] / 255) * 2 - 1;
        let ny = (normFull[p4 + 1] / 255) * 2 - 1;
        let nz = (normFull[p4 + 2] / 255) * 2 - 1;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        nx /= nLen; ny /= nLen; nz /= nLen;
        this.intNx[i] = nx;
        this.intNy[i] = ny;
        this.intNz[i] = nz;
        this.faceWin[i] = clamp(nx * wx + ny * wy + nz * wz, 0, 1);
        this.inLeafEdge[i] = smoothstep(0.98, 0.15, a) * smoothstep(0.02, 0.20, a);
      }
    }

    // 2) Exterior window region (408x384)
    const srcExtW = Math.round((EXT_W / WORK_W) * images.extClean.naturalWidth);
    const srcExtH = Math.round((EXT_H / WORK_H) * images.extClean.naturalHeight);
    this.extCleanRGBA = extractImageData(images.extClean, EXT_W, EXT_H, 0, 0, srcExtW, srcExtH);

    const dmW = Math.round((EXT_W / WORK_W) * images.depthMasks.naturalWidth);
    const dmH = Math.round((EXT_H / WORK_H) * images.depthMasks.naturalHeight);
    const dmRGBA = extractImageData(images.depthMasks, EXT_W, EXT_H, 0, 0, dmW, dmH);
    const extPix = EXT_W * EXT_H;
    this.extRawDepth = new Float32Array(extPix);
    this.extDepth = new Float32Array(extPix);
    this.skyAlpha = new Float32Array(extPix);
    for (let i = 0; i < extPix; i++) {
      this.extRawDepth[i] = dmRGBA[i * 4] / 255;
      this.extDepth[i] = dmRGBA[i * 4 + 1] / 255;
      this.skyAlpha[i] = dmRGBA[i * 4 + 2] / 255;
    }

    const nW = Math.round((EXT_W / WORK_W) * images.normal.naturalWidth);
    const nH = Math.round((EXT_H / WORK_H) * images.normal.naturalHeight);
    const extNormRGBA = extractImageData(images.normal, EXT_W, EXT_H, 0, 0, nW, nH);
    this.extNx = new Float32Array(extPix);
    this.extNy = new Float32Array(extPix);
    this.extNz = new Float32Array(extPix);
    for (let i = 0; i < extPix; i++) {
      let nx = (extNormRGBA[i * 4] / 255) * 2 - 1;
      let ny = (extNormRGBA[i * 4 + 1] / 255) * 2 - 1;
      let nz = (extNormRGBA[i * 4 + 2] / 255) * 2 - 1;
      const len = Math.hypot(nx, ny, nz) || 1;
      this.extNx[i] = nx / len;
      this.extNy[i] = ny / len;
      this.extNz[i] = nz / len;
    }

    // Glass reflection cropped to window region (Layer 3)
    const grW = Math.round((EXT_W / WORK_W) * images.glassRefl.naturalWidth);
    const grH = Math.round((EXT_H / WORK_H) * images.glassRefl.naturalHeight);
    this.glassReflCanvas = document.createElement("canvas");
    this.glassReflCanvas.width = EXT_W;
    this.glassReflCanvas.height = EXT_H;
    this.glassReflCanvas.getContext("2d").drawImage(images.glassRefl, 0, 0, grW, grH, 0, 0, EXT_W, EXT_H);
    this.glassReflRGBA = this.glassReflCanvas.getContext("2d").getImageData(0, 0, EXT_W, EXT_H).data;
    this.glassTintCanvas = document.createElement("canvas");
    this.glassTintCanvas.width = EXT_W;
    this.glassTintCanvas.height = EXT_H;
    this.glassTintCtx = this.glassTintCanvas.getContext("2d");
    this.glassTintImg = this.glassTintCtx.createImageData(EXT_W, EXT_H);

    this.extRelitCanvas = document.createElement("canvas");
    this.extRelitCanvas.width = EXT_W;
    this.extRelitCanvas.height = EXT_H;
    this.extRelitCtx = this.extRelitCanvas.getContext("2d");
    this.extRelitImg = this.extRelitCtx.createImageData(EXT_W, EXT_H);

    this.intCanvas = document.createElement("canvas");
    this.intCanvas.width = WORK_W;
    this.intCanvas.height = WORK_H;
    this.intCtx = this.intCanvas.getContext("2d");
    this.intImg = this.intCtx.createImageData(WORK_W, WORK_H);

    // Scratch buffer for reading exterior spill canvas pixels quickly
    this.spillSampleCanvas = document.createElement("canvas");
    this.spillSampleCanvas.width = EXT_W;
    this.spillSampleCanvas.height = EXT_H;
    this.spillSampleCtx = this.spillSampleCanvas.getContext("2d", { willReadFrequently: true });

    this._initTurntableLUT(images, sceneCfg);
    this._initSnowflakes();
    this._initStars();

    this.snowSprites = [
      createBokehSprite(48, 0.10, 1.8),
      createBokehSprite(36, 0.20, 1.55),
      createBokehSprite(24, 0.28, 1.35),
    ];

    this.lastExtKey = "";
    this.lastIntKey = "";
    this.lastGlassKey = "";
    this.lastRecKey = "";
    this.turntableApplied = false;

    this.resize();
  }

  _initTurntableLUT(images, sceneCfg) {
    const Hinv = sceneCfg.turntable.Hinv;
    const discSize = 512;
    this.discSize = discSize;
    this.discRGBA = extractImageData(images.recDisc, discSize, discSize);

    const cropW = 512;
    const cropH = 192;
    const maskRGBA = extractImageData(images.recMasks, cropW, cropH);

    const xStart = Math.max(0, Math.floor((1560 / 2720) * WORK_W));
    const xEnd = Math.min(WORK_W - 1, Math.ceil((2584 / 2720) * WORK_W));
    const yStart = Math.max(0, Math.floor((890 / 1530) * WORK_H));
    const yEnd = Math.min(WORK_H - 1, Math.ceil((1274 / 1530) * WORK_H));

    const pixIdx = [], xdArr = [], ydArr = [], wArr = [];
    for (let y = yStart; y <= yEnd; y++) {
      const vPx = ((y + 0.5) / WORK_H) * 1530;
      const cropV = (vPx - 890) / 384;
      if (cropV <= 0.002 || cropV >= 0.998) continue;
      const my = Math.min(cropH - 1, Math.max(0, Math.floor(cropV * cropH)));
      for (let x = xStart; x <= xEnd; x++) {
        const uPx = ((x + 0.5) / WORK_W) * 2720;
        const cropU = (uPx - 1560) / 1024;
        if (cropU <= 0.002 || cropU >= 0.998) continue;
        const mx = Math.min(cropW - 1, Math.max(0, Math.floor(cropU * cropW)));
        const mi = (my * cropW + mx) * 4;
        const discMask = maskRGBA[mi] / 255;
        const occMask = maskRGBA[mi + 1] / 255;
        const blendW = discMask * (1 - occMask);
        if (blendW <= 0.004) continue;

        const wDen = Hinv[2][0] * uPx + Hinv[2][1] * vPx + Hinv[2][2];
        const xd = (Hinv[0][0] * uPx + Hinv[0][1] * vPx + Hinv[0][2]) / wDen;
        const yd = (Hinv[1][0] * uPx + Hinv[1][1] * vPx + Hinv[1][2]) / wDen;

        pixIdx.push(y * WORK_W + x);
        xdArr.push(xd);
        ydArr.push(yd);
        wArr.push(blendW);
      }
    }

    this.ttCount = pixIdx.length;
    this.ttPixIdx = new Int32Array(pixIdx);
    this.ttXd = new Float32Array(xdArr);
    this.ttYd = new Float32Array(ydArr);
    this.ttBlendW = new Float32Array(wArr);
    this.ttBaseR = new Float32Array(this.ttCount);
    this.ttBaseG = new Float32Array(this.ttCount);
    this.ttBaseB = new Float32Array(this.ttCount);
  }

  _initSnowflakes() {
    const COUNT = 720;
    let seedVal = 20261211;
    const nextRand = () => {
      seedVal = (seedVal * 1664525 + 1013904223) >>> 0;
      return seedVal / 4294967296;
    };
    const flakes = [];
    for (let i = 0; i < COUNT; i++) {
      const uZ = Math.pow(nextRand(), 0.75);
      const zWorld = lerp(-1.7, -7.4, uZ);
      const dist = CAM_Z - zWorld;
      const zh = 2 * dist * CAM_TAN;
      const zw = zh * ASPECT;
      const sx = lerp(-0.52 * zw, -0.18 * zw, nextRand());
      const sy0 = lerp(0.02 * zh, 0.54 * zh, nextRand());
      const size3d = lerp(0.015, 0.044, nextRand()) * lerp(1.55, 0.80, uZ);
      const fallSpeed = lerp(0.22, 0.46, nextRand()) * (1 + uZ * 0.45);
      const swayAmp = lerp(0.04, 0.14, nextRand()) * (1 + uZ * 0.6);
      const swayFreq = lerp(0.6, 1.8, nextRand());
      const phase = nextRand() * Math.PI * 2;
      const depthFrac = clamp((-zWorld - 1.7) / 5.7, 0, 1);
      flakes.push({ sx, sy0, zWorld, dist, zw, zh, size3d, fallSpeed, swayAmp, swayFreq, phase, depthFrac });
    }
    flakes.sort((a, b) => a.zWorld - b.zWorld);
    this.snowflakes = flakes;
  }

  _initStars() {
    this.stars = [];
    let s = 918273645;
    const rnd = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
    for (let i = 0; i < 64; i++) {
      const x = rnd() * WORK_W * 0.18;
      const y = rnd() * WORK_H * 0.22;
      const skyY = clamp(1 - y / WORK_H - 0.76, 0, 0.24) / 0.24;
      if (skyY <= 0.05) continue;
      this.stars.push({
        x,
        y,
        r: 0.7 + rnd() * 0.9,
        phase: rnd() * Math.PI * 2,
        bright: (0.45 + rnd() * 0.55) * skyY,
      });
    }
  }

  resize() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let w = vw;
    let h = vw / ASPECT;
    if (h > vh) {
      h = vh;
      w = vh * ASPECT;
    }
    this.canvas.width = WORK_W;
    this.canvas.height = WORK_H;
    this.canvas.style.width = `${Math.round(w)}px`;
    this.canvas.style.height = `${Math.round(h)}px`;
  }

  _updateExteriorRelit(L, rainAmt, snowAmt, extEmitBoost, extClusters) {
    const key = [
      L.relightBlend.toFixed(3),
      L.sunDir.x.toFixed(3), L.sunDir.y.toFixed(3), L.sunDir.z.toFixed(3),
      L.sunCol.r.toFixed(3), L.sunCol.g.toFixed(3), L.sunCol.b.toFixed(3),
      L.extAmb.r.toFixed(3), L.extAmb.g.toFixed(3), L.extAmb.b.toFixed(3),
      L.nightness.toFixed(3),
      rainAmt.toFixed(2),
      snowAmt.toFixed(2),
      extEmitBoost.toFixed(2),
      extClusters.slMainPower.toFixed(2),
      extClusters.slTrafPower.toFixed(2),
      extClusters.bldgBPower.toFixed(2),
      extClusters.bldgCPower.toFixed(2),
    ].join("|");
    if (key === this.lastExtKey) return;
    this.lastExtKey = key;

    // Sample spillCanvas scaled to exterior buffer coordinates
    let spillRGBA = null;
    if (extEmitBoost > 0.005) {
      const sctx = this.spillSampleCtx;
      sctx.fillStyle = "#000000";
      sctx.fillRect(0, 0, EXT_W, EXT_H);
      const extScaleW = (768 / 2720) * WORK_W;
      const extScaleH = (768 / 1530) * WORK_H;
      sctx.drawImage(this.extWinRenderer.spillCanvas, 0, 0, extScaleW, extScaleH);
      spillRGBA = sctx.getImageData(0, 0, EXT_W, EXT_H).data;
    }

    const dst = this.extRelitImg.data;
    const src = this.extCleanRGBA;
    const extDepth = this.extDepth;
    const extRaw = this.extRawDepth;
    const skyAlpha = this.skyAlpha;
    const Nx = this.extNx, Ny = this.extNy, Nz = this.extNz;

    const relight = L.relightBlend;
    const sdx = L.sunDir.x, sdy = L.sunDir.y, sdz = L.sunDir.z;
    const odx = L.origSunDir.x, ody = L.origSunDir.y, odz = L.origSunDir.z;
    const scr = L.sunCol.r, scg = L.sunCol.g, scb = L.sunCol.b;
    const amr = L.extAmb.r, amg = L.extAmb.g, amb = L.extAmb.b;
    const skyHr = L.skyHorizon.r, skyHg = L.skyHorizon.g, skyHb = L.skyHorizon.b;
    const snowDayScale = 0.22 + 0.78 * (1 - L.nightness);

    const stepX = (sdx / ASPECT) * 0.0042 * WORK_W;
    const stepY = -sdy * 0.0042 * WORK_H;
    const doShadow = relight > 0.002 && (scr + scg + scb) > 0.02;

    // 3D Streetlamp SL_MAIN position
    const slUvX = 132 / 2720, slUvY = 1 - 297 / 1530;
    const zSL = 21.5;
    const slPx = (slUvX - 0.5) * FULL_W_UNIT * zSL;
    const slPy = (slUvY - 0.5) * FULL_H_UNIT * zSL;
    const slPz = -zSL;

    // 3D Traffic Signal SL_TRAF position
    const tfUvX = 48 / 2720, tfUvY = 1 - 388 / 1530;
    const zTF = 24.0;
    const tfPx = (tfUvX - 0.5) * FULL_W_UNIT * zTF;
    const tfPy = (tfUvY - 0.5) * FULL_H_UNIT * zTF;
    const tfPz = -zTF;

    const slMainP = extClusters.slMainPower;
    const slTrafP = extClusters.slTrafPower;

    for (let y = 0; y < EXT_H; y++) {
      const pyBottom = 1 - (y + 0.5) / WORK_H;
      const streetY = smoothstep(0.66, 0.56, pyBottom);
      const rowOff = y * EXT_W;
      for (let x = 0; x < EXT_W; x++) {
        const i = rowOff + x;
        const p4 = i * 4;
        const alpha = clamp(1 - skyAlpha[i], 0, 1);
        if (alpha <= 0.004) {
          dst[p4] = 0; dst[p4 + 1] = 0; dst[p4 + 2] = 0; dst[p4 + 3] = 0;
          continue;
        }
        if (relight <= 0.001 && rainAmt <= 0.001 && snowAmt <= 0.001 && extEmitBoost <= 0.005) {
          dst[p4] = src[p4]; dst[p4 + 1] = src[p4 + 1]; dst[p4 + 2] = src[p4 + 2];
          dst[p4 + 3] = Math.round(alpha * 255);
          continue;
        }

        const baseR = SRGB_TO_LIN[src[p4]];
        const baseG = SRGB_TO_LIN[src[p4 + 1]];
        const baseB = SRGB_TO_LIN[src[p4 + 2]];
        let r = baseR, g = baseG, b = baseB;

        const nx = Nx[i], ny = Ny[i], nz = Nz[i];
        const ed = extDepth[i];

        let shadowVis = 1.0;
        if (doShadow) {
          for (let s = 1; s <= 10; s++) {
            const sx = clamp(Math.round(x + stepX * s), 0, EXT_W - 1);
            const sy = clamp(Math.round(y + stepY * s), 0, EXT_H - 1);
            const sDepth = extDepth[sy * EXT_W + sx];
            const occ = smoothstep(0.032, 0.135, sDepth - ed - s * 0.0038);
            shadowVis *= 1 - occ * 0.17;
          }
        }

        const ndlOrig = Math.max(nx * odx + ny * ody + nz * odz, 0);
        const irrOrigR = Math.max(0.45 + 0.95 * ndlOrig, 0.22);
        const irrOrigG = Math.max(0.48 + 0.92 * ndlOrig, 0.22);
        const irrOrigB = Math.max(0.53 + 0.88 * ndlOrig, 0.22);

        const hemi = 0.65 + 0.35 * ny;
        const ndlNew = Math.max(nx * sdx + ny * sdy + nz * sdz, 0);
        const irrNewR = amr * hemi + scr * ndlNew * shadowVis;
        const irrNewG = amg * hemi + scg * ndlNew * shadowVis;
        const irrNewB = amb * hemi + scb * ndlNew * shadowVis;

        r *= lerp(1, clamp(irrNewR / irrOrigR, 0.012, 2.4), relight);
        g *= lerp(1, clamp(irrNewG / irrOrigG, 0.012, 2.4), relight);
        b *= lerp(1, clamp(irrNewB / irrOrigB, 0.012, 2.4), relight);

        const isStreet = smoothstep(0.60, 0.82, ny) * streetY;
        if (rainAmt > 0.001) {
          const wetMul = 1 - rainAmt * 0.28 * (0.35 + isStreet * 0.65);
          r *= wetMul; g *= wetMul; b *= wetMul;
        }
        if (snowAmt > 0.001) {
          const snowLedge = smoothstep(0.55, 0.88, ny) * snowAmt * 0.14 * snowDayScale;
          r += (skyHr * 0.5 + 0.375) * snowLedge;
          g += (skyHg * 0.5 + 0.41) * snowLedge;
          b += (skyHb * 0.5 + 0.46) * snowLedge;
        }

        // REAL 3D Exterior Light Sources & Surface Spill Relighting!
        if (extEmitBoost > 0.005) {
          const u = (x + 0.5) / WORK_W;
          const zExt = 1.85 / Math.max(extRaw[i], 0.032);
          const px3 = (u - 0.5) * FULL_W_UNIT * zExt;
          const py3 = (pyBottom - 0.5) * FULL_H_UNIT * zExt;
          const pz3 = -zExt;
          const albR = Math.max(baseR, 0.06);
          const albG = Math.max(baseG, 0.06);
          const albB = Math.max(baseB, 0.06);
          let spR = 0, spG = 0, spB = 0;

          if (slMainP > 0.01) {
            const dx = slPx - px3, dy = slPy - py3, dz = slPz - pz3;
            const dist = Math.hypot(dx, dy, dz) || 0.5;
            const lx = dx / dist, ly = dy / dist, lz = dz / dist;
            const downBias = smoothstep(-0.35, 0.42, -ly + 0.32);
            const att = 1 / (dist * dist * 0.026 + 1);
            const ndl = Math.max(nx * lx + ny * ly + nz * lz, 0) + 0.06;
            const gain = ndl * att * downBias * 1.05 * slMainP;
            spR += albR * 1.0 * gain;
            spG += albG * 0.68 * gain;
            spB += albB * 0.30 * gain;
            if (isStreet > 0.02) {
              const dxRoad = Math.abs(u - slUvX) * ASPECT;
              const belowSL = smoothstep(slUvY + 0.02, slUvY - 0.10, pyBottom);
              const roadStreak = Math.exp(dxRoad * -48) * isStreet * belowSL * (0.26 + rainAmt * 0.85) * 0.62 * slMainP;
              spR += roadStreak;
              spG += 0.68 * roadStreak;
              spB += 0.30 * roadStreak;
            }
          }
          if (slTrafP > 0.01) {
            const dx = tfPx - px3, dy = tfPy - py3, dz = tfPz - pz3;
            const dist = Math.hypot(dx, dy, dz) || 0.5;
            const lx = dx / dist, ly = dy / dist, lz = dz / dist;
            const att = 1 / (dist * dist * 0.048 + 1);
            const ndl = Math.max(nx * lx + ny * ly + nz * lz, 0) + 0.12;
            const gain = ndl * att * 0.82 * slTrafP;
            spR += albR * 1.0 * gain;
            spG += albG * 0.44 * gain;
            spB += albB * 0.08 * gain;
          }
          if (spillRGBA) {
            const sr = SRGB_TO_LIN[spillRGBA[p4]];
            const sg = SRGB_TO_LIN[spillRGBA[p4 + 1]];
            const sb = SRGB_TO_LIN[spillRGBA[p4 + 2]];
            if (sr > 0.001 || sg > 0.001 || sb > 0.001) {
              const relief = (0.45 + Math.max(ny, 0) * 0.68 + Math.abs(nx) * 0.38) * 0.76;
              spR += albR * sr * relief;
              spG += albG * sg * relief;
              spB += albB * sb * relief;
            }
          }
          if (spR > 0.0005 || spG > 0.0005 || spB > 0.0005) {
            const l0 = Math.max(r, g, b);
            const invS = 1 / Math.max(1 - l0 * 0.97, 0.03);
            const hr = r * invS + spR * extEmitBoost;
            const hg = g * invS + spG * extEmitBoost;
            const hb = b * invS + spB * extEmitBoost;
            const l1 = Math.max(hr, hg, hb);
            const fwdS = 1 / (1 + l1 * 0.97);
            r = hr * fwdS; g = hg * fwdS; b = hb * fwdS;
          }
        }

        dst[p4] = linToByte(r);
        dst[p4 + 1] = linToByte(g);
        dst[p4 + 2] = linToByte(b);
        dst[p4 + 3] = Math.round(alpha * 255);
      }
    }
    this.extRelitCtx.putImageData(this.extRelitImg, 0, 0);
  }

  _updateInteriorRelit(L, roomAmbient, kL, kC, kR, kG, kBounce, extEmitBoost, extClusters, orbFrame) {
    const spillR = extClusters.interiorSpill.r * extEmitBoost;
    const spillG = extClusters.interiorSpill.g * extEmitBoost;
    const spillB = extClusters.interiorSpill.b * extEmitBoost;
    const orbOn = orbFrame && orbFrame.enabled && !orbFrame.isExterior;

    const key = [
      roomAmbient.toFixed(3),
      kL.toFixed(3), kC.toFixed(3), kR.toFixed(3), kG.toFixed(3), kBounce.toFixed(3),
      L.interiorDayLevel.toFixed(3),
      L.interiorDayTint.r.toFixed(3), L.interiorDayTint.g.toFixed(3), L.interiorDayTint.b.toFixed(3),
      L.nightness.toFixed(3), L.golden.toFixed(3), L.overcast.toFixed(3),
      spillR.toFixed(3), spillG.toFixed(3), spillB.toFixed(3),
      orbOn ? `${orbFrame.pos3d.x.toFixed(2)},${orbFrame.pos3d.y.toFixed(2)},${orbFrame.pos3d.z.toFixed(2)},${orbFrame.intensity.toFixed(2)},${orbFrame.color.r.toFixed(2)},${orbFrame.color.g.toFixed(2)},${orbFrame.color.b.toFixed(2)}` : "0",
    ].join("|");
    if (key === this.lastIntKey) return false;
    this.lastIntKey = key;
    this.lastRecKey = "";

    const [fLr, fLg, fLb] = filamentRGB(kL);
    const [fCr, fCg, fCb] = filamentRGB(kC);
    const [fRr, fRg, fRb] = filamentRGB(kR);
    const [fGr, fGg, fGb] = filamentRGB(kG);

    const dimLr = Math.min(fLr - 1, 0), dimLg = Math.min(fLg - 1, 0), dimLb = Math.min(fLb - 1, 0);
    const dimCr = Math.min(fCr - 1, 0), dimCg = Math.min(fCg - 1, 0), dimCb = Math.min(fCb - 1, 0);
    const dimRr = Math.min(fRr - 1, 0), dimRg = Math.min(fRg - 1, 0), dimRb = Math.min(fRb - 1, 0);
    const dimGr = Math.min(fGr - 1, 0), dimGg = Math.min(fGg - 1, 0), dimGb = Math.min(fGb - 1, 0);
    const dimB = Math.min(kBounce - 1, 0);

    const daySR = L.interiorDayTint.r * L.interiorDayLevel;
    const daySG = L.interiorDayTint.g * L.interiorDayLevel;
    const daySB = L.interiorDayTint.b * L.interiorDayLevel;
    const dayFloorR = Math.min(daySR, 1), dayFloorG = Math.min(daySG, 1), dayFloorB = Math.min(daySB, 1);
    const boostDayR = Math.max(daySR - 1, 0), boostDayG = Math.max(daySG - 1, 0), boostDayB = Math.max(daySB - 1, 0);

    const boostL = Math.max(kL - 1, 0);
    const boostC = Math.max(kC - 1, 0);
    const boostR = Math.max(kR - 1, 0);
    const boostG = Math.max(kG - 1, 0);
    const anyBoost = (boostL + boostC + boostR + boostG + boostDayR + boostDayG + boostDayB) > 0.0005;

    const night = L.nightness;
    const goldenEff = L.golden * (1 - L.overcast * 0.75);
    const wrapScale = night * 0.85 + L.overcast * 0.20;
    const hasSpill = spillR > 0.005 || spillG > 0.005 || spillB > 0.005;

    const ambPow = Math.pow(clamp(roomAmbient, 0, 1.25), 1.38);
    const dayRoomScale = lerp(0.24, 1.0, Math.pow(clamp(roomAmbient, 0, 1.25), 0.95));
    const tAmbWarm = smoothstep(0.0, 0.42, roomAmbient);
    const rTintR = lerp(1.0, lerp(0.64, 1.05, tAmbWarm), night);
    const rTintG = lerp(1.0, lerp(0.78, 0.90, tAmbWarm), night);
    const rTintB = lerp(1.0, lerp(1.08, 0.74, tAmbWarm), night);

    const isExactOrig =
      Math.abs(roomAmbient - 1) < 0.002 &&
      Math.abs(kL - 1) < 0.002 &&
      Math.abs(kC - 1) < 0.002 &&
      Math.abs(kR - 1) < 0.002 &&
      Math.abs(kG - 1) < 0.002 &&
      Math.abs(daySR - 1) < 0.02 &&
      Math.abs(daySG - 1) < 0.02 &&
      Math.abs(daySB - 1) < 0.02 &&
      night < 0.002 &&
      goldenEff < 0.005 &&
      L.overcast < 0.002 &&
      !hasSpill &&
      !orbOn;

    const orig = this.origRGBA;
    const alphaArr = this.intAlpha;
    const dst = this.intImg.data;
    const nPix = WORK_W * WORK_H;

    if (isExactOrig) {
      for (let i = 0; i < nPix; i++) {
        const p4 = i * 4;
        const a = alphaArr[i];
        if (a === 0) {
          dst[p4] = 0; dst[p4 + 1] = 0; dst[p4 + 2] = 0; dst[p4 + 3] = 0;
        } else {
          dst[p4] = orig[p4]; dst[p4 + 1] = orig[p4 + 1]; dst[p4 + 2] = orig[p4 + 2]; dst[p4 + 3] = a;
        }
      }
      for (let k = 0; k < this.ttCount; k++) {
        const p4 = this.ttPixIdx[k] * 4;
        this.ttBaseR[k] = SRGB_TO_LIN[orig[p4]];
        this.ttBaseG[k] = SRGB_TO_LIN[orig[p4 + 1]];
        this.ttBaseB[k] = SRGB_TO_LIN[orig[p4 + 2]];
      }
      this.intCtx.putImageData(this.intImg, 0, 0);
      this.turntableApplied = false;
      return true;
    }

    const lL = this.lLeft, lC = this.lCenter, lR = this.lRight, lG = this.lGlobe, lB = this.lBounce, lD = this.lDay;
    const nearWinX = this.nearWinX, faceWin = this.faceWin, inLeafEdge = this.inLeafEdge;
    const intNx = this.intNx, intNy = this.intNy, intNz = this.intNz;
    const intZ = this.intZ, intRough = this.intRough, intF0 = this.intF0, frameMask = this.frameMask;

    const orbPx = orbOn ? orbFrame.pos3d.x : 0;
    const orbPy = orbOn ? orbFrame.pos3d.y : 0;
    const orbPz = orbOn ? orbFrame.pos3d.z : -1.6;
    const orbZPos = -orbPz;
    const orbUvX = orbOn ? orbFrame.uv.x : 0.5;
    const orbUvY = orbOn ? orbFrame.uv.y : 0.5;
    const orbCR = orbOn ? orbFrame.color.r : 1;
    const orbCG = orbOn ? orbFrame.color.g : 0.7;
    const orbCB = orbOn ? orbFrame.color.b : 0.4;
    const orbInt = orbOn ? orbFrame.intensity : 0;
    const perspR = 2.0 / Math.max(orbZPos, 0.6);

    for (let y = 0; y < WORK_H; y++) {
      const pv = 1 - (y + 0.5) / WORK_H;
      const vigY = pv - 0.5;
      const rowOff = y * WORK_W;
      for (let x = 0; x < WORK_W; x++) {
        const i = rowOff + x;
        const aByte = alphaArr[i];
        const p4 = i * 4;
        if (aByte === 0) {
          dst[p4] = 0; dst[p4 + 1] = 0; dst[p4 + 2] = 0; dst[p4 + 3] = 0;
          continue;
        }
        const p3 = i * 3;
        const pR = SRGB_TO_LIN[orig[p4]];
        const pG = SRGB_TO_LIN[orig[p4 + 1]];
        const pB = SRGB_TO_LIN[orig[p4 + 2]];

        const llR = SRGB_TO_LIN[lL[p3]], llG = SRGB_TO_LIN[lL[p3 + 1]], llB = SRGB_TO_LIN[lL[p3 + 2]];
        const lcR = SRGB_TO_LIN[lC[p3]], lcG = SRGB_TO_LIN[lC[p3 + 1]], lcB = SRGB_TO_LIN[lC[p3 + 2]];
        const lrR = SRGB_TO_LIN[lR[p3]], lrG = SRGB_TO_LIN[lR[p3 + 1]], lrB = SRGB_TO_LIN[lR[p3 + 2]];
        const lgR = SRGB_TO_LIN[lG[p3]], lgG = SRGB_TO_LIN[lG[p3 + 1]], lgB = SRGB_TO_LIN[lG[p3 + 2]];
        const lbR = SRGB_TO_LIN[lB[p3]], lbG = SRGB_TO_LIN[lB[p3 + 1]], lbB = SRGB_TO_LIN[lB[p3 + 2]];
        const ldR = SRGB_TO_LIN[lD[p3]], ldG = SRGB_TO_LIN[lD[p3 + 1]], ldB = SRGB_TO_LIN[lD[p3 + 2]];

        // Exact additive-safe decomposition matching WebGPU/WebGL2 TSL shader
        const noLmpR = Math.max(pR - llR - lcR - lrR - lgR - lbR, 0);
        const noLmpG = Math.max(pG - llG - lcG - lrG - lgG - lbG, 0);
        const noLmpB = Math.max(pB - llB - lcB - lrB - lgB - lbB, 0);

        const dLmpR = Math.max(pR + llR * dimLr + lcR * dimCr + lrR * dimRr + lgR * dimGr + lbR * dimB, 0);
        const dLmpG = Math.max(pG + llG * dimLg + lcG * dimCg + lrG * dimRg + lgG * dimGg + lbG * dimB, 0);
        const dLmpB = Math.max(pB + llB * dimLb + lcB * dimCb + lrB * dimRb + lgB * dimGb + lbB * dimB, 0);

        const cLmpR = Math.max(dLmpR - noLmpR, 0);
        const cLmpG = Math.max(dLmpG - noLmpG, 0);
        const cLmpB = Math.max(dLmpB - noLmpB, 0);

        const dayEffR = Math.min(ldR, noLmpR);
        const dayEffG = Math.min(ldG, noLmpG);
        const dayEffB = Math.min(ldB, noLmpB);

        const fillR = Math.max(noLmpR - dayEffR, 0);
        const fillG = Math.max(noLmpG - dayEffG, 0);
        const fillB = Math.max(noLmpB - dayEffB, 0);

        const nw = nearWinX[i];
        const fw = faceWin[i];
        const skyLeakFloor = 0.009 + nw * (0.014 + fw * 0.026);
        const nightRoomScale = lerp(skyLeakFloor, 0.54, ambPow);
        const roomMul = lerp(dayRoomScale, nightRoomScale, night);

        let r = fillR * roomMul * rTintR + dayEffR * dayFloorR + cLmpR;
        let g = fillG * roomMul * rTintG + dayEffG * dayFloorG + cLmpG;
        let b = fillB * roomMul * rTintB + dayEffB * dayFloorB + cLmpB;

        if (anyBoost) {
          const br = llR * boostL + lcR * boostC + lrR * boostR + lgR * boostG + dayEffR * boostDayR;
          const bg = llG * boostL + lcG * boostC + lrG * boostR + lgG * boostG + dayEffG * boostDayG;
          const bb = llB * boostL + lcB * boostC + lrB * boostR + lgB * boostG + dayEffB * boostDayB;
          if (br > 0.0005 || bg > 0.0005 || bb > 0.0005) {
            const l0 = Math.max(r, g, b);
            const invS = 1 / Math.max(1 - l0 * 0.97, 0.03);
            const hr = r * invS + br, hg = g * invS + bg, hb = b * invS + bb;
            const fwdS = 1 / (1 + Math.max(hr, hg, hb) * 0.97);
            r = hr * fwdS; g = hg * fwdS; b = hb * fwdS;
          }
        }

        const fm = frameMask[i];
        const nonFrame = 1 - fm * 0.97;
        if (nw > 0.001) {
          if (goldenEff > 0.001) {
            const gb = goldenEff * nw * fw * nonFrame * 0.52;
            r += r * 0.92 * gb;
            g += g * 0.36 * gb;
            b += b * 0.06 * gb;
          }
          if (night > 0.001) {
            const moonRim = night * nw * fw * nonFrame * 0.018;
            r += 0.28 * moonRim; g += 0.44 * moonRim; b += 0.82 * moonRim;
          }
        }

        // 3D Interior Exterior Light Spill + Mouse-Movable 3D Light Orb
        if (hasSpill || orbOn) {
          const pu = (x + 0.5) / WORK_W;
          const zM = intZ[i];
          const px3 = (pu - 0.5) * FULL_W_UNIT * zM;
          const py3 = (pv - 0.5) * FULL_H_UNIT * zM;
          const pz3 = -zM;
          const vLen = Math.hypot(px3, py3, pz3) || 1;
          const vx = -px3 / vLen, vy = -py3 / vLen, vz = -pz3 / vLen;
          const nx = intNx[i], ny = intNy[i], nz = intNz[i];
          const rough = intRough[i], f0 = intF0[i];

          const albR = Math.pow(Math.max(lerp(noLmpR, pR, 0.28), 0.025), 0.86);
          const albG = Math.pow(Math.max(lerp(noLmpG, pG, 0.28), 0.025), 0.86);
          const albB = Math.pow(Math.max(lerp(noLmpB, pB, 0.28), 0.025), 0.86);

          let addR = 0, addG = 0, addB = 0;

          if (hasSpill) {
            const dx = -1.32 - px3, dy = 0.58 - py3, dz = -3.15 - pz3;
            const dist = Math.hypot(dx, dy, dz) || 0.2;
            const lx = dx / dist, ly = dy / dist, lz = dz / dist;
            const winReach = smoothstep(0.68, 0.10, pu);
            const att = (1 / (dist * dist * 1.85 + 0.55)) * winReach;
            const ndl = Math.max(nx * lx + ny * ly + nz * lz, 0) + 0.03;
            const sm = 1 - fm * 0.84;
            const dG = ndl * att * sm * 0.34;
            const sG = ggxScalar(nx, ny, nz, vx, vy, vz, lx, ly, lz, rough, f0) * att * sm * 0.42;
            addR += spillR * (albR * dG + sG);
            addG += spillG * (albG * dG + sG);
            addB += spillB * (albB * dG + sG);
          }

          if (orbOn) {
            const dx = orbPx - px3, dy = orbPy - py3, dz = orbPz - pz3;
            const dist = Math.hypot(dx, dy, dz) || 0.04;
            const lx = dx / dist, ly = dy / dist, lz = dz / dist;

            // Fast 8-step depth contact shadow raymarch in Canvas 2D!
            let oShad = 1.0;
            const marchScale = Math.min(1.0, 2.2 / Math.max(dist, 0.1));
            for (let s = 1; s <= 8; s++) {
              const t = s / 8;
              const sx3 = px3 + dx * marchScale * t;
              const sy3 = py3 + dy * marchScale * t;
              const szRay = Math.max(-(pz3 + dz * marchScale * t), 0.25);
              const su = 0.5 + sx3 / (szRay * FULL_W_UNIT);
              const sv = 0.5 + sy3 / (szRay * FULL_H_UNIT);
              if (su > 0.003 && su < 0.997 && sv > 0.003 && sv < 0.997) {
                const sxi = clamp((su * WORK_W) | 0, 0, WORK_W - 1);
                const syi = clamp(((1 - sv) * WORK_H) | 0, 0, WORK_H - 1);
                const dzHit = szRay - intZ[syi * WORK_W + sxi];
                if (dzHit > 0.038 && dzHit < 0.88) {
                  const hit = smoothstep(0.038, 0.135, dzHit) * smoothstep(0.88, 0.28, dzHit);
                  oShad *= 1 - hit * 0.46 * smoothstep(1.0, 0.82, t);
                }
              }
            }

            const att = 1 / (dist * dist * 1.45 + 0.16);
            const rawDot = nx * lx + ny * ly + nz * lz;
            const ndl = Math.max(rawDot, 0) + Math.max((rawDot + 0.10) / 1.10, 0) * 0.12;
            const dG = ndl * att * oShad * orbInt * 1.65;
            const sG = ggxScalar(nx, ny, nz, vx, vy, vz, lx, ly, lz, rough, f0) * att * oShad * orbInt * 1.38;

            const isCounter = smoothstep(0.72, 0.90, ny) * smoothstep(0.54, 0.44, pv);
            let rG = 0;
            if (isCounter > 0.01 && pv < orbUvY + 0.02) {
              const dxO = Math.abs(pu - orbUvX) * ASPECT;
              const dyO = Math.abs(pv - orbUvY);
              rG = Math.exp(dxO * -28) * Math.exp(dyO * -3.2) * isCounter * smoothstep(orbUvY + 0.02, orbUvY - 0.06, pv) * oShad * orbInt * 0.55;
            }

            addR += orbCR * (albR * dG + sG + rG);
            addG += orbCG * (albG * dG + sG + rG);
            addB += orbCB * (albB * dG + sG + rG);

            // Visible depth-occluded luminous orb + halo
            const dScr = Math.hypot((pu - orbUvX) * ASPECT, pv - orbUvY);
            if (dScr < 0.32 * perspR) {
              const inFront = smoothstep(-0.08, 0.10, zM - orbZPos);
              const core = Math.exp((dScr / perspR) * -92) * 3.2 * inFront;
              const halo = Math.exp((dScr / perspR) * -18) * 0.52 * (0.25 + inFront * 0.75);
              addR += (orbCR * halo + lerp(orbCR, 1.0, 0.72) * core) * orbInt;
              addG += (orbCG * halo + lerp(orbCG, 0.98, 0.72) * core) * orbInt;
              addB += (orbCB * halo + lerp(orbCB, 0.94, 0.72) * core) * orbInt;
            }
          }

          if (addR > 0.0005 || addG > 0.0005 || addB > 0.0005) {
            const l0 = Math.max(r, g, b);
            const invS = 1 / Math.max(1 - l0 * 0.97, 0.03);
            const hr = r * invS + addR, hg = g * invS + addG, hb = b * invS + addB;
            const fwdS = 1 / (1 + Math.max(hr, hg, hb) * 0.97);
            r = hr * fwdS; g = hg * fwdS; b = hb * fwdS;
          }
        }

        // VFX leaf edge un-premultiplication
        if (aByte < 254 && wrapScale > 0.005) {
          const a = aByte / 255;
          const dw = (1 - a) * wrapScale;
          r = Math.max(r - 0.24 * dw, r * 0.22);
          g = Math.max(g - 0.25 * dw, g * 0.22);
          b = Math.max(b - 0.27 * dw, b * 0.22);
          const edgeMul = 1 - inLeafEdge[i] * night * 0.22;
          r *= edgeMul; g *= edgeMul; b *= edgeMul;
        }

        // Subtle night vignette (0 at midday!)
        if (night > 0.002) {
          const vx = ((x + 0.5) / WORK_W - 0.5) * 1.15;
          const vig = clamp(1 - (vx * vx + vigY * vigY) * 0.28 * night, 0.65, 1.0);
          r *= vig; g *= vig; b *= vig;
        }

        dst[p4] = linToByte(r);
        dst[p4 + 1] = linToByte(g);
        dst[p4 + 2] = linToByte(b);
        dst[p4 + 3] = aByte;
      }
    }

    for (let k = 0; k < this.ttCount; k++) {
      const p4 = this.ttPixIdx[k] * 4;
      this.ttBaseR[k] = SRGB_TO_LIN[dst[p4]];
      this.ttBaseG[k] = SRGB_TO_LIN[dst[p4 + 1]];
      this.ttBaseB[k] = SRGB_TO_LIN[dst[p4 + 2]];
    }

    this.intCtx.putImageData(this.intImg, 0, 0);
    this.turntableApplied = false;
    return true;
  }

  _updateTurntablePixels(L, roomAmbient, kC, kR, kG, kBounce, extEmitBoost, extClusters, recAngle, recSpeed) {
    const isMoved = clamp(Math.abs(recAngle) * 100 + recSpeed * 10, 0, 1);
    if (isMoved < 0.001 && !this.turntableApplied) return;

    const key = `${recAngle.toFixed(4)}|${recSpeed.toFixed(3)}|${roomAmbient.toFixed(2)}|${kR.toFixed(2)}|${kC.toFixed(2)}|${kG.toFixed(2)}`;
    if (key === this.lastRecKey) return;
    this.lastRecKey = key;

    const dst = this.intImg.data;
    const count = this.ttCount;
    const pixIdx = this.ttPixIdx;

    if (isMoved < 0.001) {
      for (let k = 0; k < count; k++) {
        const p4 = pixIdx[k] * 4;
        dst[p4] = linToByte(this.ttBaseR[k]);
        dst[p4 + 1] = linToByte(this.ttBaseG[k]);
        dst[p4 + 2] = linToByte(this.ttBaseB[k]);
      }
      this.intCtx.putImageData(this.intImg, 0, 0, 730, 415, 495, 192);
      this.turntableApplied = false;
      return;
    }

    const [fRr, fRg, fRb] = filamentRGB(kR);
    const [fCr, fCg, fCb] = filamentRGB(kC);
    const [fGr, fGg, fGb] = filamentRGB(kG);

    const night = L.nightness;
    const ambPow = Math.pow(clamp(roomAmbient, 0, 1.25), 1.38);
    const dayRoomScale = lerp(0.24, 1.0, Math.pow(clamp(roomAmbient, 0, 1.25), 0.95));
    const roomMul = lerp(dayRoomScale, lerp(0.015, 0.54, ambPow), night);
    const tAmbWarm = smoothstep(0.0, 0.42, roomAmbient);
    const rTintR = lerp(1.0, lerp(0.64, 1.05, tAmbWarm), night);
    const rTintG = lerp(1.0, lerp(0.78, 0.90, tAmbWarm), night);
    const rTintB = lerp(1.0, lerp(1.08, 0.74, tAmbWarm), night);

    const dayMix = 0.35 + L.interiorDayLevel * 0.65;
    const spR = extClusters.interiorSpill.r * extEmitBoost;
    const spG = extClusters.interiorSpill.g * extEmitBoost;
    const spB = extClusters.interiorSpill.b * extEmitBoost;

    const litR = 0.14 * roomMul * rTintR * dayMix + fRr * 0.65 + fCr * 0.10 + fGr * 0.07 + 0.04 * kBounce + spR * 0.14;
    const litG = 0.14 * roomMul * rTintG * dayMix + fRg * 0.65 + fCg * 0.10 + fGg * 0.07 + 0.04 * kBounce + spG * 0.14;
    const litB = 0.14 * roomMul * rTintB * dayMix + fRb * 0.65 + fCb * 0.10 + fGb * 0.07 + 0.04 * kBounce + spB * 0.14;

    const blurArc = clamp(recSpeed * 0.010, 0, 0.036);
    const taps = blurArc > 0.002 ? [-blurArc, 0, blurArc] : [0];
    const invTaps = 1 / taps.length;
    const cosA = taps.map((o) => Math.cos(recAngle + o));
    const sinA = taps.map((o) => Math.sin(recAngle + o));

    const disc = this.discRGBA;
    const dSize = this.discSize;
    const dMax = dSize - 1;
    const xdArr = this.ttXd, ydArr = this.ttYd, bwArr = this.ttBlendW;
    const bR = this.ttBaseR, bG = this.ttBaseG, bB = this.ttBaseB;

    for (let k = 0; k < count; k++) {
      const xd = xdArr[k], yd = ydArr[k];
      let rr = 0, rg = 0, rb = 0;
      for (let t = 0; t < taps.length; t++) {
        const ca = cosA[t], sa = sinA[t];
        const xr = xd * ca + yd * sa;
        const yr = -xd * sa + yd * ca;
        const du = clamp(xr / 2.06 + 0.5, 0, 0.999);
        const dv = clamp(0.5 + yr / 2.06, 0, 0.999);
        const tx = (du * dMax) | 0;
        const ty = (dv * dMax) | 0;
        const di = (ty * dSize + tx) * 4;
        rr += SRGB_TO_LIN[disc[di]];
        rg += SRGB_TO_LIN[disc[di + 1]];
        rb += SRGB_TO_LIN[disc[di + 2]];
      }
      rr *= invTaps; rg *= invTaps; rb *= invTaps;

      const vR = rr * litR;
      const vG = rg * litG;
      const vB = rb * litB;

      const w = bwArr[k] * isMoved;
      const p4 = pixIdx[k] * 4;
      dst[p4] = linToByte(lerp(bR[k], vR, w));
      dst[p4 + 1] = linToByte(lerp(bG[k], vG, w));
      dst[p4 + 2] = linToByte(lerp(bB[k], vB, w));
    }

    this.intCtx.putImageData(this.intImg, 0, 0, 730, 415, 495, 192);
    this.turntableApplied = true;
  }

  _updateGlassRefl(kL, nightness) {
    const key = `${kL.toFixed(3)}|${nightness.toFixed(2)}`;
    if (key === this.lastGlassKey) return;
    this.lastGlassKey = key;

    const src = this.glassReflRGBA;
    const dst = this.glassTintImg.data;
    const t = clamp(kL, 0, 1);
    const boost = 1 + nightness * 0.28;
    const wR = lerp(1.15, 1.0, t) * kL * boost;
    const wG = lerp(0.52, 1.0, t) * kL * boost;
    const wB = lerp(0.18, 1.0, t) * kL * boost;

    for (let i = 0; i < EXT_W * EXT_H * 4; i += 4) {
      const sr = src[i], sg = src[i + 1], sb = src[i + 2];
      if (sr === 0 && sg === 0 && sb === 0) {
        dst[i] = 0; dst[i + 1] = 0; dst[i + 2] = 0; dst[i + 3] = 255;
        continue;
      }
      dst[i] = linToByte(SRGB_TO_LIN[sr] * wR);
      dst[i + 1] = linToByte(SRGB_TO_LIN[sg] * wG);
      dst[i + 2] = linToByte(SRGB_TO_LIN[sb] * wB);
      dst[i + 3] = 255;
    }
    this.glassTintCtx.putImageData(this.glassTintImg, 0, 0);
  }

  _drawLayer0Sky(ctx, L, simTime) {
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#080706";
    ctx.fillRect(0, 0, WORK_W, WORK_H);

    const skyW = Math.ceil(WORK_W * 0.22);
    const skyH = Math.ceil(WORK_H * 0.30);

    const extSrcW = Math.round((EXT_W / WORK_W) * this.images.extClean.naturalWidth);
    const extSrcH = Math.round((EXT_H / WORK_H) * this.images.extClean.naturalHeight);
    if (L.relightBlend <= 0.002) {
      ctx.drawImage(this.images.extClean, 0, 0, extSrcW, extSrcH, 0, 0, EXT_W, EXT_H);
      return;
    }

    const grad = ctx.createLinearGradient(0, 0, 0, skyH);
    grad.addColorStop(0, colorToCss(L.skyZenith));
    grad.addColorStop(1, colorToCss(L.skyHorizon));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, EXT_W, EXT_H);

    const sunVis = (1 - L.overcast * 0.85) * (1 - L.nightness);
    if (sunVis > 0.01) {
      const sx = L.sunUv.x * WORK_W;
      const sy = (1 - L.sunUv.y) * WORK_H;
      const rad = WORK_H * 0.26;
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const sg = ctx.createRadialGradient(sx, sy, 2, sx, sy, rad);
      sg.addColorStop(0.0, colorToCss(L.sunCol, Math.min(1, sunVis * 0.95)));
      sg.addColorStop(0.16, colorToCss(L.sunCol, Math.min(1, sunVis * 0.55)));
      sg.addColorStop(0.5, colorToCss(L.sunCol, Math.min(1, sunVis * 0.18)));
      sg.addColorStop(1.0, "rgba(0,0,0,0)");
      ctx.fillStyle = sg;
      ctx.fillRect(0, 0, EXT_W, EXT_H);
      ctx.restore();
    }

    ctx.save();
    const cloudOpacity = lerp(0.24, 0.56, L.overcast);
    const cCol = {
      r: lerp(L.skyHorizon.r * 1.12 + L.sunCol.r * 0.22, L.skyZenith.r * 0.72, L.overcast * 0.7),
      g: lerp(L.skyHorizon.g * 1.12 + L.sunCol.g * 0.22, L.skyZenith.g * 0.72, L.overcast * 0.7),
      b: lerp(L.skyHorizon.b * 1.12 + L.sunCol.b * 0.22, L.skyZenith.b * 0.72, L.overcast * 0.7),
    };
    for (let i = 0; i < 6; i++) {
      const cx = ((i * 68 + simTime * (4.5 + i * 0.7)) % (skyW + 120)) - 60;
      const cy = 22 + (i % 3) * 38;
      const rx = 56 + (i % 3) * 26;
      const ry = 16 + (i % 2) * 10;
      const cg = ctx.createRadialGradient(cx, cy, 4, cx, cy, rx);
      cg.addColorStop(0, colorToCss(cCol, cloudOpacity));
      cg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    const starVis = L.nightness * (1 - L.overcast);
    if (starVis > 0.02) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      for (const st of this.stars) {
        const tw = 0.6 + 0.4 * Math.sin(simTime * 2.5 + st.phase);
        const a = clamp(st.bright * tw * starVis, 0, 1);
        ctx.fillStyle = `rgba(218,232,255,${a.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(st.x, st.y, st.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    if (L.relightBlend < 0.995) {
      ctx.save();
      ctx.globalAlpha = 1 - L.relightBlend;
      ctx.drawImage(this.images.extClean, 0, 0, extSrcW, extSrcH, 0, 0, EXT_W, EXT_H);
      ctx.restore();
    }
  }

  _drawLayer2Rain(ctx, L, simTime, rainAmt, extEmitBoost, streetLampOn) {
    if (rainAmt <= 0.005) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, Math.ceil(WORK_W * 0.29), Math.ceil(WORK_H * 0.49));
    ctx.clip();
    ctx.globalCompositeOperation = "lighter";
    ctx.lineCap = "round";

    const slX = (132 / 2720) * WORK_W;
    const slY = (297 / 1530) * WORK_H;
    const dayScale = 0.075 + 0.85 * (1 - L.nightness);
    const baseR = (L.skyHorizon.r * 0.85 * 0.58 + 0.44 * 0.42) * dayScale + L.sunCol.r * 0.28;
    const baseG = (L.skyHorizon.g * 0.85 * 0.58 + 0.56 * 0.42) * dayScale + L.sunCol.g * 0.28;
    const baseB = (L.skyHorizon.b * 0.85 * 0.58 + 0.74 * 0.42) * dayScale + L.sunCol.b * 0.28;

    for (let layer = 0; layer < 8; layer++) {
      const depthFrac = layer / 7;
      const planeClose = 1 - depthFrac * 0.88;
      const slant = 0.10 + depthFrac * 0.03;
      const fallSpeed = 2.6 / (0.55 + depthFrac * 1.65);
      const cols = Math.round(14 + depthFrac * 34);
      const rows = Math.round(3 + depthFrac * 7);
      const streakPx = (34 - depthFrac * 19) * (0.75 + rainAmt * 0.35);
      const lineW = lerp(1.55, 0.72, depthFrac);
      const alphaBase = lerp(0.28, 0.11, depthFrac) * clamp(rainAmt, 0, 1.3);
      ctx.lineWidth = lineW * 0.85;

      for (let c = 0; c < cols; c++) {
        for (let r = 0; r < rows; r++) {
          const rnd = hash21(c + layer * 13.7, r + layer * 29.3);
          const threshold = 0.76 - rainAmt * 0.44;
          if (rnd < threshold) continue;
          const rnd2 = hash21(c + 71.3, r + layer * 11.1);
          const fy = fract((r + rnd2 + simTime * fallSpeed * 0.36) / rows);
          const y = fy * WORK_H * 0.50;
          const xBase = ((c + 0.2 + rnd * 0.6) / cols) * WORK_W * 0.30;
          const x = xBase - (y / WORK_H) * slant * WORK_W * 0.55;
          if (x < -10 || x > EXT_W - 1 || y < -20 || y > EXT_H - 1) continue;

          const ex = clamp(x | 0, 0, EXT_W - 1);
          const ey = clamp(y | 0, 0, EXT_H - 1);
          const ed = this.extDepth[ey * EXT_W + ex];
          const vis = smoothstep(ed - 0.12, ed + 0.08, planeClose);
          if (vis <= 0.04) continue;

          const dx = ((x - slX) / WORK_W) * ASPECT;
          const dy = (y - slY) / WORK_H;
          const slDist = Math.hypot(dx, dy);
          const slScat = Math.exp(slDist * -9.0) * streetLampOn * extEmitBoost * 2.4 * (0.7 + depthFrac * 0.75);

          const cr = baseR + 1.0 * slScat;
          const cg = baseG + 0.78 * slScat;
          const cb = baseB + 0.48 * slScat;
          const alpha = clamp(alphaBase * vis * (0.65 + rnd2 * 0.5), 0, 0.9);

          ctx.strokeStyle = `rgba(${linToByte(cr)},${linToByte(cg)},${linToByte(cb)},${alpha.toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x - streakPx * slant * 1.15, y + streakPx);
          ctx.stroke();
        }
      }
    }
    ctx.restore();
  }

  _drawLayer2Snow(ctx, L, simTime, snowAmt, extEmitBoost, streetLampOn) {
    if (snowAmt <= 0.005) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, Math.ceil(WORK_W * 0.29), Math.ceil(WORK_H * 0.49));
    ctx.clip();

    const slX = (132 / 2720) * WORK_W;
    const slY = (297 / 1530) * WORK_H;
    const snowScale = smoothstep(0.0, 0.08, snowAmt);
    const dayScale = 0.24 + 0.76 * (1 - L.nightness);
    const baseR = lerp(0.95, L.skyHorizon.r * 1.25, 0.35) * dayScale + L.sunCol.r * 0.25;
    const baseG = lerp(0.97, L.skyHorizon.g * 1.25, 0.35) * dayScale + L.sunCol.g * 0.25;
    const baseB = lerp(1.00, L.skyHorizon.b * 1.25, 0.35) * dayScale + L.sunCol.b * 0.25;

    for (const f of this.snowflakes) {
      const flakeRank = fract(f.phase * 0.15915);
      const densityGate = smoothstep(flakeRank - 0.08, flakeRank + 0.05, clamp(snowAmt * 0.88, 0, 1.05));
      if (densityGate <= 0.02) continue;

      const ySpan = f.zh * 0.56;
      const yNorm = fract((f.sy0 - simTime * f.fallSpeed) / ySpan);
      const yWorld = yNorm * ySpan;

      const breeze = simTime * 0.075 * (0.6 + f.dist * 0.08);
      const swayX = Math.sin(simTime * f.swayFreq + f.phase) * f.swayAmp +
        Math.cos(simTime * f.swayFreq * 0.53 + f.phase * 1.7) * f.swayAmp * 0.45;
      const xSpan = f.zw * 0.36;
      const xWorld = fract((f.sx + breeze + f.zw * 0.53) / xSpan) * xSpan - f.zw * 0.53 + swayX;

      const ndcX = xWorld / (f.zw * 0.5);
      const ndcY = yWorld / (f.zh * 0.5);
      const px = (ndcX * 0.5 + 0.5) * WORK_W;
      const py = (0.5 - ndcY * 0.5) * WORK_H;
      if (px < -30 || px > EXT_W + 20 || py < -30 || py > EXT_H + 20) continue;

      const ex = clamp(px | 0, 0, EXT_W - 1);
      const ey = clamp(py | 0, 0, EXT_H - 1);
      const ed = this.extDepth[ey * EXT_W + ex];
      const flakeClose = 1 - f.depthFrac * 0.86;
      const notBehindBldg = smoothstep(ed - 0.14, ed + 0.08, flakeClose);
      if (notBehindBldg <= 0.04) continue;

      const dofScale = lerp(2.15, 0.82, smoothstep(0.0, 0.42, f.depthFrac));
      const worldRadius = f.size3d * dofScale * snowScale;
      const pxRadius = Math.max(1.2, (worldRadius / f.zh) * WORK_H * 1.15);

      const alphaDepth = lerp(0.62, 0.88, smoothstep(0.0, 0.35, f.depthFrac)) *
        lerp(1.0, 0.45, smoothstep(0.55, 1.0, f.depthFrac));
      const alpha = clamp(notBehindBldg * densityGate * alphaDepth * clamp(snowAmt, 0, 1), 0, 0.92);
      if (alpha <= 0.02) continue;

      const dx = ((px - slX) / WORK_W) * ASPECT;
      const dy = (py - slY) / WORK_H;
      const slLight = Math.exp(Math.hypot(dx, dy) * -8.5) * streetLampOn * extEmitBoost * 1.45;
      const cr = lerp(baseR + slLight, L.skyHorizon.r * 0.9 + baseR * 0.3, f.depthFrac * 0.32);
      const cg = lerp(baseG + slLight * 0.78, L.skyHorizon.g * 0.9 + baseG * 0.3, f.depthFrac * 0.32);
      const cb = lerp(baseB + slLight * 0.48, L.skyHorizon.b * 0.9 + baseB * 0.3, f.depthFrac * 0.32);

      const spriteIdx = f.depthFrac < 0.33 ? 0 : f.depthFrac < 0.66 ? 1 : 2;
      if (slLight > 0.12) {
        const g = ctx.createRadialGradient(px, py, pxRadius * 0.1, px, py, pxRadius);
        g.addColorStop(0, `rgba(${linToByte(cr)},${linToByte(cg)},${linToByte(cb)},${alpha.toFixed(3)})`);
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, pxRadius, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.globalAlpha = alpha * clamp((cr + cg + cb) / 2.2, 0.35, 1.0);
        const d = pxRadius * 2;
        ctx.drawImage(this.snowSprites[spriteIdx], px - pxRadius, py - pxRadius, d, d);
      }
    }
    ctx.restore();
  }

  _drawLayer3Glass(ctx, L, simTime, kL, rainAmt, snowAmt) {
    if (kL > 0.005) {
      this._updateGlassRefl(kL, L.nightness);
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.drawImage(this.glassTintCanvas, 0, 0);
      ctx.restore();
    }

    if (rainAmt > 0.01) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const col = L.nightness > 0.4
        ? `rgba(240,198,136,${(0.22 * rainAmt).toFixed(3)})`
        : `rgba(210,224,242,${(0.20 * rainAmt).toFixed(3)})`;
      ctx.fillStyle = col;
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.1;
      for (let i = 0; i < 28; i++) {
        const r1 = hash21(i * 11.7, 3.1);
        const r2 = hash21(i * 23.3, 17.9);
        const x = (0.015 + r1 * 0.25) * WORK_W;
        const y = fract(r2 + simTime * (0.045 + r1 * 0.055)) * WORK_H * 0.45;
        ctx.beginPath();
        ctx.arc(x, y, 1.5 + r2 * 1.1, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(x, y - 16 - r1 * 18);
        ctx.lineTo(x, y);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (snowAmt > 0.01) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      const fAlpha = clamp(snowAmt * (0.07 + 0.08 * (1 - L.nightness)), 0, 0.16);
      const fg = ctx.createRadialGradient(0, 0, 10, 0, 0, 170);
      fg.addColorStop(0, `rgba(185,212,245,${fAlpha.toFixed(3)})`);
      fg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = fg;
      ctx.fillRect(0, 0, EXT_W, EXT_H);
      ctx.restore();
    }
  }

  render({
    L, simTime, rainAmt, snowAmt, roomAmbient, kL, kC, kR, kG, kBounce,
    extEmitBoost, streetLampOn, extClusters, orbFrame, recAngle, recSpeed,
  }) {
    if (this.disposed) return;
    const ctx = this.ctx;

    // LAYER 0: Sky & Moving Sun Dome
    this._drawLayer0Sky(ctx, L, simTime);

    // LAYER 1: Pure Exterior Buildings + Normal/Depth Sun Relighting + 3D Light Sources & Spill
    this._updateExteriorRelit(L, rainAmt, snowAmt, extEmitBoost, extClusters);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.drawImage(this.extRelitCanvas, 0, 0);

    if (extEmitBoost > 0.005) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = clamp(extEmitBoost, 0, 1);
      const extScaleW = (768 / 2720) * WORK_W;
      const extScaleH = (768 / 1530) * WORK_H;
      ctx.drawImage(this.extWinRenderer.canvas, 0, 0, extScaleW, extScaleH);
      if (rainAmt > 0.05) {
        ctx.globalAlpha = clamp(extEmitBoost * rainAmt * 0.34, 0, 0.52);
        ctx.drawImage(this.extWinRenderer.canvas, 0, 420, 768, 220, 0, (530 / 1530) * WORK_H, extScaleW, (160 / 1530) * WORK_H);
      }
      ctx.restore();
    }

    // LAYER 2a: Exterior Atmospheric Depth Fog
    const fogAlpha = clamp(Math.max(rainAmt * 0.22, snowAmt * 0.26) + L.golden * 0.04 + L.nightness * 0.035, 0, 0.42);
    if (fogAlpha > 0.008) {
      ctx.save();
      const fogCol = {
        r: lerp(L.skyHorizon.r, L.extAmb.r * 1.6, 0.52),
        g: lerp(L.skyHorizon.g, L.extAmb.g * 1.6, 0.52),
        b: lerp(L.skyHorizon.b, L.extAmb.b * 1.6, 0.52),
      };
      const fg = ctx.createLinearGradient(0, 0, 0, WORK_H * 0.48);
      fg.addColorStop(0, colorToCss(fogCol, fogAlpha));
      fg.addColorStop(1, colorToCss(fogCol, fogAlpha * 0.35));
      ctx.fillStyle = fg;
      ctx.fillRect(0, 0, Math.ceil(WORK_W * 0.29), Math.ceil(WORK_H * 0.49));
      ctx.restore();
    }

    // LAYER 2b & 2c: 3D Parallax Rain & 3D Perspective Circular Bokeh Snow
    this._drawLayer2Rain(ctx, L, simTime, rainAmt, extEmitBoost, streetLampOn);
    this._drawLayer2Snow(ctx, L, simTime, snowAmt, extEmitBoost, streetLampOn);

    // LAYER 3: Interior Window Glass Assembly
    this._drawLayer3Glass(ctx, L, simTime, kL, rainAmt, snowAmt);

    // LAYER 4: Foreground Interior Jazz Bar (STRICTLY LAST -> 100% opaque wooden window frame in front of all exterior!)
    this._updateInteriorRelit(L, roomAmbient, kL, kC, kR, kG, kBounce, extEmitBoost, extClusters, orbFrame);
    this._updateTurntablePixels(L, roomAmbient, kC, kR, kG, kBounce, extEmitBoost, extClusters, recAngle, recSpeed);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.drawImage(this.intCanvas, 0, 0);
  }

  dispose() {
    this.disposed = true;
  }
}
