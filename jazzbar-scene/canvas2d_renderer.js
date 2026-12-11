/**
 * Tier-3 Real-Time Canvas 2D Software Renderer for Jazz Bar Relighting (v7 Hybrid Plan).
 * Full v7 feature parity with WebGPU & WebGL2 TSL 5-layer architecture:
 *  - Dedicated crisp exterior HQ clean + opaque 256-level sharp depth/sky/fixture mask + sharp normal
 *  - Flying-pixel fix (no blurred depth, min 3D standoff >= 4.2m) & strict depth-ordered exterior lights
 *    (Far Bldg A/B behind poles/fixtures/tree/Bldg C; glow never sits over opaque metal fixtures)
 *  - Shallow optical DoF blur applied ONLY at display AFTER exterior lighting, strictly outside!
 *  - Sharp photographic RoomFill primary night ambient + Contact-AO-protected restrained 3D ceiling sculpting
 *    + albedoEst 0.001 linear floor + transparent glassware + quadratic near-contact shadows
 */

const ASPECT = 2720 / 1530;
const WORK_W = 1280;
const WORK_H = 720;
// Exact pixel mapping of the (0..768, 0..768) exterior HQ crop inside 1280x720 Canvas 2D buffer:
const EXT_W = Math.round((768 / 2720) * WORK_W); // 361 px
const EXT_H = Math.round((768 / 1530) * WORK_H); // 361 px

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

function createBokehSprite(size, power) {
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
      const a = r >= 1.0 ? 0 : Math.exp(-r * r * power) * smoothstep(1.0, 0.06, r);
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

    // Full-frame depth (A=255 opaque!), normals, material map, and photo+geometry Contact AO / glassware / frame masks
    const normFull = extractImageData(images.normal, WORK_W, WORK_H);
    const dmFull = extractImageData(images.depthMasks, WORK_W, WORK_H);
    const matFull = extractImageData(images.material, WORK_W, WORK_H);
    const aoFull = extractImageData(images.intAoMasks, WORK_W, WORK_H);

    this.intNx = new Float32Array(nPix);
    this.intNy = new Float32Array(nPix);
    this.intNz = new Float32Array(nPix);
    this.intZ = new Float32Array(nPix);
    this.intRough = new Float32Array(nPix);
    this.intF0 = new Float32Array(nPix);
    this.contactAO = new Float32Array(nPix);
    this.glassTrans = new Float32Array(nPix);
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
        this.contactAO[i] = aoFull[p4] / 255;
        this.glassTrans[i] = aoFull[p4 + 1] / 255;
        this.frameMask[i] = aoFull[p4 + 2] / 255;
        if (a <= 0.004) continue;
        const u = (x + 0.5) / WORK_W;
        this.nearWinX[i] = smoothstep(0.60, 0.12, u);
        let nx = (normFull[p4] / 255) * 2 - 1;
        let ny = (normFull[p4 + 1] / 255) * 2 - 1;
        let nz = (normFull[p4 + 2] / 255) * 2 - 1;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        nx /= nLen; ny /= nLen; nz /= nLen;
        this.intNx[i] = nx;
        this.intNy[i] = ny;
        this.intNz[i] = nz;
        this.faceWin[i] = clamp(nx * wx + ny * wy + nz * wz, 0, 1);
        this.inLeafEdge[i] = smoothstep(0.99, 0.65, a);
      }
    }

    // 2) Exterior HQ crop region (361x361 = exact 1:1 map of 768x768 crop!)
    //    Uses dedicated NB3 HQ clean, opaque 256-level sharp depth/sky/fixture mask (ZERO premultiplied wipeout!),
    //    and sharp OpenGL normal (ZERO 17px blur!) + DoF-matched exterior_clean for leaf decontamination!
    this.extCleanRGBA = extractImageData(images.extHqClean, EXT_W, EXT_H);
    const srcDofW = Math.round((EXT_W / WORK_W) * images.extClean.naturalWidth);
    const srcDofH = Math.round((EXT_H / WORK_H) * images.extClean.naturalHeight);
    this.extDofBgRGBA = extractImageData(images.extClean, EXT_W, EXT_H, 0, 0, srcDofW, srcDofH);

    // Nearest-neighbor extract for sharp 256-level exterior depth & fixture silhouette mask!
    const dsCanvas = document.createElement("canvas");
    dsCanvas.width = EXT_W;
    dsCanvas.height = EXT_H;
    const dsCtx = dsCanvas.getContext("2d", { willReadFrequently: true });
    dsCtx.imageSmoothingEnabled = false;
    dsCtx.drawImage(images.extHqDepthSky, 0, 0, EXT_W, EXT_H);
    const dsRGBA = dsCtx.getImageData(0, 0, EXT_W, EXT_H).data;

    const extPix = EXT_W * EXT_H;
    this.extDepth = new Float32Array(extPix);
    this.skyAlpha = new Float32Array(extPix);
    this.extFixtureMask = new Float32Array(extPix);
    for (let i = 0; i < extPix; i++) {
      this.extDepth[i] = dsRGBA[i * 4] / 255;
      this.skyAlpha[i] = dsRGBA[i * 4 + 1] / 255;
      this.extFixtureMask[i] = dsRGBA[i * 4 + 2] / 255;
    }

    const extNormRGBA = extractImageData(images.extHqNormal, EXT_W, EXT_H);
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

    // Scratch buffers for sampling depth-ordered exterior light canvases (far / near / fixture)
    const makeSampleBuf = () => {
      const c = document.createElement("canvas");
      c.width = EXT_W;
      c.height = EXT_H;
      return { c, ctx: c.getContext("2d", { willReadFrequently: true }) };
    };
    this.farWinBuf = makeSampleBuf();
    this.farSpillBuf = makeSampleBuf();
    this.nearWinBuf = makeSampleBuf();
    this.nearSpillBuf = makeSampleBuf();
    this.fixWinBuf = makeSampleBuf();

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
      createBokehSprite(32, 2.35),
      createBokehSprite(24, 2.75),
      createBokehSprite(18, 3.15),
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
    const pEx = sceneCfg.turntable.platter_ex || [0.999, 0.048, 0.006];
    const pEy = sceneCfg.turntable.platter_ey || [0.0, -0.119, 0.993];
    const pN = sceneCfg.turntable.platter_n || [-0.048, 0.992, 0.118];
    const nL = Math.hypot(pN[0], pN[1], pN[2]) || 1;
    this.pN = [pN[0] / nL, pN[1] / nL, pN[2] / nL];
    this.pEx = pEx;
    this.pEy = pEy;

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

    const pixIdx = [], xdArr = [], ydArr = [], wArr = [], lblArr = [];
    const txArr = [], tyArr = [], tzArr = [], rxArr = [], ryArr = [], rzArr = [];
    const px3Arr = [], py3Arr = [], pz3Arr = [], vxArr = [], vyArr = [], vzArr = [];
    for (let y = yStart; y <= yEnd; y++) {
      const vPx = ((y + 0.5) / WORK_H) * 1530;
      const pv = 1 - (y + 0.5) / WORK_H;
      const cropV = (vPx - 890) / 384;
      if (cropV <= 0.002 || cropV >= 0.998) continue;
      const my = Math.min(cropH - 1, Math.max(0, Math.floor(cropV * cropH)));
      for (let x = xStart; x <= xEnd; x++) {
        const uPx = ((x + 0.5) / WORK_W) * 2720;
        const pu = (x + 0.5) / WORK_W;
        const cropU = (uPx - 1560) / 1024;
        if (cropU <= 0.002 || cropU >= 0.998) continue;
        const mx = Math.min(cropW - 1, Math.max(0, Math.floor(cropU * cropW)));
        const mi = (my * cropW + mx) * 4;
        const discMask = maskRGBA[mi] / 255;
        const occMask = maskRGBA[mi + 1] / 255;
        const lblMask = maskRGBA[mi + 2] / 255;
        const blendW = discMask * (1 - occMask);
        if (blendW <= 0.004) continue;

        const wDen = Hinv[2][0] * uPx + Hinv[2][1] * vPx + Hinv[2][2];
        const xd = (Hinv[0][0] * uPx + Hinv[0][1] * vPx + Hinv[0][2]) / wDen;
        const yd = (Hinv[1][0] * uPx + Hinv[1][1] * vPx + Hinv[1][2]) / wDen;

        const rLen = Math.max(Math.hypot(xd, yd), 0.001);
        const rx = xd / rLen, ry = yd / rLen;
        let tgx = -ry * pEx[0] + rx * pEy[0];
        let tgy = -ry * pEx[1] + rx * pEy[1];
        let tgz = -ry * pEx[2] + rx * pEy[2];
        const tgL = Math.hypot(tgx, tgy, tgz) || 1;
        tgx /= tgL; tgy /= tgL; tgz /= tgL;

        let rgx = rx * pEx[0] + ry * pEy[0];
        let rgy = rx * pEx[1] + ry * pEy[1];
        let rgz = rx * pEx[2] + ry * pEy[2];
        const rgL = Math.hypot(rgx, rgy, rgz) || 1;
        rgx /= rgL; rgy /= rgL; rgz /= rgL;

        const idx = y * WORK_W + x;
        const zM = this.intZ[idx];
        const px3 = (pu - 0.5) * FULL_W_UNIT * zM;
        const py3 = (pv - 0.5) * FULL_H_UNIT * zM;
        const pz3 = -zM;
        const vL = Math.hypot(px3, py3, pz3) || 1;

        pixIdx.push(idx);
        xdArr.push(xd); ydArr.push(yd);
        wArr.push(blendW); lblArr.push(lblMask);
        txArr.push(tgx); tyArr.push(tgy); tzArr.push(tgz);
        rxArr.push(rgx); ryArr.push(rgy); rzArr.push(rgz);
        px3Arr.push(px3); py3Arr.push(py3); pz3Arr.push(pz3);
        vxArr.push(-px3 / vL); vyArr.push(-py3 / vL); vzArr.push(-pz3 / vL);
      }
    }

    this.ttCount = pixIdx.length;
    this.ttPixIdx = new Int32Array(pixIdx);
    this.ttXd = new Float32Array(xdArr);
    this.ttYd = new Float32Array(ydArr);
    this.ttBlendW = new Float32Array(wArr);
    this.ttLblMask = new Float32Array(lblArr);
    this.ttTx = new Float32Array(txArr); this.ttTy = new Float32Array(tyArr); this.ttTz = new Float32Array(tzArr);
    this.ttRx = new Float32Array(rxArr); this.ttRy = new Float32Array(ryArr); this.ttRz = new Float32Array(rzArr);
    this.ttPx3 = new Float32Array(px3Arr); this.ttPy3 = new Float32Array(py3Arr); this.ttPz3 = new Float32Array(pz3Arr);
    this.ttVx = new Float32Array(vxArr); this.ttVy = new Float32Array(vyArr); this.ttVz = new Float32Array(vzArr);
    this.ttBaseR = new Float32Array(this.ttCount);
    this.ttBaseG = new Float32Array(this.ttCount);
    this.ttBaseB = new Float32Array(this.ttCount);
  }

  _initSnowflakes() {
    const COUNT = 920;
    let seedVal = 20261211;
    const nextRand = () => {
      seedVal = (seedVal * 1664525 + 1013904223) >>> 0;
      return seedVal / 4294967296;
    };
    const flakes = [];
    for (let i = 0; i < COUNT; i++) {
      const uZ = Math.pow(nextRand(), 0.78);
      const zWorld = lerp(-1.85, -7.6, uZ);
      const dist = CAM_Z - zWorld;
      const zh = 2 * dist * CAM_TAN;
      const zw = zh * ASPECT;
      const sx = lerp(-0.52 * zw, -0.18 * zw, nextRand());
      const sy0 = lerp(0.02 * zh, 0.54 * zh, nextRand());
      const size3d = lerp(0.0074, 0.0188, Math.pow(nextRand(), 1.45)) * lerp(1.18, 0.74, uZ);
      const fallSpeed = lerp(0.095, 0.22, nextRand()) * (1 + uZ * 0.30);
      const swayAmp = lerp(0.024, 0.085, nextRand()) * (1 + uZ * 0.45);
      const swayFreq = lerp(0.42, 1.25, nextRand());
      const phase = nextRand() * Math.PI * 2;
      const depthFrac = clamp((-zWorld - 1.85) / 5.75, 0, 1);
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
    const extVer = this.extWinRenderer._redrawSerial || 0;
    const key = [
      extVer,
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

    const readBuf = (buf, srcCanvas) => {
      buf.ctx.globalCompositeOperation = "source-over";
      buf.ctx.fillStyle = "#000000";
      buf.ctx.fillRect(0, 0, EXT_W, EXT_H);
      buf.ctx.drawImage(srcCanvas, 0, 0, EXT_W, EXT_H);
      return buf.ctx.getImageData(0, 0, EXT_W, EXT_H).data;
    };

    let farWinRGBA = null, farSpillRGBA = null, nearWinRGBA = null, nearSpillRGBA = null, fixWinRGBA = null;
    if (extEmitBoost > 0.005) {
      farWinRGBA = readBuf(this.farWinBuf, this.extWinRenderer.farCanvas);
      farSpillRGBA = readBuf(this.farSpillBuf, this.extWinRenderer.farSpillCanvas);
      nearWinRGBA = readBuf(this.nearWinBuf, this.extWinRenderer.nearCanvas);
      nearSpillRGBA = readBuf(this.nearSpillBuf, this.extWinRenderer.nearSpillCanvas);
      fixWinRGBA = readBuf(this.fixWinBuf, this.extWinRenderer.fixtureCanvas);
    }

    const dst = this.extRelitImg.data;
    const src = this.extCleanRGBA;
    const extDepth = this.extDepth;
    const skyAlpha = this.skyAlpha;
    const fixMask = this.extFixtureMask;
    const Nx = this.extNx, Ny = this.extNy, Nz = this.extNz;

    const relight = L.relightBlend;
    const sdx = L.sunDir.x, sdy = L.sunDir.y, sdz = L.sunDir.z;
    const odx = L.origSunDir.x, ody = L.origSunDir.y, odz = L.origSunDir.z;
    const scr = L.sunCol.r, scg = L.sunCol.g, scb = L.sunCol.b;
    const amr = L.extAmb.r, amg = L.extAmb.g, amb = L.extAmb.b;
    const skyHr = L.skyHorizon.r, skyHg = L.skyHorizon.g, skyHb = L.skyHorizon.b;
    const snowDayScale = 0.22 + 0.78 * (1 - L.nightness);

    const stepX = sdx * 0.0135 * EXT_W;
    const stepY = -sdy * 0.0135 * EXT_H;
    const doShadow = relight > 0.002 && (scr + scg + scb) > 0.02;

    // 3D Streetlamp SL_MAIN position (underside glass diffuser at [131, 301])
    const slUvX = 131 / 2720, slUvY = 1 - 301 / 1530;
    const zSL = 23.2;
    const slPx = (slUvX - 0.5) * FULL_W_UNIT * zSL;
    const slPy = (slUvY - 0.5) * FULL_H_UNIT * zSL;
    const slPz = -zSL;

    // 3D Traffic Signal SL_TRAF position (upper amber lens at [50, 389])
    const tfUvX = 50 / 2720, tfUvY = 1 - 389 / 1530;
    const zTF = 24.5;
    const tfPx = (tfUvX - 0.5) * FULL_W_UNIT * zTF;
    const tfPy = (tfUvY - 0.5) * FULL_H_UNIT * zTF;
    const tfPz = -zTF;

    const slMainP = extClusters.slMainPower;
    const slTrafP = extClusters.slTrafPower;

    for (let y = 0; y < EXT_H; y++) {
      const pyBottom = 1 - (y + 0.5) / WORK_H;
      const eUvY = 1 - (y + 0.5) / EXT_H;
      const streetY = smoothstep(0.36, 0.22, eUvY);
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
        const fM = fixMask[i];

        let shadowVis = 1.0;
        if (doShadow) {
          for (let s = 1; s <= 10; s++) {
            const sx = clamp(Math.round(x + stepX * s), 0, EXT_W - 1);
            const sy = clamp(Math.round(y + stepY * s), 0, EXT_H - 1);
            const sDepth = extDepth[sy * EXT_W + sx];
            const occ = smoothstep(0.025, 0.11, sDepth - ed - s * 0.0035);
            shadowVis *= 1 - occ * 0.16;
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

        r *= lerp(1, clamp(irrNewR / irrOrigR, 0.009, 2.4), relight);
        g *= lerp(1, clamp(irrNewG / irrOrigG, 0.009, 2.4), relight);
        b *= lerp(1, clamp(irrNewB / irrOrigB, 0.009, 2.4), relight);

        const isStreet = smoothstep(0.65, 0.88, ny) * streetY;
        if (rainAmt > 0.001) {
          const wetMul = 1 - rainAmt * 0.28 * (0.35 + isStreet * 0.65);
          r *= wetMul; g *= wetMul; b *= wetMul;
        }
        if (snowAmt > 0.001) {
          const snowLedge = smoothstep(0.58, 0.90, ny) * snowAmt * 0.14 * snowDayScale;
          r += (skyHr * 0.5 + 0.375) * snowLedge;
          g += (skyHg * 0.5 + 0.41) * snowLedge;
          b += (skyHb * 0.5 + 0.46) * snowLedge;
        }

        // Depth-ordered exterior lighting & flying-pixel fix (matches v7 WebGPU!)
        if (extEmitBoost > 0.005) {
          const u = (x + 0.5) / WORK_W;
          const zExt = lerp(42.0, 8.5, Math.pow(clamp(ed, 0.08, 1.0), 0.72));
          const px3 = (u - 0.5) * FULL_W_UNIT * zExt;
          const py3 = (pyBottom - 0.5) * FULL_H_UNIT * zExt;
          const pz3 = -zExt;
          const albR = Math.max(baseR, 0.008);
          const albG = Math.max(baseG, 0.008);
          const albB = Math.max(baseB, 0.008);
          const farWallMask = smoothstep(0.228, 0.198, ed) * (1 - fM);
          const farRoadMask = isStreet * smoothstep(0.58, 0.36, ed) * (1 - fM);
          const nearBldgMask = smoothstep(0.33, 0.38, ed) * (1 - fM);
          const relief = 0.66 + Math.max(ny, 0) * 0.36;
          let spR = 0, spG = 0, spB = 0;

          // Layer E1: Far Bldg A & B spill (strictly behind nearer poles/fixtures/tree/Bldg C!)
          if (farSpillRGBA && (farWallMask > 0.01 || farRoadMask > 0.01)) {
            const sr = SRGB_TO_LIN[farSpillRGBA[p4]];
            const sg = SRGB_TO_LIN[farSpillRGBA[p4 + 1]];
            const sb = SRGB_TO_LIN[farSpillRGBA[p4 + 2]];
            const wSp = farWallMask * relief * 0.42 + farRoadMask * 0.24;
            spR += albR * sr * wSp;
            spG += albG * sg * wSp;
            spB += albB * sb * wSp;
          }
          // Layer E2: Near Bldg C spill
          if (nearSpillRGBA && nearBldgMask > 0.01) {
            const sr = SRGB_TO_LIN[nearSpillRGBA[p4]];
            const sg = SRGB_TO_LIN[nearSpillRGBA[p4 + 1]];
            const sb = SRGB_TO_LIN[nearSpillRGBA[p4 + 2]];
            const wSp = nearBldgMask * relief * 0.42;
            spR += albR * sr * wSp;
            spG += albG * sg * wSp;
            spB += albB * sb * wSp;
          }
          // Layer E3: Streetlamp SL_MAIN & Traffic Signal SL_TRAF (with >=4.2m flying-pixel standoff!)
          if (slMainP > 0.01) {
            const dx = slPx - px3, dy = slPy - py3, dz = slPz - pz3;
            const distRaw = Math.hypot(dx, dy, dz) || 0.8;
            const dist = Math.max(distRaw, 4.2);
            const lx = dx / distRaw, ly = dy / distRaw, lz = dz / distRaw;
            const downBias = smoothstep(-0.18, 0.52, -ly + 0.24);
            const att = 1 / (dist * dist * 0.044 + 1);
            const ndl = Math.max(nx * lx + ny * ly + nz * lz, 0) + 0.03;
            const fixAtt = lerp(1.0, 0.32, fM);
            const gain = ndl * att * downBias * fixAtt * 0.58 * slMainP;
            spR += albR * 1.0 * gain;
            spG += albG * 0.68 * gain;
            spB += albB * 0.30 * gain;
            if (isStreet > 0.02) {
              const dxRoad = Math.abs(u - slUvX) * ASPECT;
              const belowSL = smoothstep(slUvY + 0.01, slUvY - 0.12, pyBottom);
              const roadStreak = Math.exp(dxRoad * -52) * isStreet * belowSL * (0.08 + rainAmt * 0.56) * 0.42 * slMainP;
              spR += roadStreak;
              spG += 0.68 * roadStreak;
              spB += 0.30 * roadStreak;
            }
          }
          if (slTrafP > 0.01) {
            const dx = tfPx - px3, dy = tfPy - py3, dz = tfPz - pz3;
            const distRaw = Math.hypot(dx, dy, dz) || 0.6;
            const dist = Math.max(distRaw, 3.2);
            const lx = dx / distRaw, ly = dy / distRaw, lz = dz / distRaw;
            const att = 1 / (dist * dist * 0.085 + 1);
            const ndl = Math.max(nx * lx + ny * ly + nz * lz, 0) + 0.06;
            const fixAtt = lerp(1.0, 0.28, fM);
            const gain = ndl * att * fixAtt * 0.36 * slTrafP;
            spR += albR * 1.0 * gain;
            spG += albG * 0.46 * gain;
            spB += albB * 0.09 * gain;
          }

          // Strict Depth-Ordered Emissive Composite:
          //   Far Bldg A/B windows (B0S, B2L...) -> masked by farWallMask (0 on poles/fixtures/tree/Bldg C!)
          //   Near Bldg C windows -> masked by nearBldgMask
          //   Streetlights SL_MAIN & SL_TRAF -> masked by (1 - fM * 0.94) so glow never sits over metal hood/pole/housing!
          let emR = 0, emG = 0, emB = 0;
          if (farWinRGBA && farWallMask > 0.01) {
            emR += SRGB_TO_LIN[farWinRGBA[p4]] * farWallMask;
            emG += SRGB_TO_LIN[farWinRGBA[p4 + 1]] * farWallMask;
            emB += SRGB_TO_LIN[farWinRGBA[p4 + 2]] * farWallMask;
          }
          if (nearWinRGBA && nearBldgMask > 0.01) {
            emR += SRGB_TO_LIN[nearWinRGBA[p4]] * nearBldgMask;
            emG += SRGB_TO_LIN[nearWinRGBA[p4 + 1]] * nearBldgMask;
            emB += SRGB_TO_LIN[nearWinRGBA[p4 + 2]] * nearBldgMask;
          }
          if (fixWinRGBA) {
            const fKeep = 1 - fM * 0.94;
            emR += SRGB_TO_LIN[fixWinRGBA[p4]] * fKeep;
            emG += SRGB_TO_LIN[fixWinRGBA[p4 + 1]] * fKeep;
            emB += SRGB_TO_LIN[fixWinRGBA[p4 + 2]] * fKeep;
          }

          const addR = (spR + emR * 0.92) * extEmitBoost;
          const addG = (spG + emG * 0.92) * extEmitBoost;
          const addB = (spB + emB * 0.92) * extEmitBoost;
          if (addR > 0.0005 || addG > 0.0005 || addB > 0.0005) {
            const l0 = Math.max(r, g, b);
            const invS = 1 / Math.max(1 - l0 * 0.97, 0.03);
            const hr = r * invS + addR;
            const hg = g * invS + addG;
            const hb = b * invS + addB;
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
    const hasSpill = spillR > 0.005 || spillG > 0.005 || spillB > 0.005;

    const ceilLevel = clamp(roomAmbient, 0, 1.25);
    const ceilPow = Math.pow(ceilLevel, 1.38);
    const dayRoomScale = lerp(0.06, 1.0, Math.pow(ceilLevel, 0.92));
    const tAmbWarm = smoothstep(0.0, 0.35, ceilLevel);
    const rTintR = lerp(1.0, lerp(0.62, 1.02, tAmbWarm), night);
    const rTintG = lerp(1.0, lerp(0.74, 0.94, tAmbWarm), night);
    const rTintB = lerp(1.0, lerp(1.02, 0.84, tAmbWarm), night);

    const ceilRealMix = smoothstep(0.18, 0.85, night);
    const ceilPower = ceilLevel * ceilRealMix;
    const hasCeil3d = ceilPower > 0.005;
    const [fCeilR, fCeilG, fCeilB] = filamentRGB(clamp(ceilLevel, 0, 1));
    const ceilColR = 1.0 * fCeilR * ceilPower;
    const ceilColG = 0.84 * fCeilG * ceilPower;
    const ceilColB = 0.64 * fCeilB * ceilPower;
    const relightBlend = L.relightBlend;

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
    const nearWinX = this.nearWinX, faceWin = this.faceWin;
    const intNx = this.intNx, intNy = this.intNy, intNz = this.intNz;
    const intZ = this.intZ, intRough = this.intRough, intF0 = this.intF0;
    const contactAOArr = this.contactAO, glassTransArr = this.glassTrans, frameMask = this.frameMask;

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
        const skyLeakFloor = 0.00018 + nw * (0.00038 + fw * 0.00095);
        const nightRoomScale = lerp(skyLeakFloor, 0.86, ceilPow);
        const roomMul = lerp(dayRoomScale, nightRoomScale, night);

        const rmR = fillR * roomMul * rTintR;
        const rmG = fillG * roomMul * rTintG;
        const rmB = fillB * roomMul * rTintB;
        let r = rmR + dayEffR * dayFloorR + cLmpR;
        let g = rmG + dayEffG * dayFloorG + cLmpG;
        let b = rmB + dayEffB * dayFloorB + cLmpB;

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
            const moonRim = night * nw * fw * nonFrame * 0.0008;
            r += 0.28 * moonRim; g += 0.44 * moonRim; b += 0.82 * moonRim;
          }
        }

        // Restrained Contact-AO-Protected 3D Ceiling Sculpting + Exterior Spill + Mouse-Movable 3D Light Orb
        if (hasCeil3d || hasSpill || orbOn) {
          const pu = (x + 0.5) / WORK_W;
          const zM = intZ[i];
          const px3 = (pu - 0.5) * FULL_W_UNIT * zM;
          const py3 = (pv - 0.5) * FULL_H_UNIT * zM;
          const pz3 = -zM;
          const vLen = Math.hypot(px3, py3, pz3) || 1;
          const vx = -px3 / vLen, vy = -py3 / vLen, vz = -pz3 / vLen;
          const nx = intNx[i], ny = intNy[i], nz = intNz[i];
          const rough = intRough[i], f0 = intF0[i];
          const cAO = contactAOArr[i];
          const glassKeep = 1 - glassTransArr[i] * 0.82;

          // v7 CONSULT.md FIX: linear albedoEst with 0.001 floor (NO 0.018 gray fog, NO pow(0.88)!)
          const albR = Math.max(lerp(noLmpR, pR, 0.32), 0.001);
          const albG = Math.max(lerp(noLmpG, pG, 0.32), 0.001);
          const albB = Math.max(lerp(noLmpB, pB, 0.32), 0.001);

          let softAddR = 0, softAddG = 0, softAddB = 0;

          if (hasCeil3d) {
            const dx = -0.24 - px3, dy = 1.85 - py3, dz = -2.10 - pz3;
            const dist = Math.hypot(dx, dy, dz) || 0.15;
            const lx = dx / dist, ly = dy / dist, lz = dz / dist;
            // Quadratic near-contact 8-step depth shadow raymarch
            let cShad = 1.0;
            const marchScale = Math.min(1.0, 1.85 / Math.max(dist, 0.2));
            for (let s = 0; s < 8; s++) {
              const uStep = (s + 0.5) / 8;
              const t = uStep * uStep;
              const sx3 = px3 + dx * marchScale * t;
              const sy3 = py3 + dy * marchScale * t;
              const szRay = Math.max(-(pz3 + dz * marchScale * t), 0.25);
              const su = 0.5 + sx3 / (szRay * FULL_W_UNIT);
              const sv = 0.5 + sy3 / (szRay * FULL_H_UNIT);
              if (su > 0.003 && su < 0.997 && sv > 0.003 && sv < 0.997) {
                const sxi = clamp((su * WORK_W) | 0, 0, WORK_W - 1);
                const syi = clamp(((1 - sv) * WORK_H) | 0, 0, WORK_H - 1);
                const dzHit = szRay - intZ[syi * WORK_W + sxi];
                const nearT = smoothstep(0.0, 0.25, t);
                const dzLo = lerp(0.012, 0.038, nearT);
                const dzHi = lerp(0.065, 0.145, nearT);
                if (dzHit > dzLo && dzHit < 0.90) {
                  const hit = smoothstep(dzLo, dzHi, dzHit) * smoothstep(0.90, 0.28, dzHit);
                  cShad *= 1 - hit * 0.36 * smoothstep(1.0, 0.78, t);
                }
              }
            }
            const shadSculpt = lerp(1.0, 0.68 + cShad * 0.32, clamp(ceilPower, 0, 1) * 0.75);
            r -= rmR * (1 - shadSculpt);
            g -= rmG * (1 - shadSculpt);
            b -= rmB * (1 - shadSculpt);

            const cSpot = smoothstep(0.08, 0.72, ly);
            const cAtt = 1 / (dist * dist * 0.24 + 0.58);
            const ndl = Math.max(nx * lx + ny * ly + nz * lz, 0);
            const cMask = 1 - fm * 0.65;
            const dG = ndl * cAtt * cSpot * cShad * cAO * glassKeep * cMask * 0.22;
            const sG = ggxScalar(nx, ny, nz, vx, vy, vz, lx, ly, lz, rough, f0) * cAtt * cSpot * cShad * cAO * cMask * 0.30;
            softAddR += ceilColR * (albR * dG + sG);
            softAddG += ceilColG * (albG * dG + sG);
            softAddB += ceilColB * (albB * dG + sG);
          }

          if (hasSpill) {
            const dx = -1.32 - px3, dy = 0.58 - py3, dz = -3.15 - pz3;
            const dist = Math.hypot(dx, dy, dz) || 0.2;
            const lx = dx / dist, ly = dy / dist, lz = dz / dist;
            const winReach = smoothstep(0.62, 0.10, pu);
            const att = (1 / (dist * dist * 2.05 + 0.58)) * winReach;
            const ndl = Math.max(nx * lx + ny * ly + nz * lz, 0) + 0.02;
            const sm = 1 - fm * 0.86;
            const dG = ndl * att * cAO * glassKeep * sm * 0.26;
            const sG = ggxScalar(nx, ny, nz, vx, vy, vz, lx, ly, lz, rough, f0) * att * cAO * sm * 0.30;
            softAddR += spillR * (albR * dG + sG);
            softAddG += spillG * (albG * dG + sG);
            softAddB += spillB * (albB * dG + sG);
          }

          if (softAddR > 0.0002 || softAddG > 0.0002 || softAddB > 0.0002) {
            r += softAddR; g += softAddG; b += softAddB;
            const lm = Math.max(r, g, b);
            if (lm > 0.78) {
              const ex = lm - 0.78;
              const sc = (0.78 + (ex / (ex * 2.8 + 1.0)) * 0.24) / lm;
              r *= sc; g *= sc; b *= sc;
            }
          }

          if (orbOn) {
            let addR = 0, addG = 0, addB = 0;
            const dx = orbPx - px3, dy = orbPy - py3, dz = orbPz - pz3;
            const dist = Math.hypot(dx, dy, dz) || 0.04;
            const lx = dx / dist, ly = dy / dist, lz = dz / dist;

            let oShad = 1.0;
            const marchScale = Math.min(1.0, 2.2 / Math.max(dist, 0.1));
            for (let s = 0; s < 10; s++) {
              const uStep = (s + 0.5) / 10;
              const t = uStep * uStep;
              const sx3 = px3 + dx * marchScale * t;
              const sy3 = py3 + dy * marchScale * t;
              const szRay = Math.max(-(pz3 + dz * marchScale * t), 0.25);
              const su = 0.5 + sx3 / (szRay * FULL_W_UNIT);
              const sv = 0.5 + sy3 / (szRay * FULL_H_UNIT);
              if (su > 0.003 && su < 0.997 && sv > 0.003 && sv < 0.997) {
                const sxi = clamp((su * WORK_W) | 0, 0, WORK_W - 1);
                const syi = clamp(((1 - sv) * WORK_H) | 0, 0, WORK_H - 1);
                const dzHit = szRay - intZ[syi * WORK_W + sxi];
                const nearT = smoothstep(0.0, 0.22, t);
                const dzLo = lerp(0.012, 0.036, nearT);
                const dzHi = lerp(0.065, 0.135, nearT);
                if (dzHit > dzLo && dzHit < 0.88) {
                  const hit = smoothstep(dzLo, dzHi, dzHit) * smoothstep(0.88, 0.28, dzHit);
                  oShad *= 1 - hit * 0.42 * smoothstep(1.0, 0.82, t);
                }
              }
            }

            const att = 1 / (dist * dist * 1.45 + 0.16);
            const rawDot = nx * lx + ny * ly + nz * lz;
            const ndl = Math.max(rawDot, 0) + Math.max((rawDot + 0.10) / 1.10, 0) * 0.08;
            const dG = ndl * att * oShad * cAO * glassKeep * orbInt * 1.75;
            const sG = ggxScalar(nx, ny, nz, vx, vy, vz, lx, ly, lz, rough, f0) * att * oShad * cAO * orbInt * 1.35;

            const isCounter = smoothstep(0.72, 0.90, ny) * smoothstep(0.54, 0.44, pv);
            let rG = 0;
            if (isCounter > 0.01 && pv < orbUvY + 0.02) {
              const dxO = Math.abs(pu - orbUvX) * ASPECT;
              const dyO = Math.abs(pv - orbUvY);
              rG = Math.exp(dxO * -28) * Math.exp(dyO * -3.2) * isCounter * smoothstep(orbUvY + 0.02, orbUvY - 0.06, pv) * oShad * cAO * orbInt * 0.55;
            }

            addR += orbCR * (albR * dG + sG + rG);
            addG += orbCG * (albG * dG + sG + rG);
            addB += orbCB * (albB * dG + sG + rG);

            const dScr = Math.hypot((pu - orbUvX) * ASPECT, pv - orbUvY);
            if (dScr < 0.32 * perspR) {
              const inFront = smoothstep(-0.08, 0.10, zM - orbZPos);
              const core = Math.exp((dScr / perspR) * -92) * 3.2 * inFront;
              const halo = Math.exp((dScr / perspR) * -18) * 0.52 * (0.25 + inFront * 0.75);
              addR += (orbCR * halo + lerp(orbCR, 1.0, 0.72) * core) * orbInt;
              addG += (orbCG * halo + lerp(orbCG, 0.98, 0.72) * core) * orbInt;
              addB += (orbCB * halo + lerp(orbCB, 0.94, 0.72) * core) * orbInt;
            }

            if (addR > 0.0005 || addG > 0.0005 || addB > 0.0005) {
              const l0 = Math.max(r, g, b);
              const invS = 1 / Math.max(1 - l0 * 0.97, 0.03);
              const hr = r * invS + addR, hg = g * invS + addG, hb = b * invS + addB;
              const fwdS = 1 / (1 + Math.max(hr, hg, hb) * 0.97);
              r = hr * fwdS; g = hg * fwdS; b = hb * fwdS;
            }
          }
        }

        // Exact mathematical background color decontamination using true DoF-matched NB3 background!
        if (aByte < 254 && aByte > 1 && relightBlend > 0.005 && x < EXT_W && y < EXT_H) {
          const a = aByte / 255;
          const edgeW = smoothstep(0.99, 0.65, a) * relightBlend;
          if (edgeW > 0.005) {
            const ep4 = (y * EXT_W + x) * 4;
            const bR = SRGB_TO_LIN[this.extDofBgRGBA[ep4]];
            const bG = SRGB_TO_LIN[this.extDofBgRGBA[ep4 + 1]];
            const bB = SRGB_TO_LIN[this.extDofBgRGBA[ep4 + 2]];
            const invA = 1 / Math.max(a, 0.28);
            const flR = Math.min(pR * 0.22, 0.020), flG = Math.min(pG * 0.22, 0.018), flB = Math.min(pB * 0.22, 0.008);
            const tFringe = smoothstep(0.08, 0.42, a);
            const fR = lerp(flR, clamp(Math.max((pR - (1 - a) * bR) * invA, flR), 0, 1), tFringe);
            const fG = lerp(flG, clamp(Math.max((pG - (1 - a) * bG) * invA, flG), 0, 1), tFringe);
            const fB = lerp(flB, clamp(Math.max((pB - (1 - a) * bB) * invA, flB), 0, 1), tFringe);
            r = lerp(r, r * clamp(fR / Math.max(pR, 0.005), 0.06, 1.03), edgeW);
            g = lerp(g, g * clamp(fG / Math.max(pG, 0.005), 0.06, 1.03), edgeW);
            b = lerp(b, b * clamp(fB / Math.max(pB, 0.005), 0.06, 1.03), edgeW);
          }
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

  _updateTurntablePixels(L, roomAmbient, kL, kC, kR, kG, kBounce, extEmitBoost, extClusters, orbFrame, recAngle, recSpeed) {
    const isMoved = clamp(Math.abs(recAngle) * 100 + recSpeed * 10, 0, 1);
    if (isMoved < 0.001 && !this.turntableApplied) return;

    const orbOn = orbFrame && orbFrame.enabled && !orbFrame.isExterior;
    const key = `${recAngle.toFixed(4)}|${recSpeed.toFixed(3)}|${roomAmbient.toFixed(2)}|${kL.toFixed(2)}|${kR.toFixed(2)}|${kC.toFixed(2)}|${kG.toFixed(2)}|${orbOn ? orbFrame.pos3d.x.toFixed(2) + "," + orbFrame.pos3d.y.toFixed(2) : "0"}`;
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

    const [fLr, fLg, fLb] = filamentRGB(clamp(kL, 0, 1));
    const [fCr, fCg, fCb] = filamentRGB(clamp(kC, 0, 1));
    const [fRr, fRg, fRb] = filamentRGB(clamp(kR, 0, 1));
    const [fGr, fGg, fGb] = filamentRGB(clamp(kG, 0, 1));
    const colRr = 1.0 * fRr * Math.max(kR, 0), colRg = 0.70 * fRg * Math.max(kR, 0), colRb = 0.30 * fRb * Math.max(kR, 0);
    const colCr = 1.0 * fCr * Math.max(kC, 0), colCg = 0.68 * fCg * Math.max(kC, 0), colCb = 0.32 * fCb * Math.max(kC, 0);
    const colGr = 1.0 * fGr * Math.max(kG, 0), colGg = 0.62 * fGg * Math.max(kG, 0), colGb = 0.24 * fGb * Math.max(kG, 0);
    const colLr = 1.0 * fLr * Math.max(kL, 0), colLg = 0.64 * fLg * Math.max(kL, 0), colLb = 0.28 * fLb * Math.max(kL, 0);

    const night = L.nightness;
    const ceilLevel = clamp(roomAmbient, 0, 1.25);
    const [fCeilR, fCeilG, fCeilB] = filamentRGB(clamp(ceilLevel, 0, 1));
    const ceilRecAmt = ceilLevel * lerp(0.38, 0.68, night);
    const colCeilR = lerp(0.95, 1.0 * fCeilR, night) * ceilRecAmt;
    const colCeilG = lerp(0.86, 0.78 * fCeilG, night) * ceilRecAmt;
    const colCeilB = lerp(0.74, 0.52 * fCeilB, night) * ceilRecAmt;

    const spR = extClusters.interiorSpill.r * extEmitBoost;
    const spG = extClusters.interiorSpill.g * extEmitBoost;
    const spB = extClusters.interiorSpill.b * extEmitBoost;
    const colWinR = L.interiorDayTint.r * L.interiorDayLevel * 0.84 * 0.55 + spR * 0.45;
    const colWinG = L.interiorDayTint.g * L.interiorDayLevel * 0.92 * 0.55 + spG * 0.45;
    const colWinB = L.interiorDayTint.b * L.interiorDayLevel * 1.08 * 0.55 + spB * 0.45;

    const baseDiffR = colRr * 0.62 + colCr * 0.14 + colGr * 0.08 + colLr * 0.04 + colCeilR * 0.24 + colWinR * 0.20;
    const baseDiffG = colRg * 0.62 + colCg * 0.14 + colGg * 0.08 + colLg * 0.04 + colCeilG * 0.24 + colWinG * 0.20;
    const baseDiffB = colRb * 0.62 + colCb * 0.14 + colGb * 0.08 + colLb * 0.04 + colCeilB * 0.24 + colWinB * 0.20;

    const [pNx, pNy, pNz] = this.pN;
    const [pEx0, pEx1, pEx2] = this.pEx;
    const [pEy0, pEy1, pEy2] = this.pEy;
    const lWinLen = Math.hypot(-0.84, 0.32, -0.44);
    const lWx = -0.84 / lWinLen, lWy = 0.32 / lWinLen, lWz = -0.44 / lWinLen;

    const vinylBowtieCPU = (lx, ly, lz, vx, vy, vz, rx2, ry2, radEnv, wCore, wSoft) => {
      const ndl = Math.max(pNx * lx + pNy * ly + pNz * lz, 0);
      if (ndl <= 0.001) return 0;
      let hx = lx + vx, hy = ly + vy, hz = lz + vz;
      const hl = Math.hypot(hx, hy, hz) || 1;
      hx /= hl; hy /= hl; hz /= hl;
      const hpx = hx * pEx0 + hy * pEx1 + hz * pEx2;
      const hpy = hx * pEy0 + hy * pEy1 + hz * pEy2;
      const hpL = Math.hypot(hpx, hpy) || 0.001;
      const sinAng = Math.abs(-ry2 * (hpx / hpL) + rx2 * (hpy / hpL));
      const aC = sinAng / wCore, aS = sinAng / wSoft;
      return (Math.exp(-(aC * aC)) + Math.exp(-(aS * aS)) * 0.20) * ndl * (0.32 + radEnv * 0.68);
    };

    const blurArc = clamp(recSpeed * 0.008, 0, 0.028);
    const taps = blurArc > 0.002 ? [-blurArc, 0, blurArc] : [0];
    const invTaps = 1 / taps.length;
    const cosA = taps.map((o) => Math.cos(recAngle + o));
    const sinA = taps.map((o) => Math.sin(recAngle + o));

    const disc = this.discRGBA;
    const dSize = this.discSize;
    const dMax = dSize - 1;
    const xdArr = this.ttXd, ydArr = this.ttYd, bwArr = this.ttBlendW, lblArr = this.ttLblMask;
    const bR = this.ttBaseR, bG = this.ttBaseG, bB = this.ttBaseB;

    for (let k = 0; k < count; k++) {
      const xd = xdArr[k], yd = ydArr[k];
      let ar = 0, ag = 0, ab = 0;
      for (let t = 0; t < taps.length; t++) {
        const ca = cosA[t], sa = sinA[t];
        const xr = xd * ca + yd * sa;
        const yr = -xd * sa + yd * ca;
        const du = clamp(xr / 2.06 + 0.5, 0, 0.999);
        const dv = clamp(0.5 + yr / 2.06, 0, 0.999);
        const tx = (du * dMax) | 0;
        const ty = (dv * dMax) | 0;
        const di = (ty * dSize + tx) * 4;
        ar += SRGB_TO_LIN[disc[di]];
        ag += SRGB_TO_LIN[disc[di + 1]];
        ab += SRGB_TO_LIN[disc[di + 2]];
      }
      ar *= invTaps; ag *= invTaps; ab *= invTaps;

      const discLuma = 0.30 * ar + 0.59 * ag + 0.11 * ab;
      const grooveShimmer = clamp(discLuma / 0.0052, 0.38, 2.15);
      const grooveSpecMod = lerp(0.58, 1.48, clamp((grooveShimmer - 0.55) / 1.25, 0, 1));
      const vinylMask = 1 - lblArr[k];

      let dR = baseDiffR, dG = baseDiffG, dB = baseDiffB;
      let sR = 0, sG = 0, sB = 0;

      if (vinylMask > 0.01 || orbOn) {
        const px3 = this.ttPx3[k], py3 = this.ttPy3[k], pz3 = this.ttPz3[k];
        const vx = this.ttVx[k], vy = this.ttVy[k], vz = this.ttVz[k];
        const rLen = Math.max(Math.hypot(xd, yd), 0.001);
        const rx2 = xd / rLen, ry2 = yd / rLen;
        const radEnv = smoothstep(0.30, 0.44, rLen) * smoothstep(1.02, 0.92, rLen);

        if (vinylMask > 0.01) {
          let dl = Math.hypot(0.47 - px3, 0.42 - py3, -1.48 - pz3) || 1;
          const aR = vinylBowtieCPU((0.47 - px3) / dl, (0.42 - py3) / dl, (-1.48 - pz3) / dl, vx, vy, vz, rx2, ry2, radEnv, 0.135, 0.28) * 1.65;
          sR += colRr * aR; sG += colRg * aR; sB += colRb * aR;

          dl = Math.hypot(-0.18 - px3, 0.56 - py3, -2.20 - pz3) || 1;
          const aC = vinylBowtieCPU((-0.18 - px3) / dl, (0.56 - py3) / dl, (-2.20 - pz3) / dl, vx, vy, vz, rx2, ry2, radEnv, 0.15, 0.30) * 0.32;
          sR += colCr * aC; sG += colCg * aC; sB += colCb * aC;

          dl = Math.hypot(0.10 - px3, 0.44 - py3, -3.10 - pz3) || 1;
          const aG = vinylBowtieCPU((0.10 - px3) / dl, (0.44 - py3) / dl, (-3.10 - pz3) / dl, vx, vy, vz, rx2, ry2, radEnv, 0.16, 0.32) * 0.16;
          sR += colGr * aG; sG += colGg * aG; sB += colGb * aG;

          if (ceilRecAmt > 0.005) {
            dl = Math.hypot(-0.24 - px3, 1.85 - py3, -2.10 - pz3) || 1;
            const aCeil = vinylBowtieCPU((-0.24 - px3) / dl, (1.85 - py3) / dl, (-2.10 - pz3) / dl, vx, vy, vz, rx2, ry2, radEnv, 0.19, 0.36) * 0.26;
            sR += colCeilR * aCeil; sG += colCeilG * aCeil; sB += colCeilB * aCeil;
          }

          const leftBias = smoothstep(0.18, -0.78, xd);
          if (leftBias > 0.005) {
            const aW = vinylBowtieCPU(lWx, lWy, lWz, vx, vy, vz, rx2, ry2, radEnv, 0.22, 0.40) * leftBias * 0.95;
            sR += colWinR * aW; sG += colWinG * aW; sB += colWinB * aW;
          }
        }

        if (orbOn) {
          const dxO = orbFrame.pos3d.x - px3, dyO = orbFrame.pos3d.y - py3, dzO = orbFrame.pos3d.z - pz3;
          const dO = Math.hypot(dxO, dyO, dzO) || 0.06;
          const lox = dxO / dO, loy = dyO / dO, loz = dzO / dO;
          const attO = 1 / (dO * dO * 1.35 + 0.18);
          const ndlO = Math.max(pNx * lox + pNy * loy + pNz * loz, 0);
          const oGain = attO * orbFrame.intensity;
          dR += orbFrame.color.r * oGain * ndlO * 1.15;
          dG += orbFrame.color.g * oGain * ndlO * 1.15;
          dB += orbFrame.color.b * oGain * ndlO * 1.15;
          if (vinylMask > 0.01) {
            const aO = vinylBowtieCPU(lox, loy, loz, vx, vy, vz, rx2, ry2, radEnv, 0.11, 0.24) * oGain * 2.15;
            sR += orbFrame.color.r * aO; sG += orbFrame.color.g * aO; sB += orbFrame.color.b * aO;
          }
        }
      }

      const albMul = lerp(0.82, 0.55, vinylMask);
      const linR = ar * albMul * dR + sR * vinylMask * grooveSpecMod;
      const linG = ag * albMul * dG + sG * vinylMask * grooveSpecMod;
      const linB = ab * albMul * dB + sB * vinylMask * grooveSpecMod;
      const lMax = Math.max(linR, linG, linB);
      const fwdS = 1 / (1 + lMax * 0.97);
      const vR = linR * fwdS, vG = linG * fwdS, vB = linB * fwdS;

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
    const dayScale = 0.015 + 0.38 * (1 - L.nightness);
    const baseR = (L.skyHorizon.r * 0.65 * 0.55 + 0.38 * 0.45) * dayScale + L.sunCol.r * 0.16;
    const baseG = (L.skyHorizon.g * 0.65 * 0.55 + 0.48 * 0.45) * dayScale + L.sunCol.g * 0.16;
    const baseB = (L.skyHorizon.b * 0.65 * 0.55 + 0.66 * 0.45) * dayScale + L.sunCol.b * 0.16;

    for (let layer = 0; layer < 10; layer++) {
      const depthFrac = layer / 9;
      const planeClose = 1 - depthFrac * 0.90;
      const slant = 0.072 + depthFrac * 0.022;
      const fallSpeed = 8.4 / (0.68 + depthFrac * 1.72);
      const cols = Math.round(36 + depthFrac * 68);
      const rows = Math.round(5 + depthFrac * 10);
      const streakPx = (24 - depthFrac * 14) * (0.75 + rainAmt * 0.30);
      ctx.lineWidth = lerp(0.85, 0.45, depthFrac);
      const alphaBase = lerp(0.14, 0.06, depthFrac) * clamp(rainAmt, 0, 1.2);

      for (let c = 0; c < cols; c++) {
        for (let r = 0; r < rows; r++) {
          const rnd = hash21(c + layer * 17.3, r + layer * 31.7);
          const threshold = 0.84 - rainAmt * 0.48;
          if (rnd < threshold) continue;
          const rnd2 = hash21(c + 73.1, r + layer * 13.9);
          const fy = fract((r + rnd2 + simTime * fallSpeed * 0.34) / rows);
          const y = fy * WORK_H * 0.50;
          const xBase = ((c + 0.18 + rnd * 0.64) / cols) * WORK_W * 0.30;
          const x = xBase - (y / WORK_H) * slant * WORK_W * 0.52;
          if (x < -10 || x > EXT_W - 1 || y < -20 || y > EXT_H - 1) continue;

          const ex = clamp(x | 0, 0, EXT_W - 1);
          const ey = clamp(y | 0, 0, EXT_H - 1);
          const ed = this.extDepth[ey * EXT_W + ex];
          const vis = smoothstep(ed - 0.10, ed + 0.08, planeClose);
          if (vis <= 0.04) continue;

          const dx = ((x - slX) / WORK_W) * ASPECT;
          const dy = (y - slY) / WORK_H;
          const slDist = Math.hypot(dx, dy);
          const slScat = (Math.exp(slDist * -14.5) * 0.62 + Math.exp(slDist * -4.8) * 0.14) * streetLampOn * extEmitBoost * (0.65 + depthFrac * 0.75);

          const cr = baseR + 1.0 * slScat;
          const cg = baseG + 0.78 * slScat;
          const cb = baseB + 0.46 * slScat;
          const alpha = clamp(alphaBase * vis * (0.55 + rnd2 * 0.45), 0, 0.55);

          ctx.strokeStyle = `rgba(${linToByte(cr / (1 + cr))},${linToByte(cg / (1 + cg))},${linToByte(cb / (1 + cb))},${alpha.toFixed(3)})`;
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x - streakPx * slant * 1.05, y + streakPx);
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
    const dayScale = 0.28 + 0.72 * (1 - L.nightness);
    const baseR = lerp(0.90, L.skyHorizon.r * 1.15, 0.30) * dayScale + L.sunCol.r * 0.22;
    const baseG = lerp(0.94, L.skyHorizon.g * 1.15, 0.30) * dayScale + L.sunCol.g * 0.22;
    const baseB = lerp(1.00, L.skyHorizon.b * 1.15, 0.30) * dayScale + L.sunCol.b * 0.22;

    for (const f of this.snowflakes) {
      const flakeRank = fract(f.phase * 0.15915);
      const densityGate = smoothstep(flakeRank - 0.08, flakeRank + 0.05, clamp(snowAmt * 0.94, 0, 1.05));
      if (densityGate <= 0.02) continue;

      const ySpan = f.zh * 0.56;
      const yNorm = fract((f.sy0 - simTime * f.fallSpeed) / ySpan);
      const yWorld = yNorm * ySpan;

      const breeze = simTime * 0.036 * (0.6 + f.dist * 0.06);
      const swayX = Math.sin(simTime * f.swayFreq + f.phase) * f.swayAmp +
        Math.cos(simTime * f.swayFreq * 0.53 + f.phase * 1.7) * f.swayAmp * 0.42;
      const xSpan = f.zw * 0.36;
      const xWorld = fract((f.sx + breeze + f.zw * 0.53) / xSpan) * xSpan - f.zw * 0.53 + swayX;

      const ndcX = xWorld / (f.zw * 0.5);
      const ndcY = yWorld / (f.zh * 0.5);
      const px = (ndcX * 0.5 + 0.5) * WORK_W;
      const py = (0.5 - ndcY * 0.5) * WORK_H;
      if (px < -20 || px > EXT_W + 15 || py < -20 || py > EXT_H + 15) continue;

      const ex = clamp(px | 0, 0, EXT_W - 1);
      const ey = clamp(py | 0, 0, EXT_H - 1);
      const ed = this.extDepth[ey * EXT_W + ex];
      const flakeClose = 1 - f.depthFrac * 0.86;
      const notBehindBldg = smoothstep(ed - 0.14, ed + 0.08, flakeClose);
      if (notBehindBldg <= 0.04) continue;

      const dofScale = lerp(1.42, 0.80, smoothstep(0.0, 0.45, f.depthFrac));
      const worldRadius = f.size3d * dofScale * snowScale;
      const pxRadius = Math.max(1.1, (worldRadius / f.zh) * WORK_H * 1.05);

      const alphaDepth = lerp(0.38, 0.72, smoothstep(0.0, 0.34, f.depthFrac)) *
        lerp(1.0, 0.42, smoothstep(0.54, 1.0, f.depthFrac));
      const alpha = clamp(notBehindBldg * densityGate * alphaDepth * clamp(snowAmt, 0, 1), 0, 0.78);
      if (alpha <= 0.02) continue;

      const dx = ((px - slX) / WORK_W) * ASPECT;
      const dy = (py - slY) / WORK_H;
      const slLight = Math.exp(Math.hypot(dx, dy) * -9.5) * streetLampOn * extEmitBoost * 1.05;
      const cr = lerp(baseR + slLight, L.skyHorizon.r * 0.78 + baseR * 0.32, f.depthFrac * 0.35);
      const cg = lerp(baseG + slLight * 0.78, L.skyHorizon.g * 0.78 + baseG * 0.32, f.depthFrac * 0.35);
      const cb = lerp(baseB + slLight * 0.48, L.skyHorizon.b * 0.78 + baseB * 0.32, f.depthFrac * 0.35);

      const spriteIdx = f.depthFrac < 0.33 ? 0 : f.depthFrac < 0.66 ? 1 : 2;
      if (slLight > 0.10) {
        const g = ctx.createRadialGradient(px, py, 0, px, py, pxRadius);
        g.addColorStop(0, `rgba(${linToByte(cr)},${linToByte(cg)},${linToByte(cb)},${alpha.toFixed(3)})`);
        g.addColorStop(0.5, `rgba(${linToByte(cr)},${linToByte(cg)},${linToByte(cb)},${(alpha * 0.38).toFixed(3)})`);
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, pxRadius, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.globalAlpha = alpha * clamp((cr + cg + cb) / 2.2, 0.28, 0.92);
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

    // LAYER 1: Sharp Lit Exterior -> Shallow Optical DoF Blur ONLY at Display AFTER Lighting, ONLY Outside!
    this._updateExteriorRelit(L, rainAmt, snowAmt, extEmitBoost, extClusters);
    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.filter = "blur(1.8px)";
    ctx.drawImage(this.extRelitCanvas, 0, 0);
    ctx.filter = "none";
    ctx.restore();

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
    this._updateTurntablePixels(L, roomAmbient, kL, kC, kR, kG, kBounce, extEmitBoost, extClusters, orbFrame, recAngle, recSpeed);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.drawImage(this.intCanvas, 0, 0);
  }

  dispose() {
    this.disposed = true;
  }
}
