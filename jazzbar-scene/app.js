// ============================================================================
// Jazz Bar Real-Time Relighting — 3-Tier Engine (WebGPU -> WebGL2 -> Canvas 2D)
// v6: Pure Unlit/Albedo Record Disc + Stationary 3D Anisotropic Light Specular,
//     Thin Fast Backlit 10-Layer Rain & Fine Soft Slow 3D Snow,
//     Real 3D Off-Screen Ceiling Room Light (14-Step Contact Shadows + GGX)
//     & True Near-Pitch-Black All-Lights-Off Mode,
//     Refined Moody Exterior Night Lighting (DoF-Smooth Normals, No Blowout),
//     and Color-Line Optical Bokeh Plant/Window Separation with Decontamination.
// ============================================================================
const APP_VERSION = "20261211-6";
window.__JAZZBAR_BOOTED__ = true;
window.__JAZZBAR_VERSION__ = APP_VERSION;

// ============================================================================
// Global State, Math Helpers & Calibrated 3D Camera Constants
// ============================================================================
const ASPECT = 2720 / 1530; // 16:9
const CAM_Z = 5.0;
const CAM_FOV_DEG = 38;
const CAM_TAN = Math.tan((CAM_FOV_DEG * 0.5 * Math.PI) / 180);
const FULL_H_UNIT = 2.0 * CAM_TAN;
const FULL_W_UNIT = FULL_H_UNIT * ASPECT;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function lerp(a, b, t) {
  return a + (b - a) * t;
}
function degToRad(d) {
  return (d * Math.PI) / 180;
}
// GLSL-style smoothstep supporting both ascending (e0 < e1) and descending (e0 > e1) edges
function smoothRange(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
function normVec3(x, y, z) {
  const l = Math.hypot(x, y, z) || 1;
  return { x: x / l, y: y / l, z: z / l };
}
function rgb(r, g, b) {
  return { r, g, b };
}
function lerpRgb(a, b, t) {
  return { r: lerp(a.r, b.r, t), g: lerp(a.g, b.g, t), b: lerp(a.b, b.b, t) };
}
function mulRgb(c, s) {
  return { r: c.r * s, g: c.g * s, b: c.b * s };
}

// Calibrated inverse-depth -> real-world metric distance (meters from camera)
function depthRawToMetersInterior(dRaw) {
  return 1.35 / (0.12 + 0.88 * Math.max(dRaw, 0.18));
}
function depthRawToMetersExterior(dRaw) {
  return 1.85 / Math.max(dRaw, 0.032);
}
function unproject3D(u, v, zMeters) {
  return {
    x: (u - 0.5) * FULL_W_UNIT * zMeters,
    y: (v - 0.5) * FULL_H_UNIT * zMeters,
    z: -zMeters,
  };
}

const ORB_PALETTES = {
  warm: { r: 1.0, g: 0.72, b: 0.38, label: "Warm" },
  cool: { r: 0.64, g: 0.84, b: 1.0, label: "Moon" },
  amber: { r: 1.0, g: 0.50, b: 0.16, label: "Amber" },
  rose: { r: 1.0, g: 0.42, b: 0.66, label: "Rose" },
};

const state = {
  timeOfDay: 12.5, // 12:30 sunny midday = exact match to sunny_original.jpg
  timelapse: false,
  weather: "clear", // 'clear' | 'rain' | 'snow'
  weatherIntensity: 1.0,
  // Separable Room Ambient Light (0.0 = near-dark sleep jazz, 1.0 = full base ambient)
  roomAmbientTarget: 1.0,
  roomAmbientCurrent: 1.0,
  // 4 interior pendant/globe lights (k = 1.0 matches sunny_original.jpg with 0/255 error)
  lamps: {
    left: { target: 1.0, current: 1.0, on: true, name: "左ペンダント" },
    center: { target: 1.0, current: 1.0, on: true, name: "中央ペンダント" },
    right: { target: 1.0, current: 1.0, on: true, name: "右ペンダント" },
    globe: { target: 1.0, current: 1.0, on: true, name: "棚グローブ灯" },
  },
  // Interactive Mouse-Movable 3D Light Orb ("光の玉")
  orb: {
    enabled: false,
    pinned: false,
    colorKey: "warm",
    intensity: 1.15,
    hoverDist: 0.42, // meters in front of hovered surface
    targetUv: { x: 0.52, y: 0.44 },
    currentUv: { x: 0.52, y: 0.44 },
    pos3d: { x: 0.05, y: -0.08, z: -1.65 },
    targetPos3d: { x: 0.05, y: -0.08, z: -1.65 },
    isExterior: false,
  },
  // Record player 3D rigid whole-disc rotation
  recordPlaying: false,
  recordAngle: 0.0, // radians
  recordSpeed: 0.0, // rad/s (target: 33.333 RPM = 3.49066 rad/s)
  // Exterior individual windows & street lights (loaded from JSON)
  extData: null,
  extStates: {}, // id -> boolean
  extForceVisible: false, // becomes true when user manually toggles exterior lights during daytime
  // Simulation time
  simTime: 0.0,
  fixedTime: null, // deterministic time override for automated screenshots
};

const TARGET_OMEGA = (33.3333 / 60.0) * Math.PI * 2.0; // 3.49066 rad/s

// ============================================================================
// Sun & Atmosphere Physical Model (Sunrise -> Midday -> Sunset -> Dusk -> Night)
// ============================================================================
function computeLightingFromTime(hour, weather, weatherInt) {
  const dayPhase = ((hour - 6.0) / 12.75) * Math.PI;
  const altDeg = Math.sin(dayPhase) * 60.0 - 2.0;
  const azDeg = lerp(-58, 52, clamp((hour - 5.5) / 13.5, 0, 1));
  const altRad = degToRad(altDeg);
  const azRad = degToRad(azDeg);

  const cosAlt = Math.cos(Math.max(altRad, -0.35));
  const sunDir = normVec3(
    Math.sin(azRad) * cosAlt,
    Math.sin(altRad),
    Math.max(0.25, Math.cos(azRad) * cosAlt)
  );

  const origAlt = degToRad(58.0);
  const origAz = degToRad(-15.0);
  const origSunDir = normVec3(
    Math.sin(origAz) * Math.cos(origAlt),
    Math.sin(origAlt),
    Math.cos(origAz) * Math.cos(origAlt)
  );

  const sunUp = smoothRange(-5.0, 18.0, altDeg);
  const golden = Math.exp(-Math.pow((altDeg - 5.5) / 10.5, 2.0));
  const twilight = Math.exp(-Math.pow((altDeg + 8.5) / 6.5, 2.0));
  const nightness = smoothRange(0.0, -14.0, altDeg);

  const overcast =
    weather === "clear" ? 0.0 : clamp(weatherInt * (weather === "rain" ? 0.72 : 0.62), 0, 0.92);

  const zenithDay = rgb(0.32, 0.56, 0.88);
  const horizonDay = rgb(0.78, 0.86, 0.94);

  const zenithGold = rgb(0.18, 0.28, 0.62);
  const horizonGold = rgb(1.22, 0.50, 0.18);

  const zenithDusk = rgb(0.022, 0.044, 0.135);
  const horizonDusk = rgb(0.32, 0.16, 0.23);

  const zenithNight = rgb(0.003, 0.007, 0.020);
  const horizonNight = rgb(0.012, 0.022, 0.050);

  let skyZenith = lerpRgb(zenithNight, zenithDusk, twilight);
  skyZenith = lerpRgb(skyZenith, zenithDay, sunUp);
  skyZenith = lerpRgb(skyZenith, zenithGold, golden * 0.68);

  let skyHorizon = lerpRgb(horizonNight, horizonDusk, twilight);
  skyHorizon = lerpRgb(skyHorizon, horizonDay, sunUp);
  skyHorizon = lerpRgb(skyHorizon, horizonGold, golden * 0.90);

  const stormTint =
    weather === "snow"
      ? mulRgb(rgb(0.45, 0.50, 0.60), 0.12 + 0.88 * sunUp + 0.22 * twilight)
      : mulRgb(rgb(0.22, 0.27, 0.35), 0.10 + 0.90 * sunUp + 0.18 * twilight);
  skyZenith = lerpRgb(skyZenith, stormTint, overcast * 0.82);
  skyHorizon = lerpRgb(skyHorizon, mulRgb(stormTint, 1.18), overcast * 0.85);

  const sunColDay = rgb(1.05, 1.01, 0.95);
  const sunColGold = rgb(1.50, 0.58, 0.16);
  const sunCol = mulRgb(
    lerpRgb(sunColDay, sunColGold, golden),
    smoothRange(-3.0, 10.0, altDeg) * (1.0 - overcast * 0.82)
  );

  // Deep moody nocturnal exterior ambient (balanced charcoal-navy so dark brick never turns oversaturated purple!)
  const extAmbDay = rgb(0.42, 0.46, 0.52);
  const extAmbGold = rgb(0.44, 0.28, 0.22);
  const extAmbDusk = rgb(0.056, 0.078, 0.160);
  const extAmbNight = rgb(0.015, 0.020, 0.034);
  let extAmb = lerpRgb(extAmbNight, extAmbDusk, twilight);
  extAmb = lerpRgb(extAmb, extAmbDay, sunUp);
  extAmb = lerpRgb(extAmb, extAmbGold, golden * 0.60);
  if (weather === "snow") {
    extAmb = mulRgb(extAmb, 1.0 + 0.18 * weatherInt);
  } else if (weather === "rain") {
    extAmb = mulRgb(extAmb, 1.0 - 0.18 * overcast);
  }

  const timeDelta = Math.abs(hour - 12.5);
  const relightBlend = clamp(Math.max(timeDelta / 1.2, overcast * 1.1), 0.0, 1.0);

  const sunUvX = lerp(-0.02, 0.16, clamp((hour - 5.2) / 13.8, 0, 1));
  const sunUvY = 0.76 + Math.sin(dayPhase) * 0.26;

  // Interior daylight drops all the way down to ~0.0005 linear at deep night so ALL-LIGHTS-OFF is truly nearly pitch black!
  const interiorDayLevel = clamp(
    (sunUp * 0.9995 + golden * 0.34 + twilight * 0.075 + 0.0005) * (1.0 - overcast * 0.32),
    0.0005,
    1.05
  );
  let interiorDayTint = lerpRgb(rgb(1.0, 1.0, 1.0), rgb(0.46, 0.64, 1.05), twilight * 0.65 + nightness * 0.88);
  interiorDayTint = lerpRgb(interiorDayTint, rgb(1.40, 0.76, 0.34), golden * (1.0 - overcast * 0.65));

  let phaseLabel = "Sunny Day";
  if (altDeg < -12) phaseLabel = "Night";
  else if (altDeg < -1) phaseLabel = hour < 12 ? "Dawn" : "Dusk";
  else if (altDeg < 14) phaseLabel = hour < 12 ? "Sunrise" : "Sunset";
  else if (altDeg < 30) phaseLabel = hour < 12 ? "Morning" : "Golden Hour";
  if (weather === "rain") phaseLabel += " · Rain";
  if (weather === "snow") phaseLabel += " · Snow";

  return {
    altDeg,
    azDeg,
    sunDir,
    origSunDir,
    sunUp,
    golden,
    twilight,
    nightness,
    overcast,
    skyZenith,
    skyHorizon,
    sunCol,
    extAmb,
    relightBlend,
    sunUv: { x: sunUvX, y: sunUvY },
    interiorDayLevel,
    interiorDayTint,
    phaseLabel,
  };
}

function kelvinToRGB(kelvin) {
  const t = clamp((kelvin - 2000) / 2500, 0, 1);
  const r = 255;
  const g = Math.round(lerp(148, 226, t));
  const b = Math.round(lerp(56, 178, t * t));
  return [r, g, b];
}

function kelvinToLinRGB(kelvin) {
  const [r, g, b] = kelvinToRGB(kelvin);
  return {
    r: Math.pow(r / 255, 2.2),
    g: Math.pow(g / 255, 2.2),
    b: Math.pow(b / 255, 2.2),
  };
}

// ============================================================================
// Dual-Layer Exterior Window & Streetlight Renderer + Live 3D Light Cluster Flux
// Produces:
//   1) `canvas` (768x768): Crisp individual glowing windows + luminaire hot cores & bloom
//   2) `spillCanvas` (384x384): Wide soft surface-relighting radiance spill field around every lit source
//   3) `clusters`: Real-time 3D light-source flux for Building A/B/C, SL_MAIN, SL_TRAF, and Interior Window Spill!
// ============================================================================
class ExteriorWindowRenderer {
  constructor(extData) {
    this.data = extData;
    this.size = 768;
    this.canvas = document.createElement("canvas");
    this.canvas.width = this.size;
    this.canvas.height = this.size;
    this.ctx = this.canvas.getContext("2d");

    this.spillSize = 384;
    this.spillCanvas = document.createElement("canvas");
    this.spillCanvas.width = this.spillSize;
    this.spillCanvas.height = this.spillSize;
    this.spillCtx = this.spillCanvas.getContext("2d");

    this.onRedraw = null;

    this.roomSeeds = {};
    extData.windows.forEach((w, idx) => {
      const pts = w.quad;
      const cx = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) * 0.25;
      const cy = (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) * 0.25;
      const wSpan = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
      const hSpan = Math.hypot(pts[3][0] - pts[0][0], pts[3][1] - pts[0][1]);
      this.roomSeeds[w.id] = {
        cx,
        cy,
        wSpan,
        hSpan,
        area: Math.max(400, wSpan * hSpan),
        curtain: (idx * 37) % 10 > 5,
        shadeFrac: 0.22 + ((idx * 19) % 7) * 0.05,
        intensity: 0.80 + ((idx * 29) % 5) * 0.07,
      };
    });

    this.clusters = {
      slMainPower: 0,
      slTrafPower: 0,
      bldgAPower: 0,
      bldgAPosUv: { x: 0.025, y: 0.78 },
      bldgACol: rgb(1.0, 0.65, 0.30),
      bldgBPower: 0,
      bldgBPosUv: { x: 0.078, y: 0.76 },
      bldgBCol: rgb(1.0, 0.66, 0.30),
      bldgCPower: 0,
      bldgCPosUv: { x: 0.165, y: 0.78 },
      bldgCCol: rgb(1.0, 0.68, 0.32),
      interiorSpill: rgb(0, 0, 0),
    };
  }

  redraw(extStates, nightVisibility, streetGlowScale) {
    const ctx = this.ctx;
    const sctx = this.spillCtx;
    const S = this.size;
    const SS = this.spillSize;

    // Solid opaque black backgrounds (zero premultiplied alpha halos on WebGPU/WebGL2/Canvas2D!)
    ctx.globalCompositeOperation = "source-over";
    ctx.filter = "none";
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, S, S);

    sctx.globalCompositeOperation = "source-over";
    sctx.filter = "none";
    sctx.fillStyle = "#000000";
    sctx.fillRect(0, 0, SS, SS);

    // Reset live 3D light cluster aggregators
    const acc = {
      A: { w: 0, x: 0, y: 0, r: 0, g: 0, b: 0 },
      B: { w: 0, x: 0, y: 0, r: 0, g: 0, b: 0 },
      C: { w: 0, x: 0, y: 0, r: 0, g: 0, b: 0 },
    };
    let slMainPower = 0;
    let slTrafPower = 0;
    let spillInR = 0, spillInG = 0, spillInB = 0;

    if (nightVisibility <= 0.005) {
      this.clusters.slMainPower = 0;
      this.clusters.slTrafPower = 0;
      this.clusters.bldgAPower = 0;
      this.clusters.bldgBPower = 0;
      this.clusters.bldgCPower = 0;
      this.clusters.interiorSpill = rgb(0, 0, 0);
      if (this.onRedraw) this.onRedraw();
      return;
    }

    // 1) Wide surface-relighting radiance spill field (`spillCanvas`) + brick-sill bounce around EVERY lit window
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    sctx.save();
    sctx.globalCompositeOperation = "lighter";

    for (const w of this.data.windows) {
      if (!extStates[w.id]) continue;
      const [r, g, b] = kelvinToRGB(w.temp);
      const lin = kelvinToLinRGB(w.temp);
      const seed = this.roomSeeds[w.id];
      const vis = Math.min(1.0, nightVisibility * seed.intensity);
      const cx = seed.cx;
      const cy = seed.cy;
      const rad = Math.min(54, Math.max(seed.wSpan, seed.hSpan) * 0.95);

      // Accumulate into live 3D building cluster light + interior window portal radiance
      const flux = vis * Math.sqrt(seed.area / 2800.0);
      const gAcc = acc[w.bldg];
      if (gAcc) {
        gAcc.w += flux;
        gAcc.x += cx * flux;
        gAcc.y += cy * flux;
        gAcc.r += lin.r * flux;
        gAcc.g += lin.g * flux;
        gAcc.b += lin.b * flux;
      }
      // Building C is closest across the street -> contributes subtle warm light into Jazz Bar window!
      const bldgInGain = w.bldg === "C" ? 0.032 : w.bldg === "B" ? 0.016 : 0.008;
      spillInR += lin.r * flux * bldgInGain;
      spillInG += lin.g * flux * bldgInGain;
      spillInB += lin.b * flux * bldgInGain;

      // Restrained local sill & reveal bloom on core canvas (keeps brick detail sharp, zero blowout!)
      const grd = ctx.createRadialGradient(cx, cy, rad * 0.06, cx, cy, rad * 0.66);
      grd.addColorStop(0.0, `rgba(${r},${g},${b},${(0.15 * vis).toFixed(3)})`);
      grd.addColorStop(0.45, `rgba(${r},${Math.round(g * 0.76)},${Math.round(b * 0.45)},${(0.055 * vis).toFixed(3)})`);
      grd.addColorStop(1.0, "rgba(0,0,0,0)");
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(cx, cy, rad * 0.66, 0, Math.PI * 2);
      ctx.fill();

      // Focused directional light-spill lobe on spillCanvas (subtle local brick reveal & sidewalk warmth without brightening whole street!)
      const sx = cx * 0.5;
      const sy = cy * 0.5;
      const isShop = w.id.endsWith("S") || w.id.startsWith("C1_");
      const spillRad = isShop
        ? Math.min(54, Math.max(seed.wSpan, seed.hSpan) * 0.52)
        : Math.min(34, Math.max(seed.wSpan, seed.hSpan) * 0.48);
      const syOff = sy + spillRad * (isShop ? 0.22 : 0.12);
      const sg = sctx.createRadialGradient(sx, syOff, spillRad * 0.08, sx, syOff, spillRad);
      const spAlpha = (isShop ? 0.21 : 0.14) * vis;
      sg.addColorStop(0.0, `rgba(${r},${g},${b},${Math.min(0.45, spAlpha).toFixed(3)})`);
      sg.addColorStop(0.42, `rgba(${r},${Math.round(g * 0.72)},${Math.round(b * 0.40)},${(spAlpha * 0.38).toFixed(3)})`);
      sg.addColorStop(0.78, `rgba(${r},${Math.round(g * 0.58)},${Math.round(b * 0.24)},${(spAlpha * 0.09).toFixed(3)})`);
      sg.addColorStop(1.0, "rgba(0,0,0,0)");
      sctx.fillStyle = sg;
      sctx.beginPath();
      sctx.ellipse(sx, syOff, spillRad * (isShop ? 1.05 : 0.85), spillRad * 0.95, 0, 0, Math.PI * 2);
      sctx.fill();
    }
    ctx.restore();
    sctx.restore();

    // 2) Crisp individual lit building windows matching exact quad geometry & camera bokeh
    for (const w of this.data.windows) {
      if (!extStates[w.id]) continue;
      const [r, g, b] = kelvinToRGB(w.temp);
      const seed = this.roomSeeds[w.id];
      const vis = Math.min(1.0, nightVisibility * seed.intensity);
      const pts = w.quad;
      const minY = Math.min(pts[0][1], pts[1][1]);
      const maxY = Math.max(pts[2][1], pts[3][1]);
      const midX = seed.cx;

      const inset = pts.map(([px, py]) => [
        px + (midX - px) * 0.05,
        py + ((minY + maxY) * 0.5 - py) * 0.04,
      ]);

      ctx.save();
      ctx.globalCompositeOperation = "screen";
      ctx.filter = `blur(${(w.blur * 0.60).toFixed(1)}px)`;
      ctx.beginPath();
      ctx.moveTo(inset[0][0], inset[0][1]);
      ctx.lineTo(inset[1][0], inset[1][1]);
      ctx.lineTo(inset[2][0], inset[2][1]);
      ctx.lineTo(inset[3][0], inset[3][1]);
      ctx.closePath();

      const grad = ctx.createLinearGradient(midX, minY, midX, maxY);
      grad.addColorStop(0.0, `rgba(${r},${Math.min(255, g + 26)},${Math.min(255, b + 38)},${(0.84 * vis).toFixed(3)})`);
      grad.addColorStop(0.48, `rgba(${r},${Math.min(255, g + 10)},${Math.min(255, b + 12)},${(0.72 * vis).toFixed(3)})`);
      grad.addColorStop(1.0, `rgba(${Math.round(r * 0.80)},${Math.round(g * 0.62)},${Math.round(b * 0.38)},${(0.46 * vis).toFixed(3)})`);
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.clip();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = `rgba(18, 10, 6, ${(0.48 * vis).toFixed(3)})`;
      const midY = (minY + maxY) * 0.5;
      ctx.fillRect(0, midY - 1.5, S, 3);
      if (seed.curtain) {
        ctx.fillStyle = `rgba(16, 10, 6, ${(0.38 * vis).toFixed(3)})`;
        ctx.fillRect(0, minY, S, (maxY - minY) * seed.shadeFrac);
      }
      ctx.restore();
    }

    // 3) Street Lamp (SL_MAIN): Moody nocturnal sodium-amber luminaire + delicate halo + focused street pool (no daytime blowout!)
    const slMain = this.data.street_lights.find((s) => s.id === "SL_MAIN");
    if (slMain && extStates["SL_MAIN"]) {
      const [sx, sy] = slMain.pos;
      const sv = Math.min(1.0, nightVisibility * streetGlowScale);
      slMainPower = sv;

      // Subtle warm amber radiance entering Jazz Bar window (localized near-window spill!)
      spillInR += 0.22 * sv;
      spillInG += 0.135 * sv;
      spillInB += 0.048 * sv;

      ctx.save();
      ctx.globalCompositeOperation = "lighter";

      // Subtle atmospheric light cone descending onto the street & sidewalk
      ctx.filter = "blur(16px)";
      const cone = ctx.createLinearGradient(sx, sy, sx + 8, 645);
      cone.addColorStop(0.0, `rgba(255, 214, 138, ${(0.16 * sv).toFixed(3)})`);
      cone.addColorStop(0.38, `rgba(255, 178, 88, ${(0.055 * sv).toFixed(3)})`);
      cone.addColorStop(1.0, `rgba(255, 155, 68, ${(0.018 * sv).toFixed(3)})`);
      ctx.fillStyle = cone;
      ctx.beginPath();
      ctx.moveTo(sx - 8, sy + 2);
      ctx.lineTo(sx + 10, sy + 2);
      ctx.lineTo(sx + 84, 650);
      ctx.lineTo(sx - 74, 650);
      ctx.closePath();
      ctx.fill();

      // Atmospheric optical bloom halo around luminaire head (controlled radius, rich nocturnal contrast!)
      ctx.filter = "blur(8px)";
      const bloom = ctx.createRadialGradient(sx, sy, 2, sx, sy, 54);
      bloom.addColorStop(0.0, `rgba(255, 228, 172, ${(0.42 * sv).toFixed(3)})`);
      bloom.addColorStop(0.34, `rgba(255, 184, 92, ${(0.14 * sv).toFixed(3)})`);
      bloom.addColorStop(0.72, `rgba(255, 148, 56, ${(0.03 * sv).toFixed(3)})`);
      bloom.addColorStop(1.0, "rgba(0,0,0,0)");
      ctx.fillStyle = bloom;
      ctx.beginPath();
      ctx.arc(sx, sy, 54, 0, Math.PI * 2);
      ctx.fill();

      // Incandescent hot core
      ctx.filter = "blur(1.8px)";
      const core = ctx.createRadialGradient(sx, sy, 1.2, sx, sy, 20);
      core.addColorStop(0.0, `rgba(255, 252, 236, ${Math.min(0.95, 0.92 * sv).toFixed(3)})`);
      core.addColorStop(0.30, `rgba(255, 224, 154, ${(0.76 * sv).toFixed(3)})`);
      core.addColorStop(0.64, `rgba(255, 176, 82, ${(0.20 * sv).toFixed(3)})`);
      core.addColorStop(1.0, "rgba(0,0,0,0)");
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(sx, sy, 20, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Focused streetlamp spill on spillCanvas
      sctx.save();
      sctx.globalCompositeOperation = "lighter";
      const spg = sctx.createRadialGradient(sx * 0.5, sy * 0.5 + 28, 6, sx * 0.5, sy * 0.5 + 40, 76);
      spg.addColorStop(0.0, `rgba(255, 206, 122, ${(0.24 * sv).toFixed(3)})`);
      spg.addColorStop(0.48, `rgba(255, 170, 78, ${(0.09 * sv).toFixed(3)})`);
      spg.addColorStop(1.0, "rgba(0,0,0,0)");
      sctx.fillStyle = spg;
      sctx.beginPath();
      sctx.arc(sx * 0.5, sy * 0.5 + 40, 76, 0, Math.PI * 2);
      sctx.fill();
      sctx.restore();
    }

    // 4) Traffic Signal (SL_TRAF): Restrained amber signal + gentle foliage warmth
    const slTraf = this.data.street_lights.find((s) => s.id === "SL_TRAF");
    if (slTraf && extStates["SL_TRAF"]) {
      const [tx, ty] = slTraf.pos;
      const tv = Math.min(1.0, Math.max(0.35, nightVisibility) * streetGlowScale);
      slTrafPower = tv;

      spillInR += 0.06 * tv;
      spillInG += 0.026 * tv;
      spillInB += 0.006 * tv;

      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.filter = "blur(5px)";
      const tHalo = ctx.createRadialGradient(tx, ty, 2, tx, ty, 30);
      tHalo.addColorStop(0.0, `rgba(255, 204, 98, ${(0.40 * tv).toFixed(3)})`);
      tHalo.addColorStop(0.45, `rgba(255, 136, 24, ${(0.14 * tv).toFixed(3)})`);
      tHalo.addColorStop(1.0, "rgba(0,0,0,0)");
      ctx.fillStyle = tHalo;
      ctx.beginPath();
      ctx.arc(tx, ty, 30, 0, Math.PI * 2);
      ctx.fill();

      ctx.filter = "blur(1.8px)";
      const tg = ctx.createRadialGradient(tx, ty, 1.0, tx, ty, 13);
      tg.addColorStop(0.0, `rgba(255, 232, 138, ${(0.88 * tv).toFixed(3)})`);
      tg.addColorStop(0.40, `rgba(255, 148, 28, ${(0.48 * tv).toFixed(3)})`);
      tg.addColorStop(1.0, "rgba(0,0,0,0)");
      ctx.fillStyle = tg;
      ctx.beginPath();
      ctx.arc(tx, ty, 13, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      sctx.save();
      sctx.globalCompositeOperation = "lighter";
      const tsp = sctx.createRadialGradient(tx * 0.5, ty * 0.5 + 6, 4, tx * 0.5, ty * 0.5 + 8, 46);
      tsp.addColorStop(0.0, `rgba(255, 162, 42, ${(0.26 * tv).toFixed(3)})`);
      tsp.addColorStop(0.55, `rgba(255, 120, 20, ${(0.09 * tv).toFixed(3)})`);
      tsp.addColorStop(1.0, "rgba(0,0,0,0)");
      sctx.fillStyle = tsp;
      sctx.beginPath();
      sctx.arc(tx * 0.5, ty * 0.5 + 8, 46, 0, Math.PI * 2);
      sctx.fill();
      sctx.restore();
    }

    // Finalize live 3D cluster positions & powers
    const finalizeCluster = (g, defUv) => {
      if (g.w <= 1e-4) return { power: 0, uv: defUv, col: rgb(1.0, 0.66, 0.30) };
      const px = g.x / g.w;
      const py = g.y / g.w;
      return {
        power: clamp(g.w * 0.24, 0, 1.8),
        uv: { x: px / 2720, y: 1.0 - py / 1530 },
        col: rgb(g.r / g.w, g.g / g.w, g.b / g.w),
      };
    };
    const cA = finalizeCluster(acc.A, { x: 0.025, y: 0.78 });
    const cB = finalizeCluster(acc.B, { x: 0.078, y: 0.76 });
    const cC = finalizeCluster(acc.C, { x: 0.165, y: 0.78 });

    this.clusters.slMainPower = slMainPower;
    this.clusters.slTrafPower = slTrafPower;
    this.clusters.bldgAPower = cA.power;
    this.clusters.bldgAPosUv = cA.uv;
    this.clusters.bldgACol = cA.col;
    this.clusters.bldgBPower = cB.power;
    this.clusters.bldgBPosUv = cB.uv;
    this.clusters.bldgBCol = cB.col;
    this.clusters.bldgCPower = cC.power;
    this.clusters.bldgCPosUv = cC.uv;
    this.clusters.bldgCCol = cC.col;
    // Soft-compress interior spill so toggling even a few windows or SL_MAIN produces clear, realistic warm spill into the bar!
    this.clusters.interiorSpill = rgb(
      clamp(spillInR, 0, 1.35),
      clamp(spillInG, 0, 1.05),
      clamp(spillInB, 0, 0.65)
    );

    if (this.onRedraw) this.onRedraw();
  }
}

function planeSizeAtZ(z) {
  const dist = CAM_Z - z;
  const h = 2.0 * dist * CAM_TAN;
  const w = h * ASPECT;
  return [w, h];
}

// Lightweight CPU depth sampler (340x191) for positioning the Mouse-Movable 3D Light Orb accurately in 3D space!
function createCpuDepthSampler(depthMasksImg) {
  const W = 340, H = 191;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(depthMasksImg, 0, 0, W, H);
  const data = ctx.getImageData(0, 0, W, H).data;
  const depthR = new Float32Array(W * H);
  const intA = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) {
    depthR[i] = data[i * 4] / 255.0;
    intA[i] = data[i * 4 + 3] / 255.0;
  }
  return function sampleAtUv(u, v) {
    // u in [0..1] left->right, v in [0..1] bottom->top
    const cx = clamp(Math.round(u * (W - 1)), 0, W - 1);
    const cy = clamp(Math.round((1.0 - v) * (H - 1)), 0, H - 1);
    let dSum = 0, aSum = 0, cnt = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const y = clamp(cy + dy, 0, H - 1);
      for (let dx = -1; dx <= 1; dx++) {
        const x = clamp(cx + dx, 0, W - 1);
        const idx = y * W + x;
        dSum += depthR[idx];
        aSum += intA[idx];
        cnt++;
      }
    }
    return { depth: dSum / cnt, isInterior: aSum / cnt > 0.5 };
  };
}

// ============================================================================
// Bulletproof Error Formatting (ALWAYS: name + message + stack first line, NEVER "undefined")
// ============================================================================
const diagnostics = {
  appVersion: APP_VERSION,
  requestedBackend: "auto",
  strictBackend: false,
  activeBackend: "none",
  webgpuAttempted: false,
  webgpuReason: null,
  webgl2Probe: null,
  canvas2dAvailable: null,
  attempts: [],
  runtimeFallbacks: [],
};

function sanitizeToken(val, fallback) {
  if (typeof val !== "string") return fallback;
  const s = val.trim();
  if (!s || /^undefined$/i.test(s) || /^null$/i.test(s) || s === "[object Object]") return fallback;
  return s;
}

function extractStackFirstLine(err, fallbackSite = "") {
  const rawStack = err && typeof err === "object" && typeof err.stack === "string" ? err.stack : "";
  if (rawStack.trim()) {
    const lines = rawStack
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const frame =
      lines.find((l) => /^at\s+/.test(l) || /^[^:\s]*@\S+:\d+/.test(l)) ||
      lines.slice(1).find((l) => /https?:\/\/\S+:\d+/.test(l));
    if (frame) return frame;
    if (lines.length > 1) return lines[1];
    if (lines.length === 1 && !/^Error\b/i.test(lines[0])) return lines[0];
  }
  if (err && typeof err === "object" && typeof err.filename === "string" && err.filename) {
    return `at ${err.filename}:${err.lineno || 0}:${err.colno || 0}`;
  }
  if (fallbackSite && typeof fallbackSite === "string" && fallbackSite.trim()) {
    return fallbackSite.trim();
  }
  try {
    const synth = new Error().stack || "";
    const lines = synth
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const caller = lines.find(
      (l) =>
        (/^at\s+/.test(l) || /@\S+:\d+/.test(l)) &&
        !l.includes("extractStackFirstLine") &&
        !l.includes("formatError")
    );
    if (caller) return caller;
  } catch {}
  return `at app.js?v=${APP_VERSION} (no stack frame)`;
}

function formatError(err, fallbackSite = "") {
  let name = "Error";
  let message = "";
  let stackFirstLine = extractStackFirstLine(err, fallbackSite);
  let detailLines = [];

  if (err === null) {
    name = "NullRejectionError";
    message = "Thrown value was null (no Error object provided)";
    detailLines = [`${name}: ${message}`, `    ${stackFirstLine}`];
  } else if (err === undefined) {
    name = "MissingError";
    message = "Thrown value was unset (no Error object provided)";
    detailLines = [`${name}: ${message}`, `    ${stackFirstLine}`];
  } else if (typeof err === "string") {
    name = "ThrownStringError";
    message = sanitizeToken(err, "Thrown empty or unset error string");
    detailLines = [`${name}: ${message}`, `    ${stackFirstLine}`];
  } else if (
    (typeof Event !== "undefined" && err instanceof Event) ||
    (typeof err === "object" && typeof err.type === "string" && "target" in err && !("stack" in err))
  ) {
    name = sanitizeToken(err.constructor?.name, "DOMEventError");
    const target = err.target || err.srcElement || null;
    const tag = target && target.tagName ? `<${String(target.tagName).toLowerCase()}>` : "";
    const src = (target && (target.currentSrc || target.src || target.href)) || "";
    const evMsg = sanitizeToken(err.message, "");
    message = evMsg
      ? `(${err.type}) ${evMsg}`
      : src
        ? `Resource load failed (${err.type}) for ${tag ? tag + " " : ""}${src}`
        : `DOM event error (type="${err.type}")`;
    if (err.filename) {
      stackFirstLine = `at ${err.filename}:${err.lineno || 0}:${err.colno || 0}`;
    }
    detailLines = [`${name}: ${message}`, `    ${stackFirstLine}`];
    if (err.error) {
      detailLines.push(`Inner: ${formatError(err.error, stackFirstLine).detail}`);
    }
  } else if (
    err instanceof Error ||
    (typeof err === "object" && ("message" in err || "stack" in err || "name" in err || "reason" in err))
  ) {
    const ctorName = err.constructor && err.constructor.name !== "Object" ? err.constructor.name : "";
    name = sanitizeToken(err.name, sanitizeToken(ctorName, "Error"));
    const rawMsg = sanitizeToken(err.message, "");
    const extraType = typeof err.type === "string" && err.type ? `[${err.type}] ` : "";
    const extraApi = typeof err.api === "string" && err.api ? `${err.api} ` : "";
    const extraReason = typeof err.reason === "string" && err.reason ? ` (reason: ${err.reason})` : "";

    let combined = `${extraApi}${extraType}${rawMsg}${extraReason}`.trim();
    if (combined.startsWith(`${name}:`)) {
      combined = combined.slice(name.length + 1).trim();
    }
    if (!combined) {
      try {
        const json = JSON.stringify(err);
        combined = json && json !== "{}" ? json : "(no error message provided)";
      } catch {
        combined = "(no error message provided)";
      }
    }
    message = sanitizeToken(combined, "(no error message provided)");
    if (typeof err.stack === "string" && err.stack.trim()) {
      detailLines.push(err.stack.trim());
    } else {
      detailLines.push(`${name}: ${message}`, `    ${stackFirstLine}`);
    }
    if (err.cause) {
      detailLines.push(`Caused by: ${formatError(err.cause, stackFirstLine).detail}`);
    }
  } else {
    name = sanitizeToken(
      typeof err === "symbol" ? "SymbolError" : err?.constructor?.name || typeof err,
      "NonErrorThrown"
    );
    let text = "";
    try {
      if (typeof err === "object") {
        const j = JSON.stringify(err);
        text = typeof j === "string" ? j : "";
      } else {
        text = String(err);
      }
    } catch {
      text = Object.prototype.toString.call(err);
    }
    if (!text || text === "{}" || text === "[object Object]") {
      text = `Thrown ${Object.prototype.toString.call(err)}`;
    }
    message = sanitizeToken(text, "Non-Error value thrown");
    detailLines = [`${name}: ${message}`, `    ${stackFirstLine}`];
  }

  name = sanitizeToken(name, "Error");
  message = sanitizeToken(message, "(no error message provided)");
  stackFirstLine = sanitizeToken(stackFirstLine, `at app.js?v=${APP_VERSION} (no stack frame)`);

  const summary = `${name}: ${message}`;
  const oneLine = `${summary} | ${stackFirstLine}`;
  return {
    name,
    message,
    stackFirstLine,
    summary,
    oneLine,
    detail: detailLines.join("\n"),
  };
}

function buildBadgeErrorText(formatted, maxLen = 170) {
  const full = `${formatted.name}: ${formatted.message} | ${formatted.stackFirstLine}`;
  if (full.length <= maxLen) return full;
  const stackPart =
    formatted.stackFirstLine.length > 68
      ? formatted.stackFirstLine.slice(0, 65) + "…"
      : formatted.stackFirstLine;
  const overhead = formatted.name.length + 2 + 3 + stackPart.length;
  const msgBudget = Math.max(24, maxLen - overhead);
  const shortMsg =
    formatted.message.length > msgBudget
      ? formatted.message.slice(0, msgBudget - 1) + "…"
      : formatted.message;
  return `${formatted.name}: ${shortMsg} | ${stackPart}`;
}

function setLoadingStatus(text) {
  if (window.__JAZZBAR_FATAL_SHOWN__) return;
  const loadingText = document.getElementById("loading-text");
  const badge = document.getElementById("backend-badge");
  if (loadingText) loadingText.textContent = text;
  if (badge) {
    badge.classList.remove("error", "fallback", "fallback-2d");
    badge.textContent = text;
  }
}

function hideLoadingOverlay() {
  const overlay = document.getElementById("loading-overlay");
  if (overlay) overlay.classList.add("hidden");
}

function updateBackendBadge(backendName) {
  const badge = document.getElementById("backend-badge");
  if (!badge) return;
  badge.classList.remove("error", "fallback", "fallback-2d");
  if (backendName === "webgpu") {
    badge.textContent = "Three.js WebGPU";
  } else if (backendName === "webgl2") {
    badge.classList.add("fallback");
    badge.textContent = "Three.js WebGL2 Fallback";
  } else {
    badge.classList.add("fallback-2d");
    badge.textContent = "Canvas 2D Software Fallback";
  }
}

function showFatalError(err, title = "シーンを描画できませんでした (Rendering Error)", fallbackSite = "") {
  window.__JAZZBAR_FATAL_SHOWN__ = true;
  const formatted = formatError(err, fallbackSite);
  console.error("[JazzBar Fatal]", formatted.oneLine, err);

  hideLoadingOverlay();

  const badge = document.getElementById("backend-badge");
  if (badge) {
    badge.classList.remove("fallback", "fallback-2d");
    badge.classList.add("error");
    badge.textContent = buildBadgeErrorText(formatted);
    badge.title = formatted.oneLine;
  }

  const overlay = document.getElementById("error-overlay");
  const titleEl = document.getElementById("error-title");
  const summaryEl = document.getElementById("error-summary");
  const stackLineEl = document.getElementById("error-stack-line");
  const detailsEl = document.getElementById("error-details");
  const retryWebGLBtn = document.getElementById("retry-webgl2-btn");
  const retryCanvas2DBtn = document.getElementById("retry-canvas2d-btn");
  const reloadBtn = document.getElementById("reload-page-btn");

  if (titleEl) titleEl.textContent = title;
  if (summaryEl) summaryEl.textContent = formatted.summary;
  if (stackLineEl) stackLineEl.textContent = formatted.stackFirstLine;

  if (detailsEl) {
    const diagLines = [
      `Summary: ${formatted.summary}`,
      `Stack (1st frame): ${formatted.stackFirstLine}`,
      "",
      formatted.detail,
      "",
      "--- Environment & Backend Diagnostics ---",
      `App version: ${APP_VERSION}`,
      `Requested backend: ${diagnostics.requestedBackend}${diagnostics.strictBackend ? " (strict)" : ""}`,
      `Active backend: ${diagnostics.activeBackend}`,
      `navigator.gpu present: ${typeof navigator !== "undefined" && !!navigator.gpu}`,
      diagnostics.webgpuReason ? `WebGPU status: ${diagnostics.webgpuReason}` : null,
      diagnostics.webgl2Probe ? `WebGL2 probe: ${JSON.stringify(diagnostics.webgl2Probe)}` : null,
      diagnostics.canvas2dAvailable !== null ? `Canvas 2D available: ${diagnostics.canvas2dAvailable}` : null,
      diagnostics.attempts.length ? `Attempts:\n  - ${diagnostics.attempts.join("\n  - ")}` : null,
      diagnostics.runtimeFallbacks.length
        ? `Runtime fallbacks:\n  - ${diagnostics.runtimeFallbacks.join("\n  - ")}`
        : null,
      `URL: ${window.location.href}`,
      `UserAgent: ${navigator.userAgent}`,
    ].filter(Boolean);
    detailsEl.textContent = diagLines.join("\n");
  }

  if (retryWebGLBtn) {
    retryWebGLBtn.textContent =
      diagnostics.requestedBackend === "webgl2" ? "自動モードで再試行" : "WebGL2 モードで再試行";
    retryWebGLBtn.onclick = () => {
      const u = new URL(window.location.href);
      u.searchParams.delete("strict");
      if (diagnostics.requestedBackend === "webgl2") u.searchParams.delete("backend");
      else u.searchParams.set("backend", "webgl2");
      u.searchParams.set("v", APP_VERSION);
      window.location.href = u.toString();
    };
  }
  if (retryCanvas2DBtn) {
    retryCanvas2DBtn.onclick = () => {
      const u = new URL(window.location.href);
      u.searchParams.delete("strict");
      u.searchParams.set("backend", "canvas2d");
      u.searchParams.set("v", APP_VERSION);
      window.location.href = u.toString();
    };
  }
  if (reloadBtn) {
    reloadBtn.onclick = () => window.location.reload();
  }
  if (overlay) overlay.classList.remove("hidden");
  return formatted;
}

window.__JAZZBAR_FORMAT_ERROR__ = formatError;
window.__JAZZBAR_SHOW_FATAL__ = showFatalError;

window.addEventListener("error", (ev) => {
  if (!window.__JAZZBAR_READY__ && !window.__JAZZBAR_FATAL_SHOWN__) {
    const site = ev.filename ? `at ${ev.filename}:${ev.lineno || 0}:${ev.colno || 0}` : "at window.onerror";
    showFatalError(ev.error || ev, "初期化中にエラーが発生しました (Startup Error)", site);
  }
});
window.addEventListener("unhandledrejection", (ev) => {
  if (!window.__JAZZBAR_READY__ && !window.__JAZZBAR_FATAL_SHOWN__) {
    showFatalError(ev.reason, "非同期処理中にエラーが発生しました (Unhandled Rejection)", "at window.onunhandledrejection");
  }
});

// ============================================================================
// Safe Asset Loaders (JSON + Unified HTMLImageElement with HTTP Status & Fallbacks)
// ============================================================================
async function fetchJson(url) {
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new Error(`Network error while fetching "${url}": ${formatError(e).summary}`);
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch "${url}": HTTP ${res.status} ${res.statusText || ""}`.trim());
  }
  try {
    return await res.json();
  } catch (e) {
    throw new Error(`Invalid JSON in "${url}": ${formatError(e).summary}`);
  }
}

async function diagnoseHttpStatus(url) {
  try {
    const r = await fetch(url, { method: "HEAD" });
    return `HTTP ${r.status}${r.statusText ? " " + r.statusText : ""}`;
  } catch (e) {
    return formatError(e).summary;
  }
}

function loadImageSingle(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = async () => {
      try {
        if (typeof img.decode === "function") await img.decode();
      } catch {}
      resolve(img);
    };
    img.onerror = async (errEvent) => {
      const evInfo = formatError(errEvent, `at loadImageSingle (${url})`).summary;
      const httpInfo = await diagnoseHttpStatus(url);
      reject(new Error(`Failed to load texture "${url}" (${httpInfo}; ${evInfo})`));
    };
    img.src = url;
  });
}

async function loadImageWithFallback(urls) {
  const list = Array.isArray(urls) ? urls : [urls];
  const errors = [];
  for (let i = 0; i < list.length; i++) {
    try {
      return await loadImageSingle(list[i]);
    } catch (e) {
      const msg = e instanceof Error && e.message ? e.message : formatError(e).summary;
      errors.push(msg);
      if (i + 1 < list.length) {
        console.warn(`[JazzBar] Asset "${list[i]}" failed (${msg}); trying fallback "${list[i + 1]}"`);
      }
    }
  }
  throw new Error(errors.join(" | "));
}

// ============================================================================
// Backend Probing (WebGPU -> WebGL2 -> Canvas 2D)
// ============================================================================
function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    Promise.resolve(promise).then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function probeWebGPU(timeoutMs = 4000) {
  if (typeof navigator === "undefined" || !navigator.gpu || typeof navigator.gpu.requestAdapter !== "function") {
    return { ok: false, reason: "navigator.gpu is unavailable in this browser" };
  }
  try {
    const adapter = await withTimeout(
      navigator.gpu.requestAdapter({ powerPreference: "high-performance" }),
      timeoutMs,
      "navigator.gpu.requestAdapter"
    );
    if (!adapter) {
      return { ok: false, reason: "navigator.gpu.requestAdapter() returned null (no compatible WebGPU adapter)" };
    }
    return { ok: true, adapter };
  } catch (e) {
    return { ok: false, reason: `WebGPU adapter request failed: ${formatError(e).summary}` };
  }
}

function probeWebGL2() {
  const testCanvas = document.createElement("canvas");
  testCanvas.width = 2;
  testCanvas.height = 2;
  const attempts = [
    { antialias: true, alpha: true, depth: true, stencil: false },
    { antialias: false, alpha: true, depth: true, stencil: false },
    { antialias: false, alpha: false, depth: true, stencil: false },
  ];
  for (const attrs of attempts) {
    try {
      const gl = testCanvas.getContext("webgl2", attrs);
      if (gl) {
        const info = {
          ok: true,
          antialias: attrs.antialias,
          maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
          maxTextureUnits: gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS),
          version: gl.getParameter(gl.VERSION),
          renderer: gl.getParameter(gl.RENDERER),
        };
        const loseExt = gl.getExtension("WEBGL_lose_context");
        if (loseExt) loseExt.loseContext();
        return info;
      }
    } catch {}
  }
  return {
    ok: false,
    reason: "canvas.getContext('webgl2') returned null (WebGL2 is disabled or unsupported in this browser/GPU environment)",
  };
}

function probeCanvas2D() {
  try {
    const c = document.createElement("canvas");
    c.width = 2;
    c.height = 2;
    return !!c.getContext("2d");
  } catch {
    return false;
  }
}

function getBackendRequest() {
  const q = new URLSearchParams(window.location.search);
  const b = (q.get("backend") || "auto").toLowerCase();
  const strict = q.get("strict") === "1" || q.get("strict") === "true";
  if (b === "canvas2d" || b === "2d" || b === "software") return { backend: "canvas2d", strict };
  if (b === "webgl2" || b === "webgl") return { backend: "webgl2", strict };
  if (b === "webgpu") return { backend: "webgpu", strict };
  return { backend: "auto", strict };
}

// ============================================================================
// Tier 1 & Tier 2 Engine Builder: Three.js WebGPU / WebGL2 TSL 5-Layer Scene
// ============================================================================
let cachedThreeModules = null;
async function loadThreeModules() {
  if (cachedThreeModules) return cachedThreeModules;
  const [THREE, TSL] = await Promise.all([
    import("./vendor/three/three.webgpu.js"),
    import("./vendor/three/three.tsl.js"),
  ]);
  cachedThreeModules = { THREE, TSL };
  return cachedThreeModules;
}

function makeThreeTexture(THREE, img, isColor = true) {
  const t = new THREE.Texture(img);
  t.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.minFilter = THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.flipY = true;
  t.needsUpdate = true;
  return t;
}

function buildThreeEngine({ THREE, TSL, renderer, isWebGPU, images, sceneCfg, extWinRenderer, onShaderOrRuntimeError }) {
  const {
    Fn, uv, uniform, texture, vec2, vec3, float, Loop, If, mix, clamp: tslClamp,
    smoothstep, pow, max, min, abs, sin, cos, fract, floor, dot, normalize,
    length, exp, screenUV, attribute, positionLocal,
  } = TSL;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(CAM_FOV_DEG, ASPECT, 0.1, 50.0);
  camera.position.set(0, 0, CAM_Z);
  camera.lookAt(0, 0, 0);

  const texOrig = makeThreeTexture(THREE, images.orig, true);
  const texIntAlpha = makeThreeTexture(THREE, images.intAlpha, false);
  const texExtClean = makeThreeTexture(THREE, images.extClean, true);
  const texDepthMasks = makeThreeTexture(THREE, images.depthMasks, false);
  const texNormal = makeThreeTexture(THREE, images.normal, false);
  const texMaterial = makeThreeTexture(THREE, images.material, false);
  const texGlassRefl = makeThreeTexture(THREE, images.glassRefl, true);
  const texLightL = makeThreeTexture(THREE, images.lightL, true);
  const texLightC = makeThreeTexture(THREE, images.lightC, true);
  const texLightR = makeThreeTexture(THREE, images.lightR, true);
  const texLightG = makeThreeTexture(THREE, images.lightG, true);
  const texLightBounce = makeThreeTexture(THREE, images.lightBounce, true);
  const texLightDay = makeThreeTexture(THREE, images.lightDay, true);
  const texRecDisc = makeThreeTexture(THREE, images.recDisc, true);
  const texRecMasks = makeThreeTexture(THREE, images.recMasks, false);

  const extWinTex = new THREE.CanvasTexture(extWinRenderer.canvas);
  extWinTex.colorSpace = THREE.SRGBColorSpace;
  extWinTex.minFilter = THREE.LinearFilter;
  extWinTex.magFilter = THREE.LinearFilter;
  extWinTex.generateMipmaps = false;

  const extSpillTex = new THREE.CanvasTexture(extWinRenderer.spillCanvas);
  extSpillTex.colorSpace = THREE.SRGBColorSpace;
  extSpillTex.minFilter = THREE.LinearFilter;
  extSpillTex.magFilter = THREE.LinearFilter;
  extSpillTex.generateMipmaps = false;

  extWinRenderer.onRedraw = () => {
    extWinTex.needsUpdate = true;
    extSpillTex.needsUpdate = true;
  };

  const allTextures = [
    texOrig, texIntAlpha, texExtClean, texDepthMasks, texNormal, texMaterial, texGlassRefl,
    texLightL, texLightC, texLightR, texLightG, texLightBounce, texLightDay,
    texRecDisc, texRecMasks, extWinTex, extSpillTex,
  ];

  // Shared Real-Time Uniforms
  const uTime = uniform(0.0);
  const uSunDir = uniform(new THREE.Vector3(-0.15, 0.85, 0.50));
  const uOrigSunDir = uniform(new THREE.Vector3(-0.15, 0.85, 0.50));
  const uSunUv = uniform(new THREE.Vector2(0.06, 0.92));
  const uSkyZenith = uniform(new THREE.Color(0.35, 0.58, 0.90));
  const uSkyHorizon = uniform(new THREE.Color(0.80, 0.88, 0.96));
  const uSunCol = uniform(new THREE.Color(1.05, 1.0, 0.94));
  const uExtAmb = uniform(new THREE.Color(0.42, 0.46, 0.52));
  const uRelightBlend = uniform(0.0);
  const uNightness = uniform(0.0);
  const uGolden = uniform(0.0);
  const uOvercast = uniform(0.0);

  const uRainAmount = uniform(0.0);
  const uSnowAmount = uniform(0.0);

  // Separable Interior Room Ambient + 4 Pendant/Globe Lamps
  const uRoomAmbient = uniform(1.0);
  const uKL = uniform(1.0);
  const uKC = uniform(1.0);
  const uKR = uniform(1.0);
  const uKG = uniform(1.0);
  const uKBounce = uniform(1.0);
  const uDayLevel = uniform(1.0);
  const uDayTint = uniform(new THREE.Color(1.0, 1.0, 1.0));

  // Exterior Real Light Sources & Live Interior Spill
  const uExtEmitBoost = uniform(0.0);
  const uStreetLampOn = uniform(1.0);
  const uSlMainPower = uniform(0.0);
  const uSlTrafPower = uniform(0.0);
  const uBldgBPos = uniform(new THREE.Vector2(0.078, 0.76));
  const uBldgBPower = uniform(0.0);
  const uBldgCPos = uniform(new THREE.Vector2(0.165, 0.78));
  const uBldgCPower = uniform(0.0);
  const uExtIntSpill = uniform(new THREE.Color(0.0, 0.0, 0.0));

  // Mouse-Movable 3D Light Orb ("光の玉")
  const uOrbEnabled = uniform(0.0);
  const uOrbPos = uniform(new THREE.Vector3(0.05, -0.08, -1.65));
  const uOrbUv = uniform(new THREE.Vector2(0.52, 0.44));
  const uOrbColor = uniform(new THREE.Color(1.0, 0.72, 0.38));
  const uOrbIntensity = uniform(1.15);
  const uOrbIsExt = uniform(0.0);

  // Turntable 3x3 Projective Homography + Exact 3D Platter Orthonormal Basis (for Stationary Anisotropic Specular!)
  const Hinv = sceneCfg.turntable.Hinv;
  const uHinvRow0 = uniform(new THREE.Vector3(Hinv[0][0], Hinv[0][1], Hinv[0][2]));
  const uHinvRow1 = uniform(new THREE.Vector3(Hinv[1][0], Hinv[1][1], Hinv[1][2]));
  const uHinvRow2 = uniform(new THREE.Vector3(Hinv[2][0], Hinv[2][1], Hinv[2][2]));
  const pEx = sceneCfg.turntable.platter_ex || [0.999, 0.048, 0.006];
  const pEy = sceneCfg.turntable.platter_ey || [0.0, -0.119, 0.993];
  const pN = sceneCfg.turntable.platter_n || [-0.048, 0.992, 0.118];
  const uPlatterEx = uniform(new THREE.Vector3(pEx[0], pEx[1], pEx[2]));
  const uPlatterEy = uniform(new THREE.Vector3(pEy[0], pEy[1], pEy[2]));
  const uPlatterN = uniform(new THREE.Vector3(pN[0], pN[1], pN[2]));
  const uRecAngle = uniform(0.0);
  const uRecSpeed = uniform(0.0);

  // Shared TSL Helpers
  const hash21 = Fn(([p]) => {
    const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031));
    const d = dot(p3, vec3(p3.y, p3.z, p3.x).add(33.33));
    return fract(p3.x.add(p3.y).mul(p3.z.add(d)));
  });

  const valueNoise = Fn(([p]) => {
    const i = floor(p);
    const f = fract(p);
    const u = f.mul(f).mul(float(3.0).sub(f.mul(2.0)));
    const a = hash21(i);
    const b = hash21(i.add(vec2(1.0, 0.0)));
    const c = hash21(i.add(vec2(0.0, 1.0)));
    const d = hash21(i.add(vec2(1.0, 1.0)));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  });

  const fbm3 = Fn(([pIn]) => {
    const p = pIn.toVar();
    const v = float(0.0).toVar();
    const amp = float(0.5).toVar();
    Loop(3, () => {
      v.addAssign(valueNoise(p).mul(amp));
      p.mulAssign(2.05);
      amp.mulAssign(0.5);
    });
    return v;
  });

  // Cook-Torrance GGX Specular lobe (KANA-style physically based specular for wet road, counter, bottles, metal, vinyl)
  const ggxSpec = Fn(([N, V, L, roughIn, f0In]) => {
    const NdotL = max(dot(N, L), 0.0);
    const NdotV = max(dot(N, V), 0.04);
    const H = normalize(L.add(V));
    const NdotH = max(dot(N, H), 0.0);
    const VdotH = max(dot(V, H), 0.0);
    const r = tslClamp(roughIn, 0.07, 0.95);
    const a = r.mul(r);
    const a2 = a.mul(a);
    const denom = NdotH.mul(NdotH).mul(a2.sub(1.0)).add(1.0);
    const D = a2.div(max(denom.mul(denom).mul(3.1415926), float(0.0002)));
    const oneMinusVdotH = max(float(1.0).sub(VdotH), float(0.0));
    const fres = f0In.add(float(1.0).sub(f0In).mul(pow(oneMinusVdotH, float(5.0))));
    const k = r.add(1.0).mul(r.add(1.0)).mul(0.125);
    const gV = NdotV.div(NdotV.mul(float(1.0).sub(k)).add(k));
    const gL = NdotL.div(NdotL.mul(float(1.0).sub(k)).add(k));
    return min(D.mul(fres).mul(gV).mul(gL).div(max(NdotV.mul(NdotL).mul(4.0), float(0.02))), float(18.0)).mul(NdotL);
  });

  const reinhardInv = Fn(([c]) => {
    const k = float(0.97);
    const l = max(max(c.r, c.g), c.b);
    const scale = float(1.0).div(max(float(1.0).sub(l.mul(k)), float(0.03)));
    return c.mul(scale);
  });
  const reinhardFwd = Fn(([c]) => {
    const k = float(0.97);
    const l = max(max(c.r, c.g), c.b);
    return c.div(float(1.0).add(l.mul(k)));
  });

  const filamentColor = Fn(([k]) => {
    const t = tslClamp(k, 0.0, 1.0);
    return vec3(pow(t, float(0.84)), pow(t, float(1.12)), pow(t, float(1.52)));
  });

  // ==========================================================================
  // LAYER 0 (Z = -10.0, renderOrder = 0): Dynamic Exterior Sky & Moving Sun Dome
  // Strictly behind the exterior buildings AND behind the interior wooden window frame!
  // ==========================================================================
  const [w0, h0] = planeSizeAtZ(-10.0);
  const matSky = new THREE.MeshBasicNodeMaterial({ depthWrite: false, depthTest: true });
  matSky.colorNode = Fn(() => {
    const p = uv();
    const skyY = tslClamp(p.y.sub(0.76).div(0.24), 0.0, 1.0);
    const skyCol = mix(uSkyHorizon, uSkyZenith, pow(skyY, float(0.62))).toVar();

    const aspectVec = vec2(p.x.sub(uSunUv.x).mul(ASPECT), p.y.sub(uSunUv.y));
    const sunDist = length(aspectVec);
    const mieGlow = exp(sunDist.mul(-7.5)).mul(0.85).add(exp(sunDist.mul(-28.0)).mul(1.8));
    const sunDisc = smoothstep(0.032, 0.008, sunDist).mul(2.4);
    const sunVisible = float(1.0).sub(uOvercast.mul(0.85)).mul(float(1.0).sub(uNightness));
    skyCol.addAssign(uSunCol.mul(mieGlow.add(sunDisc)).mul(sunVisible));

    const cloudUv = vec2(p.x.mul(16.0).add(uTime.mul(0.035)), p.y.mul(12.0));
    const nCloud = fbm3(cloudUv);
    const cloudMask = smoothstep(
      mix(float(0.50), float(0.20), uOvercast),
      mix(float(0.82), float(0.68), uOvercast),
      nCloud
    );
    const cloudBright = mix(
      uSkyHorizon.mul(1.12).add(uSunCol.mul(0.25)),
      uSkyZenith.mul(0.72),
      uOvercast.mul(0.7)
    );
    skyCol.assign(mix(skyCol, cloudBright, cloudMask.mul(mix(float(0.32), float(0.78), uOvercast))));

    // Soft pinpoint circular stars (never blocky squares!)
    const starUv = p.mul(vec2(380.0, 215.0));
    const starGrid = floor(starUv);
    const starCell = fract(starUv).sub(0.5);
    const starRnd = hash21(starGrid);
    const starPin = smoothstep(0.32, 0.04, length(starCell));
    const twinkle = float(0.55).add(float(0.45).mul(sin(uTime.mul(2.5).add(starRnd.mul(90.0)))));
    const isStar = smoothstep(0.986, 0.998, starRnd).mul(starPin).mul(twinkle).mul(skyY);
    skyCol.addAssign(vec3(0.82, 0.88, 1.0).mul(isStar).mul(uNightness).mul(float(1.0).sub(uOvercast)).mul(0.75));

    const origSky = texture(texExtClean, p).rgb;
    return mix(origSky, skyCol, uRelightBlend);
  })();
  const meshSky = new THREE.Mesh(new THREE.PlaneGeometry(w0, h0), matSky);
  meshSky.position.z = -10.0;
  meshSky.renderOrder = 0;
  scene.add(meshSky);

  // ==========================================================================
  // LAYER 1 (Z = -8.0, renderOrder = 1): Pure Exterior Buildings & Street
  //   - Contains ZERO window frame or glass pixels!
  //   - Real 3D Depth+Normal Sun Relighting (12-step depth contact shadows)
  //   - Real 3D Exterior Light Sources (SL_MAIN, SL_TRAF, and 29 lit building windows)
  //     with normal-mapped wall/street illumination, contact shadows, GGX wet/dry street specular, and bloom!
  // ==========================================================================
  const [w1, h1] = planeSizeAtZ(-8.0);
  const matBuildings = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
  });
  matBuildings.colorNode = Fn(() => {
    const p = uv();
    const baseRgb = texture(texExtClean, p).rgb;
    const dm = texture(texDepthMasks, p);
    const rawDepth = dm.r;
    const extDepth = dm.g;
    const skyAlpha = dm.b;

    const N = normalize(texture(texNormal, p).rgb.mul(2.0).sub(1.0));
    const mat = texture(texMaterial, p);

    // 1) 12-step depth-map sun contact shadows
    const shadowVis = float(1.0).toVar();
    const stepDir = vec2(uSunDir.x.div(ASPECT), uSunDir.y).mul(0.0042);
    Loop(12, ({ i }) => {
      const fi = float(i).add(1.0);
      const sp = tslClamp(p.add(stepDir.mul(fi)), vec2(0.001), vec2(0.28, 0.999));
      const sDepth = texture(texDepthMasks, sp).g;
      const occ = smoothstep(0.032, 0.135, sDepth.sub(extDepth).sub(fi.mul(0.0038)));
      shadowVis.mulAssign(float(1.0).sub(occ.mul(0.17)));
    });

    const ndlOrig = max(dot(N, uOrigSunDir), 0.0);
    const irrOrig = vec3(0.45, 0.48, 0.53).add(vec3(0.95, 0.92, 0.88).mul(ndlOrig));

    const hemi = float(0.65).add(float(0.35).mul(N.y));
    const ndlNew = max(dot(N, uSunDir), 0.0);
    const irrNew = uExtAmb.mul(hemi).add(uSunCol.mul(ndlNew).mul(shadowVis));

    const ratio = tslClamp(irrNew.div(max(irrOrig, vec3(0.22))), vec3(0.012), vec3(2.4));
    const relit = baseRgb.mul(mix(vec3(1.0), ratio, uRelightBlend)).toVar();

    // Wet street darkening & snow accumulation on horizontal ledges
    const isStreet = smoothstep(0.60, 0.82, N.y).mul(smoothstep(0.66, 0.56, p.y));
    relit.mulAssign(float(1.0).sub(uRainAmount.mul(0.28).mul(float(0.35).add(isStreet.mul(0.65)))));

    const snowLedge = smoothstep(0.55, 0.88, N.y).mul(uSnowAmount).mul(0.14);
    relit.addAssign(
      mix(uSkyHorizon, vec3(0.75, 0.82, 0.92), 0.5)
        .mul(snowLedge)
        .mul(float(0.22).add(float(0.78).mul(float(1.0).sub(uNightness))))
    );

    // 2) Exterior 3D Position Reconstruction from PURE Dilated DoF-Smooth Exterior Depth (never leaks interior leaf/frame depth!)
    const rawExtD = max(extDepth.mul(0.145), float(0.032));
    const zExt = float(1.85).div(rawExtD);
    const Pext = vec3(
      p.x.sub(0.5).mul(FULL_W_UNIT).mul(zExt),
      p.y.sub(0.5).mul(FULL_H_UNIT).mul(zExt),
      zExt.negate()
    );
    const Vext = normalize(Pext.negate());
    // Wet street drops roughness down to 0.09 (KANA spec!) for crisp vertical road specular reflections
    const extRough = mix(mat.r, float(0.09), isStreet.mul(tslClamp(uRainAmount, 0.0, 1.0)));
    const extF0 = mix(mat.g, float(0.62), isStreet.mul(tslClamp(uRainAmount, 0.0, 1.0)));

    // Authentic exterior brick/street albedo (preserves deep mortar & shadow contrast, never lifts darks to flat gray!)
    const extAlbedo = max(baseRgb, vec3(0.012));

    const uPx = p.x.mul(2720.0);
    const vPx = float(1.0).sub(p.y).mul(1530.0);
    const inExtCanvas = smoothstep(768.0, 758.0, uPx).mul(smoothstep(768.0, 758.0, vPx));
    const eUv = vec2(tslClamp(uPx.div(768.0), 0.0, 1.0), tslClamp(float(1.0).sub(vPx.div(768.0)), 0.0, 1.0));

    // 3) REAL 3D LIGHT SOURCES ON EXTERIOR SCENE (Moody nocturnal exposure — detailed, smooth, NEVER blown out!)
    If(uExtEmitBoost.greaterThan(0.005).and(inExtCanvas.greaterThan(0.01)), () => {
      const spillAcc = vec3(0.0).toVar();

      // (a) Street Lamp SL_MAIN as a TRUE 3D sodium-amber light source with focused pool & smooth soft shadows
      If(uSlMainPower.greaterThan(0.01), () => {
        const slUv = vec2(132.0 / 2720.0, 1.0 - 297.0 / 1530.0);
        const zSL = float(21.5);
        const Psl = vec3(
          slUv.x.sub(0.5).mul(FULL_W_UNIT).mul(zSL),
          slUv.y.sub(0.5).mul(FULL_H_UNIT).mul(zSL),
          zSL.negate()
        );
        const toSL = Psl.sub(Pext);
        const distSL = length(toSL);
        const Lsl = toSL.div(max(distSL, float(0.5)));

        // Smooth 10-step depth contact shadow toward SL_MAIN (soft DoF depth -> zero hard silhouette around pole!)
        const slShad = float(1.0).toVar();
        const uvToSL = slUv.sub(p).mul(0.085);
        Loop(10, ({ i }) => {
          const fi = float(i).add(1.0);
          const sp = tslClamp(p.add(uvToSL.mul(fi)), vec2(0.001), vec2(0.28, 0.999));
          const sd = texture(texDepthMasks, sp).g;
          const rayD = mix(extDepth, float(0.58), fi.mul(0.09));
          const hit = smoothstep(0.095, 0.26, sd.sub(rayD));
          slShad.mulAssign(float(1.0).sub(hit.mul(0.065)));
        });

        // Focused luminaire downward pool (keeps surrounding night city moody & detailed!)
        const downBias = smoothstep(-0.28, 0.48, Lsl.y.negate().add(0.28));
        const attSL = float(1.0).div(distSL.mul(distSL).mul(0.052).add(1.0));
        const ndlSL = max(dot(N, Lsl), 0.0).add(0.04);
        const slCol = vec3(1.0, 0.66, 0.28);

        const slDiff = extAlbedo.mul(slCol).mul(ndlSL).mul(attSL).mul(downBias).mul(slShad).mul(0.46);
        const slSpec = slCol.mul(ggxSpec(N, Vext, Lsl, extRough, extF0)).mul(attSL).mul(slShad).mul(0.48);
        const dxRoad = abs(p.x.sub(slUv.x)).mul(ASPECT);
        const belowSL = smoothstep(slUv.y.add(0.02), slUv.y.sub(0.10), p.y);
        const roadStreak = exp(dxRoad.mul(-52.0)).mul(isStreet).mul(belowSL).mul(float(0.08).add(uRainAmount.mul(0.58)));
        const slRoadRefl = slCol.mul(roadStreak).mul(0.42);

        spillAcc.addAssign(slDiff.add(slSpec).add(slRoadRefl).mul(uSlMainPower));
      });

      // (b) Traffic Signal SL_TRAF as a subtle 3D amber point light
      If(uSlTrafPower.greaterThan(0.01), () => {
        const tfUv = vec2(48.0 / 2720.0, 1.0 - 388.0 / 1530.0);
        const zTF = float(24.0);
        const Ptf = vec3(
          tfUv.x.sub(0.5).mul(FULL_W_UNIT).mul(zTF),
          tfUv.y.sub(0.5).mul(FULL_H_UNIT).mul(zTF),
          zTF.negate()
        );
        const toTF = Ptf.sub(Pext);
        const distTF = length(toTF);
        const Ltf = toTF.div(max(distTF, float(0.5)));
        const attTF = float(1.0).div(distTF.mul(distTF).mul(0.092).add(1.0));
        const ndlTF = max(dot(N, Ltf), 0.0).add(0.08);
        const tfCol = vec3(1.0, 0.44, 0.08);
        spillAcc.addAssign(extAlbedo.mul(tfCol).mul(ndlTF).mul(attTF).mul(0.36).mul(uSlTrafPower));
      });

      // (c) Restrained Albedo+Normal-Modulated Light Spill from ALL 29 Individual Lit Building Windows!
      const rawSpill = texture(extSpillTex, eUv).rgb.mul(inExtCanvas);
      const reliefGain = float(0.68).add(max(N.y, 0.0).mul(0.34));
      spillAcc.addAssign(extAlbedo.mul(rawSpill).mul(reliefGain).mul(0.36));

      // (d) Delicate cross-street 3D bounce (preserves rich dark brick contrast!)
      If(uBldgBPower.greaterThan(0.01), () => {
        const zB = float(28.0);
        const Pb = vec3(
          uBldgBPos.x.sub(0.5).mul(FULL_W_UNIT).mul(zB),
          uBldgBPos.y.sub(0.5).mul(FULL_H_UNIT).mul(zB),
          zB.negate()
        );
        const toB = Pb.sub(Pext);
        const dB = length(toB);
        const Lb = toB.div(max(dB, float(0.5)));
        const attB = float(1.0).div(dB.mul(dB).mul(0.042).add(1.0));
        const ndlB = max(dot(N, Lb), 0.0);
        spillAcc.addAssign(extAlbedo.mul(vec3(1.0, 0.65, 0.28)).mul(ndlB).mul(attB).mul(uBldgBPower).mul(0.13));
      });
      If(uBldgCPower.greaterThan(0.01), () => {
        const zC = float(15.5);
        const Pc = vec3(
          uBldgCPos.x.sub(0.5).mul(FULL_W_UNIT).mul(zC),
          uBldgCPos.y.sub(0.5).mul(FULL_H_UNIT).mul(zC),
          zC.negate()
        );
        const toC = Pc.sub(Pext);
        const dC = length(toC);
        const Lc = toC.div(max(dC, float(0.5)));
        const attC = float(1.0).div(dC.mul(dC).mul(0.045).add(1.0));
        const ndlC = max(dot(N, Lc), 0.0);
        const cCol = vec3(1.0, 0.66, 0.30);
        spillAcc.addAssign(extAlbedo.mul(cCol).mul(ndlC).mul(attC).mul(uBldgCPower).mul(0.15));
        spillAcc.addAssign(cCol.mul(ggxSpec(N, Vext, Lc, extRough, extF0)).mul(isStreet).mul(attC).mul(uBldgCPower).mul(0.28));
      });

      // Soft HDR addition so bright brick/street spill never clips flat
      const hdrSpill = reinhardInv(relit).add(spillAcc.mul(uExtEmitBoost));
      relit.assign(reinhardFwd(hdrSpill));

      // (e) Crisp Glowing Windows + Streetlight Cores (occluded cleanly behind foreground streetlamp pole!)
      const extEmit = texture(extWinTex, eUv).rgb.mul(inExtCanvas);
      const inPoleBand = smoothstep(182.0, 190.0, uPx)
        .mul(smoothstep(206.0, 198.0, uPx))
        .mul(smoothstep(300.0, 315.0, vPx));
      const isPole = inPoleBand.mul(smoothstep(0.55, 0.72, extDepth));
      const emitOccluded = extEmit.mul(float(1.0).sub(isPole.mul(0.75)));
      relit.assign(reinhardFwd(reinhardInv(relit).add(emitOccluded.mul(uExtEmitBoost).mul(0.88))));

      // (f) Vertical Street Reflections directly beneath lit storefronts & streetlamp (ultra-subtle dry, vivid in rain!)
      const reflUv = vec2(eUv.x, tslClamp(eUv.y.add(0.14), 0.0, 1.0));
      const reflBase = texture(extSpillTex, reflUv).rgb.add(texture(extWinTex, reflUv).rgb.mul(0.42));
      const streetReflGain = float(0.05).add(uRainAmount.mul(0.48));
      relit.addAssign(reflBase.mul(isStreet).mul(inExtCanvas).mul(uExtEmitBoost).mul(streetReflGain));
    });

    // 4) Interactive 3D Light Orb if moved onto exterior scene!
    If(uOrbEnabled.greaterThan(0.5).and(uOrbIsExt.greaterThan(0.5)), () => {
      const toOrb = uOrbPos.sub(Pext);
      const dOrb = length(toOrb);
      const Lorb = toOrb.div(max(dOrb, float(0.4)));
      const attOrb = float(1.0).div(dOrb.mul(dOrb).mul(0.012).add(1.0));
      const ndlOrb = max(dot(N, Lorb), 0.0).add(0.08);
      const orbDiff = extAlbedo.mul(uOrbColor).mul(ndlOrb).mul(attOrb).mul(uOrbIntensity).mul(2.2);
      const orbSp = uOrbColor.mul(ggxSpec(N, Vext, Lorb, extRough, extF0)).mul(attOrb).mul(uOrbIntensity).mul(1.8);
      relit.assign(reinhardFwd(reinhardInv(relit).add(orbDiff).add(orbSp)));

      // Visible luminous orb in exterior space (occluded by sky/buildings depth!)
      const dScreen = length(vec2(p.x.sub(uOrbUv.x).mul(ASPECT), p.y.sub(uOrbUv.y)));
      const orbCore = exp(dScreen.mul(-68.0)).mul(2.5).add(exp(dScreen.mul(-16.0)).mul(0.55));
      relit.addAssign(uOrbColor.add(vec3(0.35)).mul(orbCore).mul(uOrbIntensity));
    });

    return relit.mul(float(1.0).sub(skyAlpha));
  })();
  matBuildings.opacityNode = Fn(() => {
    const dm = texture(texDepthMasks, uv());
    return tslClamp(float(1.0).sub(dm.b), 0.0, 1.0);
  })();
  const meshBuildings = new THREE.Mesh(new THREE.PlaneGeometry(w1, h1), matBuildings);
  meshBuildings.position.z = -8.0;
  meshBuildings.renderOrder = 1;
  scene.add(meshBuildings);

  // ==========================================================================
  // LAYER 2a (Z = -6.0, renderOrder = 2): 3D Exterior Atmospheric Depth Fog
  // ==========================================================================
  const [w2a, h2a] = planeSizeAtZ(-6.0);
  const matFog = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
  });
  matFog.colorNode = Fn(() => {
    const p = uv();
    const uPx = p.x.mul(2720.0);
    const vPx = float(1.0).sub(p.y).mul(1530.0);
    const eUv = vec2(tslClamp(uPx.div(768.0), 0.0, 1.0), tslClamp(float(1.0).sub(vPx.div(768.0)), 0.0, 1.0));
    // Volumetric fog scatters restrained exterior light spill halo (moody mist without blowout!)
    const emitScatter = texture(extSpillTex, eUv).rgb.mul(uExtEmitBoost).mul(0.22);
    const baseFog = mix(uSkyHorizon, uExtAmb.mul(1.4), 0.52);
    return baseFog.add(emitScatter);
  })();
  matFog.opacityNode = Fn(() => {
    const p = uv();
    const dm = texture(texDepthMasks, p);
    const distFactor = float(1.0).sub(dm.g);
    const weatherFog = max(uRainAmount.mul(0.22), uSnowAmount.mul(0.26));
    const duskMist = uGolden.mul(0.045).add(uNightness.mul(0.042));
    const inWin = smoothstep(0.32, 0.27, p.x).mul(smoothstep(0.50, 0.56, p.y));
    return tslClamp(distFactor.mul(weatherFog.add(duskMist)).mul(inWin), 0.0, 0.52);
  })();
  const meshFog = new THREE.Mesh(new THREE.PlaneGeometry(w2a, h2a), matFog);
  meshFog.position.z = -6.0;
  meshFog.renderOrder = 2;
  scene.add(meshFog);

  // ==========================================================================
  // LAYER 2b (Z = -4.5, renderOrder = 2): KANA-GRADE THIN, FAST, BACKLIT 10-LAYER 3D RAIN
  // Razor-thin (~0.8-1.4px) fast translucent threads, depth-layered & occluded by buildings,
  // nearly invisible in dark shadow and delicately illuminated by streetlamp & window backlight!
  // ==========================================================================
  const [w2b, h2b] = planeSizeAtZ(-4.5);
  const matRain = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
  });
  matRain.colorNode = Fn(() => {
    const p = uv();
    const rainOn = uRainAmount;
    const dm = texture(texDepthMasks, p);
    const extDepth = dm.g;
    const inWin = smoothstep(0.30, 0.26, p.x).mul(smoothstep(0.52, 0.56, p.y));

    // Henyey-Greenstein-inspired directional backlight cones from Streetlamp SL_MAIN, Traffic Signal & Lit Windows
    const slUv = vec2(132.0 / 2720.0, 1.0 - 297.0 / 1530.0);
    const slDist = length(vec2(p.x.sub(slUv.x).mul(ASPECT), p.y.sub(slUv.y)));
    const slScatter = exp(slDist.mul(-13.0)).mul(0.72).add(exp(slDist.mul(-4.4)).mul(0.18))
      .mul(uStreetLampOn).mul(uExtEmitBoost);

    const tfUv = vec2(48.0 / 2720.0, 1.0 - 388.0 / 1530.0);
    const tfDist = length(vec2(p.x.sub(tfUv.x).mul(ASPECT), p.y.sub(tfUv.y)));
    const tfScatter = exp(tfDist.mul(-14.5)).mul(0.32).mul(uSlTrafPower).mul(uExtEmitBoost);

    const uPx = p.x.mul(2720.0);
    const vPx = float(1.0).sub(p.y).mul(1530.0);
    const eUv = vec2(tslClamp(uPx.div(768.0), 0.0, 1.0), tslClamp(float(1.0).sub(vPx.div(768.0)), 0.0, 1.0));
    const winScatter = texture(extSpillTex, eUv).rgb.mul(0.46)
      .add(texture(extWinTex, eUv).rgb.mul(0.40))
      .mul(uExtEmitBoost);

    const acc = vec3(0.0).toVar();
    Loop(10, ({ i }) => {
      const fi = float(i);
      const depthFrac = fi.div(9.0);
      const planeClose = float(1.0).sub(depthFrac.mul(0.90));
      const notBehindBldg = smoothstep(extDepth.sub(0.10), extDepth.add(0.08), planeClose);

      // Subtle wind slant & fast falling rain velocity
      const slant = float(0.072).add(depthFrac.mul(0.020));
      const fallSpeed = float(8.8).div(float(0.68).add(depthFrac.mul(1.72)));
      // Nyquist-safe column density: yields continuous anti-aliased ~1.1-1.6px hair-thin liquid rain threads
      // (ZERO broken dotted aliasing AND ZERO thick meteor-shower beams!)
      const cellCols = float(88.0).add(depthFrac.mul(162.0));
      const cellRows = float(4.2).add(depthFrac.mul(8.6));

      const sp = vec2(
        p.x.add(p.y.mul(slant)).mul(cellCols).add(fi.mul(41.17)),
        p.y.mul(cellRows).add(uTime.mul(fallSpeed)).add(fi.mul(23.31))
      );
      const cellId = floor(sp);
      const f = fract(sp);
      const rnd = hash21(cellId.add(vec2(fi.mul(17.3), fi.mul(31.7))));
      const rnd2 = hash21(cellId.add(vec2(73.1, fi.mul(13.9))));

      const xPos = float(0.20).add(rnd.mul(0.60));
      // Enforce minimum >= 1.25px screen-space AA half-width so every slanted streak is silky continuous (never dotted!)
      const minAaW = cellCols.mul(0.00084);
      const baseW = mix(float(0.068), float(0.056), smoothstep(0.0, 0.35, depthFrac));
      const halfW = max(baseW, minAaW);
      const dx = abs(f.x.sub(xPos));
      const streakX = pow(smoothstep(halfW, float(0.0), dx), float(1.45));

      // Long continuous tapered motion-blur streak (smooth both ends -> zero bright comet/meteor head!)
      const streakLen = float(0.48).add(rnd2.mul(0.42));
      const yHead = float(0.04).add(rnd2.mul(0.12));
      const yLocal = f.y.sub(yHead).div(streakLen);
      const streakY = smoothstep(0.0, 0.24, yLocal).mul(smoothstep(1.0, 0.20, yLocal));

      const activeDrop = smoothstep(
        float(0.84).sub(rainOn.mul(0.56)),
        float(0.95).sub(rainOn.mul(0.46)),
        rnd
      );

      // Subtle depth opacity: gossamer near-camera DoF threads, crisp mid-street threads, delicate misty far rain
      const layerVis = mix(float(0.18), float(0.32), smoothstep(0.0, 0.28, depthFrac)).mul(
        mix(float(1.0), float(0.38), smoothstep(0.48, 1.0, depthFrac))
      );
      const layerAlpha = streakX.mul(streakY).mul(activeDrop).mul(notBehindBldg).mul(layerVis);

      // Mostly dark/subtle in shadow, catching delicate silky warm glints where backlit by streetlamp & glowing windows!
      const darkSkyRain = mix(uSkyHorizon.mul(0.65), vec3(0.40, 0.50, 0.68), 0.45)
        .mul(float(0.020).add(float(0.40).mul(float(1.0).sub(uNightness))));
      const litBackscatter = uSunCol.mul(0.16)
        .add(vec3(1.0, 0.78, 0.46).mul(slScatter).mul(float(0.68).add(depthFrac.mul(0.75))))
        .add(vec3(1.0, 0.56, 0.16).mul(tfScatter))
        .add(winScatter.mul(0.92));

      acc.addAssign(darkSkyRain.add(litBackscatter).mul(layerAlpha));
    });

    // Soft highlight shoulder prevents stacked backlit streaks from ever blowing out to pure white laser beams
    const softRain = acc.div(acc.mul(1.30).add(1.0));
    return softRain.mul(rainOn).mul(inWin).mul(1.05);
  })();
  const meshRain = new THREE.Mesh(new THREE.PlaneGeometry(w2b, h2b), matRain);
  meshRain.position.z = -4.5;
  meshRain.renderOrder = 2;
  scene.add(meshRain);

  // ==========================================================================
  // LAYER 2c (Z = -7.6 .. -1.8, renderOrder = 2): FINE, SLOW, SOFT 3D BOKEH SNOW
  // Small delicate powdery particles (2.5-6px mid/far, subtle translucent 7-10px near DoF),
  // slow hypnotic drift, pure Gaussian soft edges, subtle night backlight illumination!
  // ==========================================================================
  const SNOW_COUNT = 1350;
  const snowGeo = new THREE.PlaneGeometry(1, 1);
  const aPos0 = new Float32Array(SNOW_COUNT * 4);
  const aMotion = new Float32Array(SNOW_COUNT * 4);
  let seedVal = 20261211;
  const nextRand = () => {
    seedVal = (seedVal * 1664525 + 1013904223) >>> 0;
    return seedVal / 4294967296;
  };
  const dummy = new THREE.Object3D();
  for (let i = 0; i < SNOW_COUNT; i++) {
    const uZ = Math.pow(nextRand(), 0.78);
    const zWorld = lerp(-1.85, -7.6, uZ);
    const [zw, zh] = planeSizeAtZ(zWorld);
    const sx = lerp(-0.52 * zw, -0.18 * zw, nextRand());
    const sy0 = lerp(0.02 * zh, 0.54 * zh, nextRand());
    // Fine natural snowflakes (~45% smaller than v5's huge polka-dots; clearly readable yet delicate!)
    const size3d = lerp(0.0074, 0.0188, Math.pow(nextRand(), 1.45)) * lerp(1.18, 0.74, uZ);

    aPos0[i * 4 + 0] = sx;
    aPos0[i * 4 + 1] = sy0;
    aPos0[i * 4 + 2] = zWorld;
    aPos0[i * 4 + 3] = size3d;

    // Slower, gentler lazy snowfall drift (~45% slower than v5!)
    aMotion[i * 4 + 0] = lerp(0.095, 0.22, nextRand()) * (1.0 + uZ * 0.30);
    aMotion[i * 4 + 1] = lerp(0.024, 0.085, nextRand()) * (1.0 + uZ * 0.45);
    aMotion[i * 4 + 2] = lerp(0.42, 1.25, nextRand());
    aMotion[i * 4 + 3] = nextRand() * Math.PI * 2.0;
  }
  snowGeo.setAttribute("aSnowPos0", new THREE.InstancedBufferAttribute(aPos0, 4));
  snowGeo.setAttribute("aSnowMotion", new THREE.InstancedBufferAttribute(aMotion, 4));

  const matSnow = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending,
  });
  matSnow.positionNode = Fn(() => {
    const p0 = attribute("aSnowPos0", "vec4");
    const mot = attribute("aSnowMotion", "vec4");
    const zW = p0.z;
    const dist = float(CAM_Z).sub(zW);
    const zh = dist.mul(2.0 * CAM_TAN);
    const zw = zh.mul(ASPECT);

    const ySpan = zh.mul(0.56);
    const yNorm = fract(p0.y.sub(uTime.mul(mot.x)).div(ySpan));
    const yCur = yNorm.mul(ySpan);

    const breeze = uTime.mul(0.036).mul(float(0.6).add(dist.mul(0.06)));
    const swayX = sin(uTime.mul(mot.z).add(mot.w))
      .mul(mot.y)
      .add(cos(uTime.mul(mot.z.mul(0.53)).add(mot.w.mul(1.7))).mul(mot.y.mul(0.42)));
    const xSpan = zw.mul(0.36);
    const xOffset = fract(p0.x.add(breeze).add(zw.mul(0.53)).div(xSpan))
      .mul(xSpan)
      .sub(zw.mul(0.53))
      .add(swayX);

    const depthFrac = tslClamp(zW.negate().sub(1.85).div(5.75), 0.0, 1.0);
    const dofScale = mix(float(1.42), float(0.80), smoothstep(0.0, 0.45, depthFrac));
    const finalSize = p0.w.mul(dofScale).mul(smoothstep(0.0, 0.08, uSnowAmount));

    return vec3(xOffset.add(positionLocal.x.mul(finalSize)), yCur.add(positionLocal.y.mul(finalSize)), zW);
  })();

  matSnow.colorNode = Fn(() => {
    const p0 = attribute("aSnowPos0", "vec4");
    const depthFrac = tslClamp(p0.z.negate().sub(1.85).div(5.75), 0.0, 1.0);
    const sUv = screenUV;
    const texUv = vec2(sUv.x, float(1.0).sub(sUv.y));
    const uPx = texUv.x.mul(2720.0);
    const vPx = float(1.0).sub(texUv.y).mul(1530.0);
    const eUv = vec2(tslClamp(uPx.div(768.0), 0.0, 1.0), tslClamp(float(1.0).sub(vPx.div(768.0)), 0.0, 1.0));
    const winGlow = texture(extSpillTex, eUv).rgb.mul(uExtEmitBoost);

    const slUv = vec2(132.0 / 2720.0, 1.0 - 297.0 / 1530.0);
    const slDist = length(vec2(texUv.x.sub(slUv.x).mul(ASPECT), texUv.y.sub(slUv.y)));
    const slLight = exp(slDist.mul(-9.5)).mul(uStreetLampOn).mul(uExtEmitBoost).mul(1.05);

    // Delicate cool silver-white snow in night sky, gently warming near streetlamp & lit windows!
    const baseSnow = mix(vec3(0.90, 0.94, 1.0), uSkyHorizon.mul(1.15), 0.30)
      .mul(float(0.28).add(float(0.72).mul(float(1.0).sub(uNightness))))
      .add(uSunCol.mul(0.22))
      .add(vec3(1.0, 0.80, 0.50).mul(slLight))
      .add(winGlow.mul(0.58));

    return mix(baseSnow, uSkyHorizon.mul(0.80).add(baseSnow.mul(0.38)), depthFrac.mul(0.32));
  })();

  matSnow.opacityNode = Fn(() => {
    const p0 = attribute("aSnowPos0", "vec4");
    const mot = attribute("aSnowMotion", "vec4");
    const depthFrac = tslClamp(p0.z.negate().sub(1.85).div(5.75), 0.0, 1.0);

    // Soft Gaussian optical bokeh (feathered edges, zero hard polka-dot rims!)
    const q = uv().sub(0.5).mul(2.0);
    const r = length(q);
    const gaussFalloff = exp(r.mul(r).mul(mix(float(-2.35), float(-3.15), depthFrac)));
    const softCircle = gaussFalloff.mul(smoothstep(1.0, 0.04, r));

    const sUv = screenUV;
    const texUv = vec2(sUv.x, float(1.0).sub(sUv.y));
    const extDepth = texture(texDepthMasks, texUv).g;
    const flakeClose = float(1.0).sub(depthFrac.mul(0.86));
    const notBehindBldg = smoothstep(extDepth.sub(0.14), extDepth.add(0.08), flakeClose);

    const flakeRank = fract(mot.w.mul(0.15915));
    const densityGate = smoothstep(
      flakeRank.sub(0.08),
      flakeRank.add(0.05),
      tslClamp(uSnowAmount.mul(0.94), 0.0, 1.05)
    );

    // Soft translucent balance: near DoF flakes ~0.38, mid flakes ~0.72, far flakes ~0.30
    const alphaDepth = mix(float(0.38), float(0.72), smoothstep(0.0, 0.34, depthFrac)).mul(
      mix(float(1.0), float(0.42), smoothstep(0.54, 1.0, depthFrac))
    );

    return softCircle.mul(notBehindBldg).mul(densityGate).mul(alphaDepth).mul(tslClamp(uSnowAmount, 0.0, 1.0));
  })();

  const meshSnow = new THREE.InstancedMesh(snowGeo, matSnow, SNOW_COUNT);
  for (let i = 0; i < SNOW_COUNT; i++) {
    dummy.position.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    meshSnow.setMatrixAt(i, dummy.matrix);
  }
  meshSnow.instanceMatrix.needsUpdate = true;
  meshSnow.frustumCulled = false;
  meshSnow.renderOrder = 2;
  scene.add(meshSnow);

  // ==========================================================================
  // LAYER 3 (Z = -0.35, renderOrder = 3): INTERIOR WINDOW GLASS ASSEMBLY
  // Belongs to the interior foreground window (strictly in front of ALL exterior sky/buildings/lights/rain/snow,
  // strictly masked to the glass panes (1 - interior_alpha) so it NEVER touches the solid wooden window frame!).
  // ==========================================================================
  const [w3, h3] = planeSizeAtZ(-0.35);
  const matGlass = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
  });
  matGlass.colorNode = Fn(() => {
    const p = uv();
    const out = vec3(0.0).toVar();
    const glassOpen = float(1.0).sub(texture(texIntAlpha, p).r);

    // 1) Left Pendant warm reflection on the interior surface of the right window glass pane
    const lamp1Warmth = mix(vec3(1.15, 0.52, 0.18), vec3(1.0, 1.0, 1.0), tslClamp(uKL, 0.0, 1.0));
    const refl = texture(texGlassRefl, p).rgb.mul(uKL).mul(lamp1Warmth);
    out.addAssign(refl.mul(float(1.0).add(uNightness.mul(0.28))));

    // 2) Subtle interior glass specular reflection when the Mouse-Movable Light Orb passes near the glass
    If(uOrbEnabled.greaterThan(0.5).and(uOrbIsExt.lessThan(0.5)), () => {
      const dGlass = length(vec2(p.x.sub(uOrbUv.x).mul(ASPECT), p.y.sub(uOrbUv.y)));
      const orbGlassGlint = exp(dGlass.mul(-10.0)).mul(0.18).mul(uOrbIntensity);
      out.addAssign(uOrbColor.mul(orbGlassGlint));
    });

    // 3) Subtle delicate raindrops & fine refracted trails on window glass
    const inWin = smoothstep(0.28, 0.25, p.x).mul(smoothstep(0.54, 0.57, p.y));
    const gUv = vec2(p.x.mul(78.0), p.y.mul(24.0));
    const gId = floor(gUv);
    const gF = fract(gUv);
    const r1 = hash21(gId);
    const r2 = hash21(gId.add(vec2(17.3, 41.9)));
    const dropY = fract(r2.sub(uTime.mul(float(0.055).add(r1.mul(0.075)))));
    const wiggle = sin(gF.y.mul(12.0).add(r1.mul(30.0))).mul(0.035);
    const dropX = float(0.20).add(r1.mul(0.60)).add(wiggle);
    const dVec = vec2(gF.x.sub(dropX), gF.y.sub(dropY).mul(1.8));
    const headDrop = smoothstep(0.085, 0.018, length(dVec)).mul(smoothstep(0.76, 0.94, r1));
    const trailMask = smoothstep(0.032, 0.0, abs(gF.x.sub(dropX)))
      .mul(smoothstep(dropY, dropY.add(0.035), gF.y))
      .mul(smoothstep(dropY.add(0.42), dropY.add(0.05), gF.y))
      .mul(smoothstep(0.78, 0.95, r1));
    const dropCol = mix(
      uSkyHorizon.mul(0.40),
      vec3(0.95, 0.78, 0.50),
      uNightness.mul(0.65).mul(uKL.mul(0.55).add(uSlMainPower.mul(0.45)))
    );
    out.addAssign(dropCol.mul(headDrop.mul(0.11).add(trailMask.mul(0.038))).mul(uRainAmount).mul(inWin));

    // 4) Cold frosty edge glow during snow
    const frostEdge = smoothstep(0.18, 0.0, min(p.x, float(0.26).sub(p.x))).add(
      smoothstep(0.12, 0.0, min(float(1.0).sub(p.y), p.y.sub(0.55)))
    );
    const frostN = fbm3(p.mul(28.0));
    const frostCol = mix(vec3(0.62, 0.76, 0.94), uSkyHorizon, 0.4).mul(
      float(0.14).add(float(0.35).mul(float(1.0).sub(uNightness)))
    );
    out.addAssign(frostCol.mul(tslClamp(frostEdge, 0.0, 1.0)).mul(frostN).mul(uSnowAmount).mul(0.12).mul(inWin));

    return out.mul(glassOpen);
  })();
  const meshGlass = new THREE.Mesh(new THREE.PlaneGeometry(w3, h3), matGlass);
  meshGlass.position.z = -0.35;
  meshGlass.renderOrder = 3;
  scene.add(meshGlass);

  // ==========================================================================
  // LAYER 4 (Z = 0.0, renderOrder = 4): FOREGROUND INTERIOR JAZZ BAR
  //   - Exact 14 sampled textures (strictly <= 16 WebGPU/WebGL2 stage limit!)
  //   - 100% opaque wooden window frame + exact mathematical leaf-edge color decontamination
  //   - Real Off-Screen 3D Ceiling Room Light (14-Step Depth Contact Shadows + PBR Diffuse + GGX)
  //     and True Near-Pitch-Black when ALL lights are OFF!
  //   - Live 3D Exterior Light Spill entering through window (Depth + Normal + GGX + Contact Shadows)
  //   - Pure Unlit/Albedo Rotating Record Disc + Stationary 3D Anisotropic Room/Exterior/Orb Specular!
  //   - KANA-Style Mouse-Movable 3D Light Orb (18-Step Depth Contact Shadows + PBR Diffuse + GGX + Depth Occlusion)
  // ==========================================================================
  const [w4, h4] = planeSizeAtZ(0.0);
  const matInterior = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
  });

  matInterior.colorNode = Fn(() => {
    const p = uv();
    const P = texture(texOrig, p).rgb;
    const alphaInt = texture(texIntAlpha, p).r;
    const B_orig = texture(texExtClean, p).rgb;

    const L_left = texture(texLightL, p).rgb;
    const L_center = texture(texLightC, p).rgb;
    const L_right = texture(texLightR, p).rgb;
    const L_globe = texture(texLightG, p).rgb;
    const L_bounce = texture(texLightBounce, p).rgb;
    const L_day = texture(texLightDay, p).rgb;

    const N = normalize(texture(texNormal, p).rgb.mul(2.0).sub(1.0));
    const dm = texture(texDepthMasks, p);
    const depthRaw = dm.r;
    const mat = texture(texMaterial, p);
    const rough = mat.r;
    const specF0 = mat.g;
    const frameMask = mat.b; // 1.0 on wooden window frame/mullion/jamb/sill

    // 1) Exact NB3 Additive-Safe Decomposition: P === RoomFill + L_day_eff + C_lamps_full (0/255 error at midday 100%!)
    const dimL = min(filamentColor(uKL).sub(1.0), vec3(0.0));
    const dimC = min(filamentColor(uKC).sub(1.0), vec3(0.0));
    const dimR = min(filamentColor(uKR).sub(1.0), vec3(0.0));
    const dimG = min(filamentColor(uKG).sub(1.0), vec3(0.0));
    const dimB = min(vec3(uKBounce).sub(1.0), vec3(0.0));

    const P_no_lamps = max(
      P.sub(L_left).sub(L_center).sub(L_right).sub(L_globe).sub(L_bounce),
      vec3(0.0)
    );
    const D_lamps_base = max(
      P.add(L_left.mul(dimL))
        .add(L_center.mul(dimC))
        .add(L_right.mul(dimR))
        .add(L_globe.mul(dimG))
        .add(L_bounce.mul(dimB)),
      vec3(0.0)
    );
    const C_lamps = max(D_lamps_base.sub(P_no_lamps), vec3(0.0));

    const L_day_eff = min(L_day, P_no_lamps);
    const RoomFill = max(P_no_lamps.sub(L_day_eff), vec3(0.0));

    // 2) True Near-Pitch-Black Floor + Separable Off-Screen Ceiling Room Light Indirect Fill
    const nearWinX = smoothstep(0.60, 0.12, p.x);
    const faceWindow = tslClamp(dot(N, normalize(vec3(-0.75, 0.55, 0.35))), 0.0, 1.0);
    // Ultra-deep near-pitch-black floor when ALL lights (pendants + off-screen ceiling light + exterior) are OFF:
    // Deep shelves -> ~0.00022 linear (0-1/255 sRGB); window-facing foreground edges -> ~0.0017 linear (4-5/255 sRGB)!
    const skyLeakFloor = float(0.00022).add(nearWinX.mul(float(0.00045).add(faceWindow.mul(0.0011))));
    const ceilLevel = tslClamp(uRoomAmbient, 0.0, 1.25);
    const ceilPow = pow(ceilLevel, float(1.45));
    // At Night, RoomFill contributes ONLY subtle indirect bounce (~14%) when Ceiling Light is ON,
    // while the REAL 3D Off-Screen Ceiling Light (section 4b below) provides primary directional relighting + shadows + GGX!
    const nightRoomScale = mix(skyLeakFloor, float(0.14), ceilPow);
    // At Midday (uNightness = 0) and Ceiling Light = 1.0, dayRoomScale === 1.000 EXACTLY (0/255 error vs sunny_original!)
    const dayRoomScale = mix(float(0.06), float(1.0), pow(ceilLevel, float(0.92)));
    const roomMul = mix(dayRoomScale, nightRoomScale, uNightness);
    const roomTint = mix(
      vec3(1.0),
      mix(vec3(0.58, 0.72, 1.02), vec3(1.04, 0.84, 0.62), smoothstep(0.0, 0.35, ceilLevel)),
      uNightness
    );

    const dayScale = uDayTint.mul(uDayLevel);
    const dayFloorScale = min(dayScale, vec3(1.0));
    const boostDay = max(dayScale.sub(1.0), vec3(0.0));

    // Combine indirect RoomFill + Window Daylight + Individual Pendants/Globe
    const D = RoomFill.mul(roomMul).mul(roomTint)
      .add(L_day_eff.mul(dayFloorScale))
      .add(C_lamps)
      .toVar();

    // Reversible Reinhard HDR boost for k > 1 or boosted golden daylight
    const boostL = max(uKL.sub(1.0), 0.0);
    const boostC = max(uKC.sub(1.0), 0.0);
    const boostR = max(uKR.sub(1.0), 0.0);
    const boostG = max(uKG.sub(1.0), 0.0);
    const totalBoost = L_left.mul(boostL)
      .add(L_center.mul(boostC))
      .add(L_right.mul(boostR))
      .add(L_globe.mul(boostG))
      .add(L_day_eff.mul(boostDay));

    const hasBoost = max(max(totalBoost.r, totalBoost.g), totalBoost.b);
    If(hasBoost.greaterThan(0.0005), () => {
      const hdr = reinhardInv(D).add(totalBoost);
      D.assign(reinhardFwd(hdr));
    });

    // 3) Golden Sunset Directional Sunbeam entering interior (STRICTLY protects backlit wooden window frame via frameMask!)
    const nonFrame = float(1.0).sub(frameMask.mul(0.97));
    const goldenBeam = uGolden.mul(float(1.0).sub(uOvercast.mul(0.75))).mul(nearWinX).mul(faceWindow).mul(nonFrame);
    D.addAssign(D.mul(vec3(0.92, 0.36, 0.06)).mul(goldenBeam).mul(0.52));

    // Ultra-subtle cool night-sky rim near window (30x dimmer than v5 -> near pitch-black when all lights OFF!)
    const moonRim = uNightness.mul(nearWinX).mul(faceWindow).mul(nonFrame).mul(0.0009);
    D.addAssign(vec3(0.28, 0.44, 0.82).mul(moonRim));

    // 4) Calibrated 3D Position Reconstruction for Interior Pixel (Depth + Pinhole Camera)
    const zInt = float(1.35).div(float(0.12).add(max(depthRaw, float(0.18)).mul(0.88)));
    const Pint = vec3(
      p.x.sub(0.5).mul(FULL_W_UNIT).mul(zInt),
      p.y.sub(0.5).mul(FULL_H_UNIT).mul(zInt),
      zInt.negate()
    );
    const Vint = normalize(Pint.negate());
    // Physically grounded unlit surface albedo (so dark rooms come alive with authentic color & texture under real 3D lights!)
    const albedoEst = pow(max(mix(P_no_lamps, P, float(0.26)), vec3(0.018)), vec3(0.88));

    // 4b) REAL 3D OFF-SCREEN CEILING ROOM LIGHT (Depth + Normal + 14-Step Contact Shadows + GGX Specular!)
    //     Active whenever off-screen Ceiling Room Light is ON during dusk/night/evening (0 at midday 12:30 -> exact photo fidelity!).
    //     When Ceiling Room Light = 0%, this contribution is identically 0.0 -> pitch-black room!
    const ceilRealMix = tslClamp(smoothstep(0.0, 0.72, uNightness).add(uGolden.mul(0.18)), 0.0, 1.0);
    const ceilPower = ceilLevel.mul(ceilRealMix);
    If(ceilPower.greaterThan(0.005), () => {
      // Off-screen recessed ceiling downlight fixture above & slightly center-left of the bar counter
      const Pceil = vec3(-0.24, 1.85, -2.10);
      const toCeil = Pceil.sub(Pint);
      const distCeil = length(toCeil);
      const Lceil = toCeil.div(max(distCeil, float(0.15)));

      // 14-step 3D depth-map contact shadow raymarch upward toward the off-screen ceiling fixture!
      // Pendant domes, upper bottle shelves, liquor bottles & shakers cast real downward contact shadows!
      const ceilShad = float(1.0).toVar();
      const cMarch = toCeil.mul(min(float(1.0), float(1.85).div(max(distCeil, float(0.2)))));
      Loop(14, ({ i }) => {
        const t = float(i).add(1.0).div(14.0);
        const S3d = Pint.add(cMarch.mul(t));
        const sRayZ = max(S3d.z.negate(), float(0.25));
        const sUv = vec2(
          float(0.5).add(S3d.x.div(sRayZ.mul(FULL_W_UNIT))),
          float(0.5).add(S3d.y.div(sRayZ.mul(FULL_H_UNIT)))
        );
        const inB = sUv.x.greaterThan(0.002)
          .and(sUv.x.lessThan(0.998))
          .and(sUv.y.greaterThan(0.002))
          .and(sUv.y.lessThan(0.998));
        If(inB, () => {
          const sampleDRaw = texture(texDepthMasks, sUv).r;
          const sceneZ = float(1.35).div(float(0.12).add(max(sampleDRaw, float(0.18)).mul(0.88)));
          const dz = sRayZ.sub(sceneZ);
          const hit = smoothstep(0.042, 0.15, dz).mul(smoothstep(0.92, 0.30, dz));
          const endFade = smoothstep(1.0, 0.80, t);
          ceilShad.mulAssign(float(1.0).sub(hit.mul(0.32).mul(endFade)));
        });
      });

      // Warm bar-ceiling tungsten dimming curve + recessed ceiling downlight cone
      const ceilWarm = filamentColor(tslClamp(ceilLevel, 0.0, 1.0));
      const ceilCol = vec3(1.0, 0.80, 0.56).mul(ceilWarm).mul(ceilPower);
      const ceilSpot = smoothstep(0.05, 0.68, Lceil.y);
      const attCeil = float(1.0).div(distCeil.mul(distCeil).mul(0.22).add(0.52));
      const ndlCeil = max(dot(N, Lceil), 0.0);
      const wrapCeil = max(dot(N, Lceil).add(0.14).div(1.14), 0.0).mul(0.14);
      const ceilMask = float(1.0).sub(frameMask.mul(0.55));

      const ceilDiff = albedoEst.mul(ceilCol).mul(ndlCeil.add(wrapCeil)).mul(attCeil).mul(ceilSpot).mul(ceilShad).mul(ceilMask).mul(1.12);
      const ceilSpec = ceilCol.mul(ggxSpec(N, Vint, Lceil, rough, specF0)).mul(attCeil).mul(ceilSpot).mul(ceilShad).mul(ceilMask).mul(0.85);
      const ceilHdr = reinhardInv(D).add(ceilDiff).add(ceilSpec);
      D.assign(reinhardFwd(ceilHdr));
    });

    // 5) LIVE 3D EXTERIOR LIGHT SPILL ENTERING THE INTERIOR (from SL_MAIN, SL_TRAF & Lit Building Windows!)
    //    Uses 3D distance, surface normal N, GGX counter specular, and 8-step depth shadow march toward window!
    const spillStrength = max(max(uExtIntSpill.r, uExtIntSpill.g), uExtIntSpill.b);
    If(spillStrength.greaterThan(0.005), () => {
      // 3D Window Portal Emitter centered in the window opening
      const Pwin = vec3(-1.32, 0.58, -3.15);
      const toWin = Pwin.sub(Pint);
      const distWin = length(toWin);
      const Lwin = toWin.div(max(distWin, float(0.20)));

      // 8-step depth contact shadow march from interior surface toward window opening
      const winShad = float(1.0).toVar();
      const winUv = vec2(0.13, 0.74);
      const uvStep = winUv.sub(p).mul(0.075);
      Loop(8, ({ i }) => {
        const fi = float(i).add(1.0);
        const sp = tslClamp(p.add(uvStep.mul(fi)), vec2(0.002), vec2(0.998));
        const sdRaw = texture(texDepthMasks, sp).r;
        const sZ = float(1.35).div(float(0.12).add(max(sdRaw, float(0.18)).mul(0.88)));
        const rayZ = mix(zInt, float(3.15), fi.mul(0.075));
        const dz = rayZ.sub(sZ);
        const occ = smoothstep(0.08, 0.24, dz).mul(smoothstep(0.95, 0.35, dz));
        winShad.mulAssign(float(1.0).sub(occ.mul(0.14)));
      });

      // Physically localized window spill: deep shelves stay pitch-black, while plant, sill, left counter & nearest stool catch warm glow!
      const winReach = smoothstep(0.62, 0.10, p.x);
      const attWin = float(1.0).div(distWin.mul(distWin).mul(2.05).add(0.58)).mul(winReach);
      const ndlWin = max(dot(N, Lwin), 0.0).add(0.025);
      const spillMask = float(1.0).sub(frameMask.mul(0.86));
      const extDiff = albedoEst.mul(uExtIntSpill).mul(ndlWin).mul(attWin).mul(winShad).mul(spillMask).mul(0.26);
      const extSpec = uExtIntSpill.mul(ggxSpec(N, Vint, Lwin, rough, specF0)).mul(attWin).mul(winShad).mul(spillMask).mul(0.32);
      const extHdr = reinhardInv(D).add(extDiff).add(extSpec);
      D.assign(reinhardFwd(extHdr));
    });

    // 6) Exact Mathematical Background Color Decontamination along soft-bokeh plant leaves & frame AA boundary
    //    Active all the way down to alpha=0 (outermost bokeh fringe!) so ZERO bright daytime outline ever remains!
    const inSemiEdge = smoothstep(0.99, 0.72, alphaInt).mul(uRelightBlend);
    If(inSemiEdge.greaterThan(0.005).and(alphaInt.greaterThan(0.002)), () => {
      const P_unpre = P.sub(B_orig.mul(float(1.0).sub(alphaInt))).div(max(alphaInt, float(0.28)));
      const leafSafeFloor = min(P.mul(0.32), vec3(0.032, 0.028, 0.014));
      const F_est = tslClamp(max(P_unpre, leafSafeFloor), vec3(0.0), vec3(1.0));
      // On outermost very low-alpha bokeh fringes (alpha < 0.28), blend smoothly toward dark foliage core to kill any residual white wall bleed!
      const F_clean = mix(leafSafeFloor, F_est, smoothstep(0.04, 0.30, alphaInt));
      const decontamRatio = tslClamp(F_clean.div(max(P, vec3(0.006))), vec3(0.10), vec3(1.05));
      D.assign(mix(D, D.mul(decontamRatio), inSemiEdge));
    });

    // 7) PURE UNLIT/ALBEDO ROTATING RECORD DISC + STATIONARY 3D ANISOTROPIC LIGHT REFLECTIONS
    //    Center label & micro-grooves/track-gaps rotate cleanly via 3x3 projective homography,
    //    while ALL specular highlights (Right/Center/Left/Globe pendants, Ceiling Light, Window/Exterior, & 3D Light Orb)
    //    are computed live in 3D space so highlights STAY FIXED IN PLACE tied to room/exterior lights!
    const uPx = p.x.mul(2720.0);
    const vPx = float(1.0).sub(p.y).mul(1530.0);
    const cropU = uPx.sub(1560.0).div(1024.0);
    const cropVTop = vPx.sub(890.0).div(384.0);
    const inTurntable = cropU
      .greaterThan(0.002)
      .and(cropU.lessThan(0.998))
      .and(cropVTop.greaterThan(0.002))
      .and(cropVTop.lessThan(0.998));

    const recVinylSuppressOrb = float(0.0).toVar();

    If(inTurntable, () => {
      const cUv = vec2(cropU, float(1.0).sub(cropVTop));
      const rMasks = texture(texRecMasks, cUv);
      const discMask = rMasks.r;
      const occMask = rMasks.g;
      const lblMask = rMasks.b;
      const blendW = discMask.mul(float(1.0).sub(occMask));

      // Use physical unlit-disc + stationary anisotropic light specular whenever record is spinning/rotated
      // OR whenever lighting departs from static midday 12:30 original photo!
      const isMoved = tslClamp(abs(uRecAngle).mul(100.0).add(uRecSpeed.mul(10.0)), 0.0, 1.0);
      const recActive = max(isMoved, uRelightBlend.mul(0.0).add(isMoved));

      If(blendW.greaterThan(0.002).and(recActive.greaterThan(0.002)), () => {
        const pH = vec3(uPx, vPx, 1.0);
        const wDen = dot(uHinvRow2, pH);
        const xd = dot(uHinvRow0, pH).div(wDen);
        const yd = dot(uHinvRow1, pH).div(wDen);

        // Sample ROTATING pure unlit albedo disc (center label + unlit charcoal micro-grooves & deadwax track gaps)
        const blurArc = tslClamp(uRecSpeed.mul(0.008), 0.0, 0.028);
        const rotAlbedo = vec3(0.0).toVar();
        Loop(3, ({ i }) => {
          const offset = float(i).sub(1.0).mul(blurArc);
          const ang = uRecAngle.add(offset);
          const ca = cos(ang);
          const sa = sin(ang);
          const xr = xd.mul(ca).add(yd.mul(sa));
          const yr = xd.negate().mul(sa).add(yd.mul(ca));
          const dUv = vec2(xr.div(2.06).add(0.5), float(0.5).sub(yr.div(2.06)));
          rotAlbedo.addAssign(texture(texRecDisc, dUv).rgb);
        });
        rotAlbedo.mulAssign(1.0 / 3.0);

        // Rotating micro-groove sheen modulation (glides naturally underneath the STATIONARY bowtie specular!)
        const discLuma = dot(rotAlbedo, vec3(0.30, 0.59, 0.11));
        const grooveShimmer = tslClamp(discLuma.div(0.0052), 0.38, 2.15);

        // STATIONARY 2D radial groove unit vector on the platter plane (strictly independent of uRecAngle!)
        const rLen = max(length(vec2(xd, yd)), float(0.001));
        const rx = xd.div(rLen);
        const ry = yd.div(rLen);
        const N_p = normalize(uPlatterN);

        // Helper: Exact Platter-Plane Angular Bowtie Vinyl BRDF!
        // Projects H = normalize(L + V) onto the platter plane (ex, ey) and computes sin(angle) vs radial groove line:
        //   - sinAng == 0 right along BOTH opposite bowtie rays pointing toward & away from each light source!
        //   - Drops strictly to 0.0 in perpendicular dark quadrants -> deep glossy JET-BLACK PVC vinyl (ZERO gray wash)!
        const vinylBowtie = (Ldir, wCore, wSoft) => {
          const ndl = max(dot(N_p, Ldir), float(0.0));
          const H = normalize(Ldir.add(Vint));
          const hx = dot(H, uPlatterEx);
          const hy = dot(H, uPlatterEy);
          const hLen = max(length(vec2(hx, hy)), float(0.001));
          const hPx = hx.div(hLen);
          const hPy = hy.div(hLen);
          const sinAng = abs(ry.negate().mul(hPx).add(rx.mul(hPy)));
          const aC = sinAng.div(wCore);
          const aS = sinAng.div(wSoft);
          const bCore = exp(aC.mul(aC).negate());
          const bSoft = exp(aS.mul(aS).negate()).mul(0.20);
          // Subtle radial falloff near very outer edge & label rim for physical vinyl curvature realism
          const radEnv = smoothstep(0.30, 0.44, rLen).mul(smoothstep(1.02, 0.92, rLen));
          return bCore.add(bSoft).mul(ndl).mul(float(0.32).add(radEnv.mul(0.68)));
        };

        // --- Accumulate STATIONARY Diffuse (for center label & deep jet-black vinyl) + STATIONARY Anisotropic Bowtie Specular ---
        const diffLight = vec3(0.0).toVar();
        const specLight = vec3(0.0).toVar();

        // (a) Right Pendant Lamp (iconic primary warm golden-amber 11:30-5:30 bowtie directly above turntable!)
        const pRight = vec3(0.47, 0.42, -1.48);
        const L_R = normalize(pRight.sub(Pint));
        const colR = vec3(1.0, 0.70, 0.30).mul(filamentColor(tslClamp(uKR, 0.0, 1.0))).mul(max(uKR, float(0.0)));
        diffLight.addAssign(colR.mul(0.62));
        specLight.addAssign(colR.mul(vinylBowtie(L_R, float(0.135), float(0.28))).mul(1.65));

        // (b) Center Pendant Lamp (secondary warm angled bowtie toward 10:00-4:00)
        const pCenter = vec3(-0.18, 0.56, -2.20);
        const L_C = normalize(pCenter.sub(Pint));
        const colC = vec3(1.0, 0.68, 0.32).mul(filamentColor(tslClamp(uKC, 0.0, 1.0))).mul(max(uKC, float(0.0)));
        diffLight.addAssign(colC.mul(0.14));
        specLight.addAssign(colC.mul(vinylBowtie(L_C, float(0.15), float(0.30))).mul(0.32));

        // (c) Left Pendant & Back-Shelf Globe (subtle warm rear-left rim glint)
        const pGlobe = vec3(0.10, 0.44, -3.10);
        const L_G = normalize(pGlobe.sub(Pint));
        const colG = vec3(1.0, 0.62, 0.24).mul(filamentColor(tslClamp(uKG, 0.0, 1.0))).mul(max(uKG, float(0.0)));
        const colL = vec3(1.0, 0.64, 0.28).mul(filamentColor(tslClamp(uKL, 0.0, 1.0))).mul(max(uKL, float(0.0)));
        diffLight.addAssign(colG.mul(0.08).add(colL.mul(0.04)));
        specLight.addAssign(colG.mul(vinylBowtie(L_G, float(0.16), float(0.32))).mul(0.16));

        // (d) Off-Screen Ceiling Room Light (soft overhead stationary bowtie + label diffuse; 0 when OFF!)
        const pCeilRec = vec3(-0.24, 1.85, -2.10);
        const L_Ceil = normalize(pCeilRec.sub(Pint));
        const ceilRecAmt = ceilLevel.mul(mix(float(0.38), float(0.68), uNightness));
        const colCeil = mix(vec3(0.95, 0.86, 0.74), vec3(1.0, 0.78, 0.52).mul(filamentColor(tslClamp(ceilLevel, 0.0, 1.0))), uNightness)
          .mul(ceilRecAmt);
        diffLight.addAssign(colCeil.mul(0.24).add(vec3(0.015).mul(roomMul).mul(roomTint)));
        specLight.addAssign(colCeil.mul(vinylBowtie(L_Ceil, float(0.19), float(0.36))).mul(0.26));

        // (e) Window Daylight / Sunset / Night Exterior Spill (crisp cool blue-white or golden reflection strictly on LEFT window-facing rim!)
        const L_Win = normalize(vec3(-0.84, 0.32, -0.44));
        const colWinDay = uDayTint.mul(uDayLevel).mul(vec3(0.84, 0.92, 1.08));
        const colWinExt = uExtIntSpill.mul(0.45);
        const colWinTotal = colWinDay.mul(0.55).add(colWinExt);
        // Strictly localized to the left window-facing side (xd < 0) so dark right/front/back quadrants stay jet-black!
        const leftRimBias = smoothstep(0.18, -0.78, xd);
        diffLight.addAssign(colWinTotal.mul(0.20));
        specLight.addAssign(
          colWinTotal
            .mul(vinylBowtie(L_Win, float(0.22), float(0.40)))
            .mul(leftRimBias)
            .mul(0.95)
        );

        // (f) Interactive 3D Mouse Light Orb -> LIVE MOVING Razor-Sharp Anisotropic Vinyl Bowtie!
        If(uOrbEnabled.greaterThan(0.5).and(uOrbIsExt.lessThan(0.5)), () => {
          const toOrbR = uOrbPos.sub(Pint);
          const dOrbR = length(toOrbR);
          const L_Orb = toOrbR.div(max(dOrbR, float(0.06)));
          const attOrbR = float(1.0).div(dOrbR.mul(dOrbR).mul(1.35).add(0.18));
          const colOrbR = uOrbColor.mul(attOrbR).mul(uOrbIntensity);
          diffLight.addAssign(colOrbR.mul(max(dot(N_p, L_Orb), float(0.0))).mul(1.15));
          specLight.addAssign(colOrbR.mul(vinylBowtie(L_Orb, float(0.11), float(0.24))).mul(2.15));
        });

        // Combine rotating unlit albedo * stationary diffuse + stationary anisotropic vinyl bowtie modulated by crisp rotating grooves!
        const vinylMask = float(1.0).sub(lblMask);
        const grooveSpecMod = mix(float(0.58), float(1.48), tslClamp(grooveShimmer.sub(0.55).div(1.25), 0.0, 1.0));
        // Subtle fine outer platter bevel rim catchlight (matches glossy curved edge of LP)
        const vinylAlbedoDark = rotAlbedo.mul(mix(float(0.82), float(0.55), vinylMask));
        const recLinear = vinylAlbedoDark.mul(diffLight)
          .add(specLight.mul(vinylMask).mul(grooveSpecMod));
        const recTone = reinhardFwd(recLinear);

        const finalRec = mix(D, recTone, recActive);
        D.assign(mix(D, finalRec, blendW));
        recVinylSuppressOrb.assign(blendW.mul(vinylMask).mul(recActive));
      });
    });

    // 8) KANA-STYLE MOUSE-MOVABLE 3D LIGHT ORB ("光の玉")
    //    Full 3D PBR Diffuse + Cook-Torrance GGX Specular + 18-Step Depth-Map Contact Shadows
    //    + Glossy Counter Vertical Reflection + Depth-Occluded Luminous Orb!
    If(uOrbEnabled.greaterThan(0.5).and(uOrbIsExt.lessThan(0.5)), () => {
      const toOrb = uOrbPos.sub(Pint);
      const distOrb = length(toOrb);
      const Lorb = toOrb.div(max(distOrb, float(0.04)));

      // 18-step 3D depth-map contact shadow raymarch (exact KANA spec!)
      const orbShad = float(1.0).toVar();
      const marchVec = toOrb.mul(min(float(1.0), float(2.2).div(max(distOrb, float(0.1)))));
      Loop(18, ({ i }) => {
        const t = float(i).add(1.0).div(18.0);
        const S3d = Pint.add(marchVec.mul(t));
        const sRayZ = max(S3d.z.negate(), float(0.25));
        const sUv = vec2(
          float(0.5).add(S3d.x.div(sRayZ.mul(FULL_W_UNIT))),
          float(0.5).add(S3d.y.div(sRayZ.mul(FULL_H_UNIT)))
        );
        const inBounds = sUv.x.greaterThan(0.002)
          .and(sUv.x.lessThan(0.998))
          .and(sUv.y.greaterThan(0.002))
          .and(sUv.y.lessThan(0.998));
        If(inBounds, () => {
          const sampleDRaw = texture(texDepthMasks, sUv).r;
          const sceneZ = float(1.35).div(float(0.12).add(max(sampleDRaw, float(0.18)).mul(0.88)));
          const dz = sRayZ.sub(sceneZ);
          // Positive dz means a foreground object (bottle, stool, shaker, pendant) sits between pixel & orb!
          const hit = smoothstep(0.038, 0.135, dz).mul(smoothstep(0.88, 0.28, dz));
          const endFade = smoothstep(1.0, 0.85, t);
          orbShad.mulAssign(float(1.0).sub(hit.mul(0.38).mul(endFade)));
        });
      });

      const attOrb = float(1.0).div(distOrb.mul(distOrb).mul(1.45).add(0.16));
      const ndlOrb = max(dot(N, Lorb), 0.0);
      const wrapDiff = max(dot(N, Lorb).add(0.10).div(1.10), 0.0).mul(0.12);
      const orbKeep = float(1.0).sub(recVinylSuppressOrb);
      const orbDiff = albedoEst.mul(uOrbColor).mul(ndlOrb.add(wrapDiff)).mul(attOrb).mul(orbShad).mul(uOrbIntensity).mul(1.65).mul(orbKeep);

      // Cook-Torrance GGX Specular on glossy bar counter, bottles, shakers, leather stools & copper pendants (vinyl uses anisotropic above!)
      const orbSpec = uOrbColor
        .mul(ggxSpec(N, Vint, Lorb, rough, specF0))
        .mul(attOrb)
        .mul(orbShad)
        .mul(uOrbIntensity)
        .mul(1.38)
        .mul(orbKeep);

      // KANA-style vertical reflection streak on the polished mahogany bar counter directly below the floating orb!
      const isCounter = smoothstep(0.72, 0.90, N.y).mul(smoothstep(0.54, 0.44, p.y));
      const dxOrb = abs(p.x.sub(uOrbUv.x)).mul(ASPECT);
      const belowOrb = smoothstep(uOrbUv.y.add(0.02), uOrbUv.y.sub(0.06), p.y);
      const vDist = abs(p.y.sub(uOrbUv.y));
      const counterStreak = exp(dxOrb.mul(-28.0)).mul(exp(vDist.mul(-3.2))).mul(isCounter).mul(belowOrb).mul(orbShad);
      const orbRefl = uOrbColor.mul(counterStreak).mul(uOrbIntensity).mul(0.55).mul(orbKeep);

      const orbHdr = reinhardInv(D).add(orbDiff).add(orbSpec).add(orbRefl);
      D.assign(reinhardFwd(orbHdr));

      // Visible Luminous 3D Light Orb + Soft Bloom Halo (genuinely occluded behind closer foreground objects!)
      const orbZ = uOrbPos.z.negate();
      const orbInFront = smoothstep(-0.08, 0.10, zInt.sub(orbZ));
      const dScreen = length(vec2(p.x.sub(uOrbUv.x).mul(ASPECT), p.y.sub(uOrbUv.y)));
      const perspR = float(2.0).div(max(orbZ, float(0.6)));
      const coreGlow = exp(dScreen.div(perspR).mul(-92.0)).mul(3.2).mul(orbInFront);
      const haloGlow = exp(dScreen.div(perspR).mul(-18.0)).mul(0.52).mul(float(0.25).add(orbInFront.mul(0.75)));
      const orbVis = uOrbColor.mul(haloGlow).add(mix(uOrbColor, vec3(1.0, 0.98, 0.94), float(0.72)).mul(coreGlow));
      D.assign(reinhardFwd(reinhardInv(D).add(orbVis.mul(uOrbIntensity))));
    });

    // 9) Subtle cinematic night vignette (strictly 0 at midday 12:30 -> preserves 0/255 midday fidelity!)
    const vVec = p.sub(0.5).mul(vec2(1.15, 1.0));
    const vig = float(1.0).sub(dot(vVec, vVec).mul(0.28).mul(uNightness));
    D.mulAssign(tslClamp(vig, 0.65, 1.0));

    return D;
  })();

  matInterior.opacityNode = Fn(() => texture(texIntAlpha, uv()).r)();
  const meshInterior = new THREE.Mesh(new THREE.PlaneGeometry(w4, h4), matInterior);
  meshInterior.position.z = 0.0;
  meshInterior.renderOrder = 4;
  scene.add(meshInterior);

  // Hook WebGL2 shader compile/link errors & device loss for zero silent black screens
  if (renderer.debug) {
    renderer.debug.checkShaderErrors = true;
    renderer.debug.onShaderError = (gl, program, vs, fs) => {
      const pLog = (gl && program && gl.getProgramInfoLog(program)) || "";
      const fsLog = (gl && fs && gl.getShaderInfoLog(fs)) || "";
      const vsLog = (gl && vs && gl.getShaderInfoLog(vs)) || "";
      const msg = (pLog || fsLog || vsLog || "Shader compilation/link error").trim().slice(0, 260);
      onShaderOrRuntimeError(new Error(`WebGL2 shader compile/link failed: ${msg}`));
    };
  }
  renderer.onDeviceLost = (info) => {
    const f = formatError(info, "at renderer.onDeviceLost");
    onShaderOrRuntimeError(new Error(`${isWebGPU ? "WebGPU" : "WebGL2"} device lost: ${f.summary}`));
  };
  renderer.onError = (info) => {
    const f = formatError(info, "at renderer.onError");
    onShaderOrRuntimeError(new Error(`${isWebGPU ? "WebGPU" : "WebGL2"} renderer error: ${f.summary}`));
  };

  function resize() {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let w = vw;
    let h = vw / ASPECT;
    if (h > vh) {
      h = vh;
      w = vh * ASPECT;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.setSize(Math.round(w), Math.round(h), true);
  }
  resize();

  function renderFrame({
    L, simTime, rainAmt, snowAmt, roomAmbient, kL, kC, kR, kG, kBounce,
    extEmitBoost, streetLampOn, extClusters, orbFrame, recAngle, recSpeed,
  }) {
    uTime.value = simTime;
    uSunDir.value.set(L.sunDir.x, L.sunDir.y, L.sunDir.z);
    uOrigSunDir.value.set(L.origSunDir.x, L.origSunDir.y, L.origSunDir.z);
    uSunUv.value.set(L.sunUv.x, L.sunUv.y);
    uSkyZenith.value.setRGB(L.skyZenith.r, L.skyZenith.g, L.skyZenith.b);
    uSkyHorizon.value.setRGB(L.skyHorizon.r, L.skyHorizon.g, L.skyHorizon.b);
    uSunCol.value.setRGB(L.sunCol.r, L.sunCol.g, L.sunCol.b);
    uExtAmb.value.setRGB(L.extAmb.r, L.extAmb.g, L.extAmb.b);
    uRelightBlend.value = L.relightBlend;
    uNightness.value = L.nightness;
    uGolden.value = L.golden;
    uOvercast.value = L.overcast;
    uRainAmount.value = rainAmt;
    uSnowAmount.value = snowAmt;

    uRoomAmbient.value = roomAmbient;
    uKL.value = kL;
    uKC.value = kC;
    uKR.value = kR;
    uKG.value = kG;
    uKBounce.value = kBounce;
    uDayLevel.value = L.interiorDayLevel;
    uDayTint.value.setRGB(L.interiorDayTint.r, L.interiorDayTint.g, L.interiorDayTint.b);

    uExtEmitBoost.value = extEmitBoost;
    uStreetLampOn.value = streetLampOn;
    uSlMainPower.value = extClusters.slMainPower;
    uSlTrafPower.value = extClusters.slTrafPower;
    uBldgBPos.value.set(extClusters.bldgBPosUv.x, extClusters.bldgBPosUv.y);
    uBldgBPower.value = extClusters.bldgBPower;
    uBldgCPos.value.set(extClusters.bldgCPosUv.x, extClusters.bldgCPosUv.y);
    uBldgCPower.value = extClusters.bldgCPower;
    uExtIntSpill.value.setRGB(
      extClusters.interiorSpill.r * extEmitBoost,
      extClusters.interiorSpill.g * extEmitBoost,
      extClusters.interiorSpill.b * extEmitBoost
    );

    uOrbEnabled.value = orbFrame.enabled ? 1.0 : 0.0;
    uOrbPos.value.set(orbFrame.pos3d.x, orbFrame.pos3d.y, orbFrame.pos3d.z);
    uOrbUv.value.set(orbFrame.uv.x, orbFrame.uv.y);
    uOrbColor.value.setRGB(orbFrame.color.r, orbFrame.color.g, orbFrame.color.b);
    uOrbIntensity.value = orbFrame.intensity;
    uOrbIsExt.value = orbFrame.isExterior ? 1.0 : 0.0;

    uRecAngle.value = recAngle;
    uRecSpeed.value = recSpeed;

    renderer.render(scene, camera);
  }

  function startLoop(cb) {
    renderer.setAnimationLoop(cb);
  }

  function stopLoop() {
    try {
      renderer.setAnimationLoop(null);
    } catch {}
  }

  function dispose() {
    stopLoop();
    extWinRenderer.onRedraw = null;
    for (const t of allTextures) {
      try {
        t.dispose();
      } catch {}
    }
    try {
      renderer.dispose();
    } catch {}
  }

  return {
    backend: isWebGPU ? "webgpu" : "webgl2",
    resize,
    renderFrame,
    startLoop,
    stopLoop,
    dispose,
  };
}

// ============================================================================
// Main Application Bootstrap
// ============================================================================
async function main() {
  let canvas = document.getElementById("gl-canvas");
  const { backend: requestedBackend, strict: strictBackend } = getBackendRequest();
  diagnostics.requestedBackend = requestedBackend;
  diagnostics.strictBackend = strictBackend;

  const canvasListeners = [];
  function bindCanvasListener(type, fn, opts) {
    canvasListeners.push([type, fn, opts]);
    canvas.addEventListener(type, fn, opts);
  }
  function replaceCanvas() {
    const fresh = document.createElement("canvas");
    fresh.id = "gl-canvas";
    if (state.orb.enabled) fresh.classList.add("orb-mode");
    canvas.replaceWith(fresh);
    canvas = fresh;
    for (const [type, fn, opts] of canvasListeners) {
      canvas.addEventListener(type, fn, opts);
    }
    return canvas;
  }

  setLoadingStatus("Loading scene config…");

  const [sceneCfg, extData] = await Promise.all([
    fetchJson(`./assets/scene_config.json?v=${APP_VERSION}`),
    fetchJson(`./assets/exterior_windows.json?v=${APP_VERSION}`),
  ]);
  state.extData = extData;

  for (const w of extData.windows) state.extStates[w.id] = !!w.on;
  for (const sl of extData.street_lights) state.extStates[sl.id] = !!sl.on;

  applyQueryParams();

  // Load all 16 image assets once (shared across WebGPU, WebGL2, and Canvas 2D!)
  const TOTAL_IMAGES = 16;
  let loadedImages = 0;
  setLoadingStatus(`Loading textures (0/${TOTAL_IMAGES})…`);
  const loadImg = async (urlOrList) => {
    const img = await loadImageWithFallback(urlOrList);
    loadedImages++;
    setLoadingStatus(`Loading textures (${loadedImages}/${TOTAL_IMAGES})…`);
    return img;
  };

  const vq = `?v=${APP_VERSION}`;
  const [
    orig, intAlpha, extClean, depthMasks, normal, material, glassRefl,
    lightL, lightC, lightR, lightG, lightBounce, lightDay,
    recDisc, recSpec, recMasks,
  ] = await Promise.all([
    loadImg([`./assets/sunny_original.jpg${vq}`, `./sunny_original.jpg${vq}`]),
    loadImg(`./assets/interior_alpha.png${vq}`),
    loadImg(`./assets/exterior_clean.jpg${vq}`),
    loadImg(`./assets/depth_masks.png${vq}`),
    loadImg(`./assets/normal.png${vq}`),
    loadImg(`./assets/material_map.png${vq}`),
    loadImg(`./assets/window_glass_refl.png${vq}`),
    loadImg(`./assets/light_left.png${vq}`),
    loadImg(`./assets/light_center.png${vq}`),
    loadImg(`./assets/light_right.png${vq}`),
    loadImg(`./assets/light_globe.png${vq}`),
    loadImg(`./assets/light_bounce.png${vq}`),
    loadImg(`./assets/light_daylight.png${vq}`),
    loadImg(`./assets/record_disc.png${vq}`),
    loadImg(`./assets/record_specular.png${vq}`),
    loadImg(`./assets/record_masks.png${vq}`),
  ]);

  const images = {
    orig, intAlpha, extClean, depthMasks, normal, material, glassRefl,
    lightL, lightC, lightR, lightG, lightBounce, lightDay,
    recDisc, recSpec, recMasks,
  };

  const sampleDepthAtUv = createCpuDepthSampler(depthMasks);
  const extWinRenderer = new ExteriorWindowRenderer(extData);

  function updateOrbTargetFromUv(u, v) {
    state.orb.targetUv.x = clamp(u, 0.01, 0.99);
    state.orb.targetUv.y = clamp(v, 0.01, 0.99);
    const s = sampleDepthAtUv(state.orb.targetUv.x, state.orb.targetUv.y);
    const isExt = !s.isInterior;
    state.orb.isExterior = isExt;
    const zSurf = isExt ? depthRawToMetersExterior(s.depth) : depthRawToMetersInterior(s.depth);
    const hover = isExt ? state.orb.hoverDist * 6.5 : state.orb.hoverDist;
    const zOrb = isExt ? Math.max(8.0, zSurf - hover) : Math.max(0.68, zSurf - hover);
    state.orb.targetPos3d = unproject3D(state.orb.targetUv.x, state.orb.targetUv.y, zOrb);
  }
  updateOrbTargetFromUv(state.orb.targetUv.x, state.orb.targetUv.y);
  state.orb.pos3d = { ...state.orb.targetPos3d };
  state.orb.currentUv = { ...state.orb.targetUv };

  // 3-Tier Engine Initializer: WebGPU -> WebGL2 -> Canvas 2D Software Renderer
  let activeEngine = null;
  let renderLoopStopped = false;
  let runtimeFallbackInProgress = false;
  let rafId = null;

  function buildTierOrder(startFrom) {
    if (strictBackend && startFrom !== "auto") return [startFrom];
    if (startFrom === "canvas2d") return ["canvas2d"];
    if (startFrom === "webgl2") return ["webgl2", "canvas2d"];
    return ["webgpu", "webgl2", "canvas2d"];
  }

  async function tryInitTier(tier, onRuntimeError) {
    if (tier === "webgpu") {
      diagnostics.webgpuAttempted = true;
      setLoadingStatus("Initializing WebGPU…");
      const probe = await probeWebGPU(4000);
      if (!probe.ok) {
        diagnostics.webgpuReason = probe.reason;
        diagnostics.attempts.push(`WebGPU skipped: ${probe.reason}`);
        console.warn(`[JazzBar] ${probe.reason}. Trying next backend.`);
        return { ok: false, reason: probe.reason };
      }
      let gpuRenderer = null;
      try {
        const { THREE, TSL } = await loadThreeModules();
        gpuRenderer = new THREE.WebGPURenderer({
          canvas,
          antialias: true,
          alpha: false,
          powerPreference: "high-performance",
        });
        gpuRenderer.outputColorSpace = THREE.SRGBColorSpace;
        gpuRenderer.toneMapping = THREE.NoToneMapping;
        await withTimeout(gpuRenderer.init(), 8000, "WebGPURenderer.init");
        const usedWebGPU = !!gpuRenderer.backend?.isWebGPUBackend;
        diagnostics.activeBackend = usedWebGPU ? "webgpu" : "webgl2";
        diagnostics.attempts.push(
          usedWebGPU ? "WebGPU init succeeded" : "WebGPURenderer auto-fell back to WebGL2"
        );
        const engine = buildThreeEngine({
          THREE,
          TSL,
          renderer: gpuRenderer,
          isWebGPU: usedWebGPU,
          images,
          sceneCfg,
          extWinRenderer,
          onShaderOrRuntimeError: onRuntimeError,
        });
        return { ok: true, engine };
      } catch (e) {
        const reason = formatError(e).summary;
        diagnostics.webgpuReason = reason;
        diagnostics.attempts.push(`WebGPU init failed: ${reason}`);
        console.warn(`[JazzBar] WebGPU init failed (${reason}); trying next backend.`);
        try {
          gpuRenderer?.dispose();
        } catch {}
        replaceCanvas();
        return { ok: false, reason };
      }
    }

    if (tier === "webgl2") {
      setLoadingStatus("Initializing WebGL2 fallback…");
      const glProbe = probeWebGL2();
      diagnostics.webgl2Probe = glProbe;
      if (!glProbe.ok) {
        diagnostics.attempts.push(`WebGL2 skipped: ${glProbe.reason}`);
        console.warn(`[JazzBar] ${glProbe.reason}. Trying Canvas 2D fallback.`);
        return { ok: false, reason: glProbe.reason };
      }
      let threeMods;
      try {
        threeMods = await loadThreeModules();
      } catch (e) {
        const reason = `Three.js module import failed: ${formatError(e).summary}`;
        diagnostics.attempts.push(`WebGL2 skipped: ${reason}`);
        return { ok: false, reason };
      }
      const { THREE, TSL } = threeMods;
      const aaCandidates = glProbe.antialias ? [true, false] : [false];
      let lastReason = "WebGL2 init failed";
      for (let i = 0; i < aaCandidates.length; i++) {
        const useAA = aaCandidates[i];
        if (i > 0) replaceCanvas();
        let glRenderer = null;
        try {
          glRenderer = new THREE.WebGPURenderer({
            canvas,
            forceWebGL: true,
            antialias: useAA,
            alpha: false,
          });
          glRenderer.outputColorSpace = THREE.SRGBColorSpace;
          glRenderer.toneMapping = THREE.NoToneMapping;
          await withTimeout(glRenderer.init(), 8000, "WebGL2 WebGPURenderer.init");
          diagnostics.activeBackend = "webgl2";
          diagnostics.attempts.push(
            `WebGL2 init succeeded (antialias=${useAA}, renderer=${glProbe.renderer || "unknown"})`
          );
          const engine = buildThreeEngine({
            THREE,
            TSL,
            renderer: glRenderer,
            isWebGPU: false,
            images,
            sceneCfg,
            extWinRenderer,
            onShaderOrRuntimeError: onRuntimeError,
          });
          return { ok: true, engine };
        } catch (e) {
          lastReason = formatError(e).summary;
          diagnostics.attempts.push(`WebGL2 init failed (antialias=${useAA}): ${lastReason}`);
          try {
            glRenderer?.dispose();
          } catch {}
          replaceCanvas();
        }
      }
      return { ok: false, reason: lastReason };
    }

    if (tier === "canvas2d") {
      setLoadingStatus("Initializing Canvas 2D software renderer…");
      const has2d = probeCanvas2D();
      diagnostics.canvas2dAvailable = has2d;
      if (!has2d) {
        const reason = "canvas.getContext('2d') returned null (Canvas 2D unavailable)";
        diagnostics.attempts.push(`Canvas 2D failed: ${reason}`);
        return { ok: false, reason };
      }
      try {
        const { Canvas2DSceneRenderer } = await import(`./canvas2d_renderer.js?v=${APP_VERSION}`);
        const c2d = new Canvas2DSceneRenderer({
          canvas,
          images,
          sceneCfg,
          extData,
          extWinRenderer,
          onStatus: setLoadingStatus,
        });
        diagnostics.activeBackend = "canvas2d";
        diagnostics.attempts.push("Canvas 2D software renderer init succeeded (1280x720 5-layer)");
        const engine = {
          backend: "canvas2d",
          resize: () => c2d.resize(),
          renderFrame: (params) => c2d.render(params),
          startLoop: (cb) => {
            const tick = (t) => {
              if (renderLoopStopped || activeEngine !== engine) return;
              cb(t);
              if (!renderLoopStopped && activeEngine === engine) {
                rafId = requestAnimationFrame(tick);
              }
            };
            rafId = requestAnimationFrame(tick);
          },
          stopLoop: () => {
            if (rafId !== null) {
              cancelAnimationFrame(rafId);
              rafId = null;
            }
          },
          dispose: () => {
            if (rafId !== null) {
              cancelAnimationFrame(rafId);
              rafId = null;
            }
            c2d.dispose();
          },
        };
        return { ok: true, engine };
      } catch (e) {
        const reason = formatError(e).summary;
        diagnostics.attempts.push(`Canvas 2D init failed: ${reason}`);
        return { ok: false, reason };
      }
    }

    return { ok: false, reason: `Unknown backend tier "${tier}"` };
  }

  async function initBestEngine(tiers, onRuntimeError) {
    const errors = [];
    for (let i = 0; i < tiers.length; i++) {
      const tier = tiers[i];
      if (i > 0) replaceCanvas();
      const res = await tryInitTier(tier, onRuntimeError);
      if (res.ok) return res.engine;
      errors.push(`${tier}: ${res.reason}`);
    }
    throw new Error(`No rendering backend succeeded (${errors.join(" | ")})`);
  }

  async function handleRuntimeBackendFailure(reasonErr, forcedNextTiers = null) {
    if (runtimeFallbackInProgress || renderLoopStopped) return;
    const prevBackend = activeEngine ? activeEngine.backend : "none";
    const nextTiers =
      forcedNextTiers ||
      (prevBackend === "webgpu"
        ? ["webgl2", "canvas2d"]
        : prevBackend === "webgl2"
          ? ["canvas2d"]
          : []);

    const formatted = formatError(reasonErr);
    if (strictBackend || nextTiers.length === 0) {
      renderLoopStopped = true;
      try {
        activeEngine?.stopLoop();
      } catch {}
      showFatalError(reasonErr, "描画中にエラーが発生しました (Render Error)");
      return;
    }

    runtimeFallbackInProgress = true;
    diagnostics.runtimeFallbacks.push(`${prevBackend} failure -> trying [${nextTiers.join(", ")}]: ${formatted.summary}`);
    console.warn(`[JazzBar] Runtime failure in ${prevBackend} (${formatted.summary}). Falling back to ${nextTiers[0]}...`);

    const oldEngine = activeEngine;
    activeEngine = null;
    try {
      oldEngine?.dispose();
    } catch {}

    try {
      replaceCanvas();
      const nextEngine = await initBestEngine(nextTiers, (err) => handleRuntimeBackendFailure(err));
      activeEngine = nextEngine;
      updateBackendBadge(activeEngine.backend);
      extDirty = true;
      runtimeFallbackInProgress = false;
      stepAndRender(performance.now());
      if (!renderLoopStopped && activeEngine) {
        activeEngine.startLoop(stepAndRender);
      }
    } catch (fallbackErr) {
      runtimeFallbackInProgress = false;
      renderLoopStopped = true;
      showFatalError(
        new Error(
          `${prevBackend} runtime error (${formatted.summary}), and fallback failed (${formatError(fallbackErr).summary})`
        )
      );
    }
  }

  // ============================================================================
  // UI Construction & Event Wiring (100% Shared Across All 3 Rendering Tiers)
  // ============================================================================
  const timeSlider = document.getElementById("time-slider");
  const timeReadout = document.getElementById("time-readout");
  const clockBadge = document.getElementById("clock-badge");
  const sunInfo = document.getElementById("sun-info");
  const timelapseBtn = document.getElementById("timelapse-btn");
  const weatherReadout = document.getElementById("weather-readout");
  const weatherIntSlider = document.getElementById("weather-intensity");
  const weatherIntVal = document.getElementById("weather-int-val");
  const ambientSlider = document.getElementById("ambient-slider");
  const ambientReadout = document.getElementById("ambient-readout");
  const ambientStepBtns = document.querySelectorAll("#ambient-steps .step-btn");
  const orbToggleBtn = document.getElementById("orb-toggle-btn");
  const orbReadout = document.getElementById("orb-readout");
  const orbSwatches = document.querySelectorAll("#orb-swatches .swatch");
  const orbIntensitySlider = document.getElementById("orb-intensity");
  const orbIntVal = document.getElementById("orb-int-val");
  const orbHoverSlider = document.getElementById("orb-hover");
  const orbHoverVal = document.getElementById("orb-hover-val");
  const recordBtn = document.getElementById("record-toggle-btn");
  const rpmReadout = document.getElementById("rpm-readout");
  const extCountEl = document.getElementById("ext-count");
  const panelEl = document.getElementById("control-panel");
  const togglePanelBtn = document.getElementById("toggle-panel-btn");
  const closePanelBtn = document.getElementById("close-panel-btn");
  const hoverTip = document.getElementById("hover-tip");
  const hintBadge = document.getElementById("hint-badge");

  // --- Off-Screen 3D Ceiling Room Light Step + Slider Wiring ---
  function setRoomAmbient(val, instant = false) {
    const v = clamp(val, 0.0, 1.2);
    state.roomAmbientTarget = v;
    if (instant) state.roomAmbientCurrent = v;
    ambientSlider.value = String(v);
    ambientReadout.textContent = v <= 0.005 ? "OFF (ほぼ真っ暗)" : `${Math.round(v * 100)}%`;
    ambientStepBtns.forEach((btn) => {
      const target = parseFloat(btn.dataset.ambient);
      btn.classList.toggle("active", Math.abs(target - v) < 0.04);
    });
  }
  ambientStepBtns.forEach((btn) => {
    btn.addEventListener("click", () => setRoomAmbient(parseFloat(btn.dataset.ambient)));
  });
  ambientSlider.addEventListener("input", () => setRoomAmbient(parseFloat(ambientSlider.value)));

  // --- Interactive 3D Light Orb ("光の玉") Wiring ---
  function syncOrbUI() {
    const on = state.orb.enabled;
    const pal = ORB_PALETTES[state.orb.colorKey] || ORB_PALETTES.warm;
    orbToggleBtn.classList.toggle("active", on);
    orbToggleBtn.textContent = on
      ? (state.orb.pinned ? "✦ 光の玉 ON (固定中)" : "✦ 光の玉 ON (マウス追従)")
      : "✦ 光の玉 OFF";
    orbReadout.textContent = on ? `${pal.label}${state.orb.pinned ? " · Pin" : ""}` : "OFF";
    orbSwatches.forEach((s) => s.classList.toggle("active", s.dataset.orbColor === state.orb.colorKey));
    orbIntensitySlider.value = String(state.orb.intensity);
    orbIntVal.textContent = `${Math.round(state.orb.intensity * 100)}%`;
    orbHoverSlider.value = String(state.orb.hoverDist);
    orbHoverVal.textContent = `${state.orb.hoverDist.toFixed(2)}m`;
    canvas.classList.toggle("orb-mode", on);
    if (hintBadge) {
      hintBadge.textContent = on
        ? "光の玉 ON：マウス移動で3D照らし直し · クリックで固定/解除 · ホイールで距離"
        : "窓外のビル窓・街灯は直接クリックで点灯/消灯 · Lキーで光の玉ON/OFF";
    }
  }
  orbToggleBtn.addEventListener("click", () => {
    state.orb.enabled = !state.orb.enabled;
    if (!state.orb.enabled) state.orb.pinned = false;
    syncOrbUI();
  });
  orbSwatches.forEach((s) => {
    s.addEventListener("click", () => {
      state.orb.colorKey = s.dataset.orbColor;
      if (!state.orb.enabled) state.orb.enabled = true;
      syncOrbUI();
    });
  });
  orbIntensitySlider.addEventListener("input", () => {
    state.orb.intensity = parseFloat(orbIntensitySlider.value);
    syncOrbUI();
  });
  orbHoverSlider.addEventListener("input", () => {
    state.orb.hoverDist = parseFloat(orbHoverSlider.value);
    updateOrbTargetFromUv(state.orb.targetUv.x, state.orb.targetUv.y);
    syncOrbUI();
  });

  // --- Interior Pendant & Globe Lights UI ---
  const lampListEl = document.getElementById("interior-lights-list");
  const lampUi = {};
  for (const [id, info] of Object.entries(state.lamps)) {
    const row = document.createElement("div");
    row.className = "light-item";
    const btn = document.createElement("button");
    btn.className = "lamp-dot on";
    btn.textContent = "☀";
    btn.title = `${info.name} ON/OFF`;
    const nameEl = document.createElement("span");
    nameEl.className = "light-name";
    nameEl.textContent = info.name;
    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = "0";
    slider.max = "1.25";
    slider.step = "0.01";
    slider.value = String(info.target);
    const valEl = document.createElement("span");
    valEl.className = "mono small";
    valEl.textContent = `${Math.round(info.target * 100)}%`;

    btn.addEventListener("click", () => {
      info.on = !info.on;
      info.target = info.on ? (parseFloat(slider.value) > 0.05 ? parseFloat(slider.value) : 1.0) : 0.0;
      if (info.on && parseFloat(slider.value) <= 0.05) slider.value = "1.0";
      syncLampUI();
    });
    slider.addEventListener("input", () => {
      const v = parseFloat(slider.value);
      info.target = v;
      info.on = v > 0.01;
      syncLampUI();
    });

    row.append(btn, nameEl, slider, valEl);
    lampListEl.appendChild(row);
    lampUi[id] = { btn, slider, valEl };
  }

  function syncLampUI() {
    for (const [id, info] of Object.entries(state.lamps)) {
      const ui = lampUi[id];
      ui.btn.classList.toggle("on", info.on && info.target > 0.01);
      ui.slider.value = String(info.on ? info.target : 0);
      ui.valEl.textContent = `${Math.round((info.on ? info.target : 0) * 100)}%`;
    }
  }

  document.getElementById("lights-all-on").addEventListener("click", () => {
    for (const info of Object.values(state.lamps)) {
      info.on = true;
      info.target = 1.0;
    }
    syncLampUI();
  });
  document.getElementById("lights-all-off").addEventListener("click", () => {
    for (const info of Object.values(state.lamps)) {
      info.on = false;
      info.target = 0.0;
    }
    syncLampUI();
  });

  // --- Exterior Street Lights & 29 Individual Building Windows UI ---
  const streetRowEl = document.getElementById("street-lights-row");
  const bldgGridEl = document.getElementById("bldg-windows-grid");
  const extBtnMap = {};

  for (const sl of extData.street_lights) {
    const b = document.createElement("button");
    b.className = "street-btn";
    b.textContent = sl.id === "SL_MAIN" ? "💡 街灯 (Street Lamp)" : "🚦 信号 (Traffic)";
    b.addEventListener("click", () => {
      state.extStates[sl.id] = !state.extStates[sl.id];
      state.extForceVisible = true;
      syncExteriorUI();
    });
    streetRowEl.appendChild(b);
    extBtnMap[sl.id] = b;
  }

  const bldgGroups = [
    { key: "A", title: "左ビル (Bldg A · 6窓)" },
    { key: "B", title: "中央ビル (Bldg B · 9窓)" },
    { key: "C", title: "右手前ビル (Bldg C · 14窓)" },
  ];
  for (const grp of bldgGroups) {
    const box = document.createElement("div");
    box.className = "bldg-group";
    const lbl = document.createElement("div");
    lbl.className = "bldg-label";
    lbl.textContent = grp.title;
    const chips = document.createElement("div");
    chips.className = "win-chips";
    for (const w of extData.windows.filter((x) => x.bldg === grp.key)) {
      const chip = document.createElement("button");
      chip.className = "win-chip";
      chip.textContent = w.id;
      chip.title = `${w.label} (${w.temp}K)`;
      chip.addEventListener("click", () => {
        state.extStates[w.id] = !state.extStates[w.id];
        state.extForceVisible = true;
        syncExteriorUI();
      });
      chips.appendChild(chip);
      extBtnMap[w.id] = chip;
    }
    box.append(lbl, chips);
    bldgGridEl.appendChild(box);
  }

  let extDirty = true;
  function syncExteriorUI() {
    let onCount = 0;
    const total = extData.windows.length + extData.street_lights.length;
    for (const [id, el] of Object.entries(extBtnMap)) {
      const isOn = !!state.extStates[id];
      el.classList.toggle("on", isOn);
      if (isOn) onCount++;
    }
    extCountEl.textContent = `${onCount}/${total}`;
    extDirty = true;
  }

  document.getElementById("ext-auto-btn").addEventListener("click", () => {
    for (const w of extData.windows) state.extStates[w.id] = !!w.on;
    for (const sl of extData.street_lights) state.extStates[sl.id] = !!sl.on;
    state.extForceVisible = true;
    syncExteriorUI();
  });
  document.getElementById("ext-all-on-btn").addEventListener("click", () => {
    for (const k of Object.keys(state.extStates)) state.extStates[k] = true;
    state.extForceVisible = true;
    syncExteriorUI();
  });
  document.getElementById("ext-all-off-btn").addEventListener("click", () => {
    for (const k of Object.keys(state.extStates)) state.extStates[k] = false;
    state.extForceVisible = true;
    syncExteriorUI();
  });
  document.getElementById("ext-shuffle-btn").addEventListener("click", () => {
    for (const w of extData.windows) state.extStates[w.id] = Math.random() > 0.45;
    state.extStates["SL_MAIN"] = true;
    state.extForceVisible = true;
    syncExteriorUI();
  });

  const PRESET_HOURS = { sunrise: 6.25, day: 12.5, sunset: 18.25, dusk: 19.45, night: 22.75 };
  function setTime(h) {
    state.timeOfDay = h;
    timeSlider.value = String(h);
    const hh = Math.floor(h) % 24;
    const mm = Math.floor((h - Math.floor(h)) * 60);
    timeReadout.textContent = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
    document.querySelectorAll("[data-preset]").forEach((btn) => {
      const target = PRESET_HOURS[btn.dataset.preset];
      btn.classList.toggle("active", Math.abs(target - h) < 0.35);
    });
    extDirty = true;
  }

  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.timelapse = false;
      timelapseBtn.textContent = "▶ 再生";
      timelapseBtn.classList.remove("active");
      setTime(PRESET_HOURS[btn.dataset.preset]);
    });
  });

  timeSlider.addEventListener("input", () => {
    state.timelapse = false;
    timelapseBtn.textContent = "▶ 再生";
    timelapseBtn.classList.remove("active");
    setTime(parseFloat(timeSlider.value));
  });

  timelapseBtn.addEventListener("click", () => {
    state.timelapse = !state.timelapse;
    timelapseBtn.textContent = state.timelapse ? "⏸ 停止" : "▶ 再生";
    timelapseBtn.classList.toggle("active", state.timelapse);
  });

  function setWeather(w) {
    state.weather = w;
    const labelMap = { clear: "Clear", rain: "Rain (3D)", snow: "Snow (3D)" };
    weatherReadout.textContent = labelMap[w] || w;
    document.querySelectorAll("[data-weather]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.weather === w);
    });
  }
  document.querySelectorAll("[data-weather]").forEach((btn) => {
    btn.addEventListener("click", () => setWeather(btn.dataset.weather));
  });
  weatherIntSlider.addEventListener("input", () => {
    state.weatherIntensity = parseFloat(weatherIntSlider.value);
    weatherIntVal.textContent = `${Math.round(state.weatherIntensity * 100)}%`;
  });

  function syncRecordUI() {
    recordBtn.classList.toggle("playing", state.recordPlaying);
    recordBtn.textContent = state.recordPlaying ? "■ 回転停止 (Stop)" : "▶ 回転開始 (33⅓ RPM)";
  }
  recordBtn.addEventListener("click", () => {
    state.recordPlaying = !state.recordPlaying;
    syncRecordUI();
  });

  function togglePanel() {
    panelEl.classList.toggle("collapsed");
  }
  togglePanelBtn.addEventListener("click", togglePanel);
  closePanelBtn.addEventListener("click", togglePanel);
  window.addEventListener("keydown", (e) => {
    if (e.key === "h" || e.key === "H") togglePanel();
    if (e.key === "l" || e.key === "L") {
      state.orb.enabled = !state.orb.enabled;
      if (!state.orb.enabled) state.orb.pinned = false;
      syncOrbUI();
    }
    if (e.key === " ") {
      e.preventDefault();
      state.recordPlaying = !state.recordPlaying;
      syncRecordUI();
    }
  });

  // Direct Canvas Interaction: Exterior Window Picking (when Orb OFF) & Mouse-Movable 3D Light Orb (when Orb ON)
  function pointInQuad(px, py, quad) {
    let inside = false;
    for (let i = 0, j = quad.length - 1; i < quad.length; j = i++) {
      const xi = quad[i][0], yi = quad[i][1];
      const xj = quad[j][0], yj = quad[j][1];
      const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-6) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function pickExteriorFixture(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const nx = (clientX - rect.left) / rect.width;
    const ny = (clientY - rect.top) / rect.height;
    if (nx < 0 || nx > 0.26 || ny < 0 || ny > 0.45) return null;
    const px = nx * 2720;
    const py = ny * 1530;

    for (const sl of extData.street_lights) {
      if (Math.hypot(px - sl.pos[0], py - sl.pos[1]) < 24) return sl;
    }
    for (const w of extData.windows) {
      if (pointInQuad(px, py, w.quad)) return w;
    }
    return null;
  }

  bindCanvasListener("mousemove", (e) => {
    if (state.orb.enabled) {
      hoverTip.classList.add("hidden");
      canvas.classList.remove("pointer");
      if (!state.orb.pinned) {
        const rect = canvas.getBoundingClientRect();
        if (rect.width && rect.height) {
          const u = (e.clientX - rect.left) / rect.width;
          const v = 1.0 - (e.clientY - rect.top) / rect.height;
          updateOrbTargetFromUv(u, v);
        }
      }
      return;
    }

    const hit = pickExteriorFixture(e.clientX, e.clientY);
    if (hit) {
      canvas.classList.add("pointer");
      hoverTip.classList.remove("hidden");
      hoverTip.style.left = `${e.clientX}px`;
      hoverTip.style.top = `${e.clientY}px`;
      const isOn = !!state.extStates[hit.id];
      hoverTip.textContent = `${hit.label} [${hit.id}] : ${isOn ? "ON → クリックで消灯" : "OFF → クリックで点灯"}`;
    } else {
      canvas.classList.remove("pointer");
      hoverTip.classList.add("hidden");
    }
  });
  bindCanvasListener("mouseleave", () => {
    canvas.classList.remove("pointer");
    hoverTip.classList.add("hidden");
  });
  bindCanvasListener("click", (e) => {
    if (state.orb.enabled && !e.shiftKey) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width && rect.height) {
        const u = (e.clientX - rect.left) / rect.width;
        const v = 1.0 - (e.clientY - rect.top) / rect.height;
        updateOrbTargetFromUv(u, v);
      }
      state.orb.pinned = !state.orb.pinned;
      syncOrbUI();
      return;
    }
    const hit = pickExteriorFixture(e.clientX, e.clientY);
    if (hit) {
      state.extStates[hit.id] = !state.extStates[hit.id];
      state.extForceVisible = true;
      syncExteriorUI();
    }
  });
  bindCanvasListener(
    "wheel",
    (e) => {
      if (!state.orb.enabled) return;
      e.preventDefault();
      state.orb.hoverDist = clamp(state.orb.hoverDist + (e.deltaY > 0 ? 0.05 : -0.05), 0.18, 1.25);
      updateOrbTargetFromUv(state.orb.targetUv.x, state.orb.targetUv.y);
      syncOrbUI();
    },
    { passive: false }
  );

  // Sync initial UI state
  setTime(state.timeOfDay);
  setWeather(state.weather);
  setRoomAmbient(state.roomAmbientTarget, true);
  weatherIntSlider.value = String(state.weatherIntensity);
  weatherIntVal.textContent = `${Math.round(state.weatherIntensity * 100)}%`;
  syncLampUI();
  syncOrbUI();
  syncRecordUI();
  syncExteriorUI();

  // Initialize best available engine tier (WebGPU -> WebGL2 -> Canvas 2D)
  const initialTiers = buildTierOrder(requestedBackend);
  activeEngine = await initBestEngine(initialTiers, (err) => handleRuntimeBackendFailure(err));
  updateBackendBadge(activeEngine.backend);
  window.addEventListener("resize", () => {
    if (activeEngine) activeEngine.resize();
  });

  let lastNow = performance.now();
  let lastExtVis = -1;

  function stepAndRender(now) {
    if (renderLoopStopped || runtimeFallbackInProgress || !activeEngine) return;

    const rawDt = Math.min(Math.max((now - lastNow) * 0.001, 0), 0.05);
    lastNow = now;
    const dt = state.fixedTime !== null ? 0.0 : rawDt;

    if (state.fixedTime !== null) {
      state.simTime = state.fixedTime;
    } else {
      state.simTime += dt;
    }

    if (state.timelapse && state.fixedTime === null) {
      let nh = state.timeOfDay + dt * 0.65;
      if (nh > 24.0) nh = 4.5;
      setTime(nh);
    }

    const lerpRate = state.fixedTime !== null ? 1.0 : Math.min(1.0, dt * 8.5);
    state.roomAmbientCurrent += (state.roomAmbientTarget - state.roomAmbientCurrent) * lerpRate;
    for (const info of Object.values(state.lamps)) {
      const tgt = info.on ? info.target : 0.0;
      info.current += (tgt - info.current) * lerpRate;
    }

    // Smooth damped follow for Mouse-Movable 3D Light Orb
    const orbLerp = state.fixedTime !== null ? 1.0 : Math.min(1.0, dt * 11.0);
    state.orb.currentUv.x += (state.orb.targetUv.x - state.orb.currentUv.x) * orbLerp;
    state.orb.currentUv.y += (state.orb.targetUv.y - state.orb.currentUv.y) * orbLerp;
    state.orb.pos3d.x += (state.orb.targetPos3d.x - state.orb.pos3d.x) * orbLerp;
    state.orb.pos3d.y += (state.orb.targetPos3d.y - state.orb.pos3d.y) * orbLerp;
    state.orb.pos3d.z += (state.orb.targetPos3d.z - state.orb.pos3d.z) * orbLerp;

    const targetSpeed = state.recordPlaying ? TARGET_OMEGA : 0.0;
    if (state.fixedTime === null) {
      const accel = state.recordPlaying ? 3.2 : 2.6;
      state.recordSpeed += (targetSpeed - state.recordSpeed) * Math.min(1.0, dt * accel);
      if (!state.recordPlaying && Math.abs(state.recordSpeed) < 0.005) state.recordSpeed = 0.0;
      state.recordAngle = (state.recordAngle + state.recordSpeed * dt) % (Math.PI * 2.0);
    }

    const rpm = (state.recordSpeed / (Math.PI * 2.0)) * 60.0;
    rpmReadout.textContent = `${rpm.toFixed(1)} RPM`;

    const L = computeLightingFromTime(state.timeOfDay, state.weather, state.weatherIntensity);
    clockBadge.textContent = `${timeReadout.textContent} · ${L.phaseLabel}`;
    sunInfo.textContent = `Sun Alt: ${L.altDeg.toFixed(0)}° · Az: ${L.azDeg.toFixed(0)}°`;

    const kL = state.lamps.left.current;
    const kC = state.lamps.center.current;
    const kR = state.lamps.right.current;
    const kG = state.lamps.globe.current;
    const kBounce = Math.min(1.0, (kL + kC + kR + kG) * 0.25);

    const isEvening = state.timeOfDay > 17.5 || state.timeOfDay < 5.2;
    const autoVis = isEvening ? smoothRange(2.0, -9.0, L.altDeg) : 0.0;
    const manualMin = state.extForceVisible ? 0.42 : 0.0;
    const extVis = Math.max(autoVis, manualMin);
    const extEmitBoost = extVis * (0.76 + 0.16 * L.nightness);
    const streetLampOn = state.extStates["SL_MAIN"] ? 1.0 : 0.0;

    if (extDirty || Math.abs(extVis - lastExtVis) > 0.015) {
      extWinRenderer.redraw(state.extStates, Math.max(extVis, 0.0), 0.92 + L.nightness * 0.16);
      extDirty = false;
      lastExtVis = extVis;
    }

    const pal = ORB_PALETTES[state.orb.colorKey] || ORB_PALETTES.warm;
    const orbFrame = {
      enabled: state.orb.enabled,
      uv: state.orb.currentUv,
      pos3d: state.orb.pos3d,
      color: pal,
      intensity: state.orb.intensity,
      isExterior: state.orb.isExterior,
    };

    const frameParams = {
      L,
      simTime: state.simTime,
      rainAmt: state.weather === "rain" ? state.weatherIntensity : 0.0,
      snowAmt: state.weather === "snow" ? state.weatherIntensity : 0.0,
      roomAmbient: state.roomAmbientCurrent,
      kL,
      kC,
      kR,
      kG,
      kBounce,
      extEmitBoost,
      streetLampOn,
      extClusters: extWinRenderer.clusters,
      orbFrame,
      recAngle: state.recordAngle,
      recSpeed: state.recordSpeed,
    };

    try {
      activeEngine.renderFrame(frameParams);
    } catch (renderErr) {
      handleRuntimeBackendFailure(renderErr);
      return;
    }

    if (!window.__JAZZBAR_READY__) {
      hideLoadingOverlay();
      updateBackendBadge(activeEngine.backend);
      window.__JAZZBAR_READY__ = true;
    }
  }

  // Deterministic inspection / verification hook
  window.__JAZZBAR__ = {
    version: APP_VERSION,
    state,
    diagnostics,
    get isWebGPU() {
      return activeEngine?.backend === "webgpu";
    },
    get backend() {
      return activeEngine?.backend || "none";
    },
    triggerWebGL2Fallback(reason = "Manual WebGL2 fallback test") {
      return handleRuntimeBackendFailure(new Error(reason), ["webgl2", "canvas2d"]);
    },
    triggerCanvas2DFallback(reason = "Manual Canvas 2D fallback test") {
      return handleRuntimeBackendFailure(new Error(reason), ["canvas2d"]);
    },
    setState(opts) {
      if (opts.time !== undefined) setTime(opts.time);
      if (opts.weather !== undefined) setWeather(opts.weather);
      if (opts.weatherIntensity !== undefined) {
        state.weatherIntensity = opts.weatherIntensity;
        weatherIntSlider.value = String(opts.weatherIntensity);
        weatherIntVal.textContent = `${Math.round(opts.weatherIntensity * 100)}%`;
      }
      if (opts.roomAmbient !== undefined) {
        setRoomAmbient(opts.roomAmbient, true);
      }
      if (opts.lights) {
        ["left", "center", "right", "globe"].forEach((k, i) => {
          const v = opts.lights[i];
          state.lamps[k].target = v;
          state.lamps[k].current = v;
          state.lamps[k].on = v > 0.01;
        });
        syncLampUI();
      }
      if (opts.orb !== undefined) {
        if (opts.orb.enabled !== undefined) state.orb.enabled = !!opts.orb.enabled;
        if (opts.orb.pinned !== undefined) state.orb.pinned = !!opts.orb.pinned;
        if (opts.orb.color !== undefined && ORB_PALETTES[opts.orb.color]) state.orb.colorKey = opts.orb.color;
        if (opts.orb.intensity !== undefined) state.orb.intensity = opts.orb.intensity;
        if (opts.orb.hoverDist !== undefined) state.orb.hoverDist = opts.orb.hoverDist;
        if (opts.orb.uv !== undefined) {
          updateOrbTargetFromUv(opts.orb.uv[0], opts.orb.uv[1]);
          state.orb.currentUv = { ...state.orb.targetUv };
          state.orb.pos3d = { ...state.orb.targetPos3d };
        }
        syncOrbUI();
      }
      if (opts.recordPlaying !== undefined) {
        state.recordPlaying = !!opts.recordPlaying;
        state.recordSpeed = state.recordPlaying ? TARGET_OMEGA : 0.0;
        syncRecordUI();
      }
      if (opts.recordAngle !== undefined) state.recordAngle = opts.recordAngle;
      if (opts.fixedTime !== undefined) state.fixedTime = opts.fixedTime;
      if (opts.extMode === "all_on") {
        for (const k of Object.keys(state.extStates)) state.extStates[k] = true;
        state.extForceVisible = true;
        syncExteriorUI();
      } else if (opts.extMode === "all_off") {
        for (const k of Object.keys(state.extStates)) state.extStates[k] = false;
        state.extForceVisible = true;
        syncExteriorUI();
      } else if (opts.extMode === "auto") {
        for (const w of extData.windows) state.extStates[w.id] = !!w.on;
        for (const sl of extData.street_lights) state.extStates[sl.id] = !!sl.on;
        state.extForceVisible = false;
        syncExteriorUI();
      }
      extDirty = true;
      stepAndRender(performance.now());
    },
  };

  stepAndRender(performance.now());
  if (!renderLoopStopped && !runtimeFallbackInProgress && activeEngine) {
    activeEngine.startLoop(stepAndRender);
  }
}

function applyQueryParams() {
  const q = new URLSearchParams(window.location.search);
  if (q.has("ui") && q.get("ui") === "0") {
    document.body.classList.add("hide-ui");
  } else if (q.get("panel") === "closed") {
    document.getElementById("control-panel").classList.add("collapsed");
  }
  if (q.has("time")) state.timeOfDay = parseFloat(q.get("time"));
  if (q.has("weather")) state.weather = q.get("weather");
  if (q.has("intensity")) state.weatherIntensity = parseFloat(q.get("intensity"));
  if (q.has("ambient")) {
    const a = clamp(parseFloat(q.get("ambient")), 0, 1.2);
    if (!Number.isNaN(a)) {
      state.roomAmbientTarget = a;
      state.roomAmbientCurrent = a;
    }
  }
  if (q.has("lights")) {
    const vals = q.get("lights").split(",").map(Number);
    ["left", "center", "right", "globe"].forEach((k, i) => {
      if (vals[i] !== undefined && !Number.isNaN(vals[i])) {
        state.lamps[k].target = vals[i];
        state.lamps[k].current = vals[i];
        state.lamps[k].on = vals[i] > 0.01;
      }
    });
  }
  if (q.has("orb")) {
    state.orb.enabled = q.get("orb") === "1" || q.get("orb") === "true";
  }
  if (q.has("record")) {
    state.recordPlaying = q.get("record") === "1";
    state.recordSpeed = state.recordPlaying ? TARGET_OMEGA : 0.0;
  }
  if (q.has("angle")) state.recordAngle = (parseFloat(q.get("angle")) * Math.PI) / 180.0;
  if (q.has("t")) state.fixedTime = parseFloat(q.get("t"));
  if (q.has("ext")) {
    const mode = q.get("ext");
    if (mode === "all_on") {
      for (const k of Object.keys(state.extStates)) state.extStates[k] = true;
      state.extForceVisible = true;
    } else if (mode === "all_off") {
      for (const k of Object.keys(state.extStates)) state.extStates[k] = false;
      state.extForceVisible = true;
    } else if (mode === "auto") {
      state.extForceVisible = false;
    }
  }
}

main().catch((err) => {
  showFatalError(err, "シーンを描画できませんでした (Startup Error)", `at main (app.js?v=${APP_VERSION})`);
});
