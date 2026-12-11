import * as THREE from "./vendor/three/three.webgpu.js";
import {
  Fn,
  uv,
  uniform,
  texture,
  vec2,
  vec3,
  vec4,
  float,
  int,
  Loop,
  If,
  mix,
  clamp,
  smoothstep,
  pow,
  max,
  min,
  abs,
  sin,
  cos,
  fract,
  floor,
  dot,
  normalize,
  length,
  exp,
  sqrt,
  screenUV,
  attribute,
  positionLocal,
} from "./vendor/three/three.tsl.js";

// ============================================================================
// Global State & Scene Configuration
// ============================================================================
const ASPECT = 2720 / 1530; // 16:9
const CAM_Z = 5.0;
const CAM_FOV_DEG = 38;
const CAM_TAN = Math.tan(THREE.MathUtils.degToRad(CAM_FOV_DEG * 0.5));

const state = {
  timeOfDay: 12.5, // 12:30 sunny midday = exact match to sunny_original.jpg
  timelapse: false,
  weather: "clear", // 'clear' | 'rain' | 'snow'
  weatherIntensity: 1.0,
  // 4 interior lights (k = 1.0 matches sunny_original.jpg with 0/255 error)
  lamps: {
    left: { target: 1.0, current: 1.0, on: true, name: "左ペンダント" },
    center: { target: 1.0, current: 1.0, on: true, name: "中央ペンダント" },
    right: { target: 1.0, current: 1.0, on: true, name: "右ペンダント" },
    globe: { target: 1.0, current: 1.0, on: true, name: "棚グローブ灯" },
  },
  // Record player 3D rotation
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

// GLSL-style smoothstep supporting both ascending (e0 < e1) and descending (e0 > e1) edges!
function smoothRange(e0, e1, x) {
  const t = THREE.MathUtils.clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

// ============================================================================
// Sun & Atmosphere Physical Model (Sunrise -> Midday -> Sunset -> Dusk -> Night)
// ============================================================================
function computeLightingFromTime(hour, weather, weatherInt) {
  // Continuous diurnal sun arc across the exterior street canyon
  // 06:00 sunrise (~3 deg), 12:30 solar noon (~58 deg), 18:45 sunset (~3 deg), 20:00 dusk (-10 deg), 23:00 night (-30 deg)
  const dayPhase = ((hour - 6.0) / 12.75) * Math.PI; // 0 at 06:00, pi/2 at 12:22, pi at 18:45
  const altDeg = Math.sin(dayPhase) * 60.0 - 2.0;
  // Azimuth sweeps smoothly from left (-58 deg at sunrise) across sky (-15 deg at noon) to low right-front (+52 deg at sunset)
  const azDeg = THREE.MathUtils.lerp(-58, 52, THREE.MathUtils.clamp((hour - 5.5) / 13.5, 0, 1));
  const altRad = THREE.MathUtils.degToRad(altDeg);
  const azRad = THREE.MathUtils.degToRad(azDeg);

  // 3D Camera-space Sun direction (+X right, +Y up, +Z toward camera from exterior behind window -> sun shines from -Z/+X?
  // Wait: exterior buildings have camera-space normals facing mostly +Z (toward camera) and -X (near-right building faces left toward street!).
  // So light coming from outside left-top shining onto buildings has sun vector pointing TOWARD the sun:
  // x: negative at sunrise (left), slightly negative at midday, positive/front at sunset!
  // y: sin(alt) (upward)
  // z: positive (shining from front/street side onto the building facades!)
  const cosAlt = Math.cos(Math.max(altRad, -0.35));
  const sunDir = new THREE.Vector3(
    Math.sin(azRad) * cosAlt,
    Math.sin(altRad),
    Math.max(0.25, Math.cos(azRad) * cosAlt)
  ).normalize();

  // Original photo midday sun vector (12:30)
  const origAlt = THREE.MathUtils.degToRad(58.0);
  const origAz = THREE.MathUtils.degToRad(-15.0);
  const origSunDir = new THREE.Vector3(
    Math.sin(origAz) * Math.cos(origAlt),
    Math.sin(origAlt),
    Math.cos(origAz) * Math.cos(origAlt)
  ).normalize();

  // Smooth daylight / twilight / night factors
  const sunUp = smoothRange(-5.0, 18.0, altDeg); // 0 at dusk/night, 1 at full day
  const golden = Math.exp(-Math.pow((altDeg - 5.5) / 10.5, 2.0)); // peaks at sunrise (06:15) & sunset (18:15)!
  const twilight = Math.exp(-Math.pow((altDeg + 8.5) / 6.5, 2.0)); // blue hour strictly after sunset / before dawn!
  const nightness = smoothRange(0.0, -14.0, altDeg); // 0 in day/sunrise/sunset, 1 in deep night!

  // Weather overcast attenuation
  const overcast = weather === "clear" ? 0.0 : THREE.MathUtils.clamp(weatherInt * (weather === "rain" ? 0.72 : 0.62), 0, 0.92);

  // Sky zenith & horizon colors (linear RGB)
  const zenithDay = new THREE.Color(0.32, 0.56, 0.88);
  const horizonDay = new THREE.Color(0.78, 0.86, 0.94);

  const zenithGold = new THREE.Color(0.18, 0.28, 0.62);
  const horizonGold = new THREE.Color(1.22, 0.50, 0.18);

  const zenithDusk = new THREE.Color(0.025, 0.048, 0.145);
  const horizonDusk = new THREE.Color(0.34, 0.17, 0.24);

  const zenithNight = new THREE.Color(0.004, 0.008, 0.024);
  const horizonNight = new THREE.Color(0.016, 0.026, 0.058);

  const skyZenith = new THREE.Color()
    .copy(zenithNight)
    .lerp(zenithDusk, twilight)
    .lerp(zenithDay, sunUp)
    .lerp(zenithGold, golden * 0.68);

  const skyHorizon = new THREE.Color()
    .copy(horizonNight)
    .lerp(horizonDusk, twilight)
    .lerp(horizonDay, sunUp)
    .lerp(horizonGold, golden * 0.90);

  // Overcast storm/snow sky shift
  const stormTint = weather === "snow"
    ? new THREE.Color(0.45, 0.50, 0.60).multiplyScalar(0.12 + 0.88 * sunUp + 0.22 * twilight)
    : new THREE.Color(0.22, 0.27, 0.35).multiplyScalar(0.10 + 0.90 * sunUp + 0.18 * twilight);
  skyZenith.lerp(stormTint, overcast * 0.82);
  skyHorizon.lerp(stormTint.clone().multiplyScalar(1.18), overcast * 0.85);

  // Direct sunlight color (linear RGB)
  const sunColDay = new THREE.Color(1.05, 1.01, 0.95);
  const sunColGold = new THREE.Color(1.50, 0.58, 0.16);
  const sunCol = sunColDay.clone().lerp(sunColGold, golden).multiplyScalar(smoothRange(-3.0, 10.0, altDeg) * (1.0 - overcast * 0.82));

  // Exterior hemisphere ambient color (linear RGB)
  const extAmbDay = new THREE.Color(0.42, 0.46, 0.52);
  const extAmbGold = new THREE.Color(0.44, 0.28, 0.22);
  const extAmbDusk = new THREE.Color(0.075, 0.105, 0.22);
  const extAmbNight = new THREE.Color(0.024, 0.036, 0.072);
  const extAmb = new THREE.Color()
    .copy(extAmbNight)
    .lerp(extAmbDusk, twilight)
    .lerp(extAmbDay, sunUp)
    .lerp(extAmbGold, golden * 0.60);
  if (weather === "snow") {
    extAmb.multiplyScalar(1.0 + 0.24 * weatherInt);
  } else if (weather === "rain") {
    extAmb.multiplyScalar(1.0 - 0.18 * overcast);
  }

  // Exact-match blend factor: 0.0 at original sunny midday (12:30, Clear) -> 1.0 everywhere else!
  const timeDelta = Math.abs(hour - 12.5);
  const relightBlend = THREE.MathUtils.clamp(Math.max(timeDelta / 1.2, overcast * 1.1), 0.0, 1.0);

  // Sun 2D UV position in the top-left sky window region (for visible solar glow / Mie scatter)
  const sunUvX = THREE.MathUtils.lerp(-0.02, 0.16, THREE.MathUtils.clamp((hour - 5.2) / 13.8, 0, 1));
  const sunUvY = 0.76 + Math.sin(dayPhase) * 0.26;

  // Interior daylight multiplier & tint (warm golden at sunrise/sunset, cool twilight/night only AFTER sun sets!)
  const interiorDayLevel = THREE.MathUtils.clamp(
    (sunUp * 0.94 + golden * 0.35 + twilight * 0.12 + 0.02) * (1.0 - overcast * 0.32),
    0.02,
    1.05
  );
  const interiorDayTint = new THREE.Color(1.0, 1.0, 1.0)
    .lerp(new THREE.Color(0.46, 0.62, 1.02), twilight * 0.65 + nightness * 0.85)
    .lerp(new THREE.Color(1.42, 0.78, 0.36), golden * (1.0 - overcast * 0.65));

  // Label for clock badge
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
    sunUv: new THREE.Vector2(sunUvX, sunUvY),
    interiorDayLevel,
    interiorDayTint,
    phaseLabel,
  };
}

function kelvinToRGB(kelvin) {
  // Warm tungsten/sodium color temperature helper (2000K..4500K)
  const t = THREE.MathUtils.clamp((kelvin - 2000) / 2500, 0, 1);
  const r = 255;
  const g = Math.round(THREE.MathUtils.lerp(148, 226, t));
  const b = Math.round(THREE.MathUtils.lerp(56, 178, t * t));
  return [r, g, b];
}

// ============================================================================
// Dynamic Exterior Building Windows & Street Lights Offscreen Canvas Renderer
// ============================================================================
class ExteriorWindowRenderer {
  constructor(extData) {
    this.data = extData;
    this.size = 768; // covers top-left 768x768 px of the 2720x1530 source (full window opening!)
    this.canvas = document.createElement("canvas");
    this.canvas.width = this.size;
    this.canvas.height = this.size;
    this.ctx = this.canvas.getContext("2d");
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.generateMipmaps = false;

    // Precompute deterministic per-window room variation (curtain/blinds/warmth)
    this.roomSeeds = {};
    extData.windows.forEach((w, idx) => {
      this.roomSeeds[w.id] = {
        curtain: (idx * 37) % 10 > 5,
        shadeFrac: 0.22 + ((idx * 19) % 7) * 0.05,
        intensity: 0.78 + ((idx * 29) % 5) * 0.08,
      };
    });
  }

  redraw(extStates, nightVisibility, streetGlowScale) {
    const ctx = this.ctx;
    const S = this.size;
    // CRITICAL: Solid opaque black background so WebGPU CanvasTexture uploads true premultiplied additive emission (zero unpremultiplied alpha artifacts!)
    ctx.globalCompositeOperation = "source-over";
    ctx.filter = "none";
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, S, S);
    if (nightVisibility <= 0.005) {
      this.texture.needsUpdate = true;
      return;
    }

    // 1) Subtle, physically tight brick-sill bounce around each lit building window
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const w of this.data.windows) {
      if (!extStates[w.id]) continue;
      const [r, g, b] = kelvinToRGB(w.temp);
      const seed = this.roomSeeds[w.id];
      const vis = Math.min(1.0, nightVisibility * seed.intensity);
      const pts = w.quad;
      const cx = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) * 0.25;
      const cy = (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) * 0.25;
      const wSpan = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
      const hSpan = Math.hypot(pts[3][0] - pts[0][0], pts[3][1] - pts[0][1]);
      const rad = Math.min(48, Math.max(wSpan, hSpan) * 0.88);

      const grd = ctx.createRadialGradient(cx, cy, rad * 0.10, cx, cy, rad);
      grd.addColorStop(0.0, `rgba(${r},${g},${b},${(0.28 * vis).toFixed(3)})`);
      grd.addColorStop(0.48, `rgba(${r},${Math.round(g * 0.78)},${Math.round(b * 0.50)},${(0.11 * vis).toFixed(3)})`);
      grd.addColorStop(1.0, "rgba(0,0,0,0)");
      ctx.fillStyle = grd;
      ctx.beginPath();
      ctx.arc(cx, cy, rad, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // 2) Crisp, realistic individual lit building windows matching exact quad geometry & camera bokeh!
    for (const w of this.data.windows) {
      if (!extStates[w.id]) continue;
      const [r, g, b] = kelvinToRGB(w.temp);
      const seed = this.roomSeeds[w.id];
      const vis = Math.min(1.0, nightVisibility * seed.intensity);
      const pts = w.quad;
      const minY = Math.min(pts[0][1], pts[1][1]);
      const maxY = Math.max(pts[2][1], pts[3][1]);
      const midX = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) * 0.25;

      const inset = pts.map(([px, py]) => [
        px + (midX - px) * 0.06,
        py + ((minY + maxY) * 0.5 - py) * 0.05,
      ]);

      ctx.save();
      ctx.globalCompositeOperation = "screen";
      ctx.filter = `blur(${(w.blur * 0.65).toFixed(1)}px)`;
      ctx.beginPath();
      ctx.moveTo(inset[0][0], inset[0][1]);
      ctx.lineTo(inset[1][0], inset[1][1]);
      ctx.lineTo(inset[2][0], inset[2][1]);
      ctx.lineTo(inset[3][0], inset[3][1]);
      ctx.closePath();

      // Authentic warm interior room gradient
      const grad = ctx.createLinearGradient(midX, minY, midX, maxY);
      grad.addColorStop(0.0, `rgba(${r},${Math.min(255, g + 34)},${Math.min(255, b + 52)},${(0.95 * vis).toFixed(3)})`);
      grad.addColorStop(0.48, `rgba(${r},${Math.min(255, g + 14)},${Math.min(255, b + 18)},${(0.84 * vis).toFixed(3)})`);
      grad.addColorStop(1.0, `rgba(${Math.round(r * 0.85)},${Math.round(g * 0.68)},${Math.round(b * 0.44)},${(0.58 * vis).toFixed(3)})`);
      ctx.fillStyle = grad;
      ctx.fill();

      // Subtle window sash bar & upper blind shadow inside each room (source-over darkens slightly)
      ctx.clip();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = `rgba(18, 10, 6, ${(0.45 * vis).toFixed(3)})`;
      const midY = (minY + maxY) * 0.5;
      ctx.fillRect(0, midY - 1.5, S, 3);
      if (seed.curtain) {
        ctx.fillStyle = `rgba(16, 10, 6, ${(0.36 * vis).toFixed(3)})`;
        ctx.fillRect(0, minY, S, (maxY - minY) * seed.shadeFrac);
      }
      ctx.restore();
    }

    // 3) Street Lamp (`SL_MAIN`): crisp bright luminaire bulb + delicate misty downward cone onto asphalt!
    const slMain = this.data.street_lights.find((s) => s.id === "SL_MAIN");
    if (slMain && extStates["SL_MAIN"]) {
      const [sx, sy] = slMain.pos;
      const sv = Math.min(1.0, nightVisibility * streetGlowScale);

      ctx.save();
      ctx.globalCompositeOperation = "lighter";

      // Soft misty downward light cone onto street
      ctx.filter = "blur(18px)";
      const cone = ctx.createLinearGradient(sx, sy, sx + 8, 650);
      cone.addColorStop(0.0, `rgba(255, 224, 158, ${(0.34 * sv).toFixed(3)})`);
      cone.addColorStop(0.40, `rgba(255, 190, 106, ${(0.14 * sv).toFixed(3)})`);
      cone.addColorStop(1.0, `rgba(255, 175, 92, ${(0.07 * sv).toFixed(3)})`);
      ctx.fillStyle = cone;
      ctx.beginPath();
      ctx.moveTo(sx - 9, sy + 2);
      ctx.lineTo(sx + 11, sy + 2);
      ctx.lineTo(sx + 100, 655);
      ctx.lineTo(sx - 92, 655);
      ctx.closePath();
      ctx.fill();

      // Warm illuminated street pool directly under lamppost
      const pool = ctx.createRadialGradient(sx + 6, 616, 8, sx + 6, 616, 118);
      pool.addColorStop(0.0, `rgba(255, 214, 140, ${(0.32 * sv).toFixed(3)})`);
      pool.addColorStop(0.55, `rgba(255, 178, 92, ${(0.12 * sv).toFixed(3)})`);
      pool.addColorStop(1.0, "rgba(0,0,0,0)");
      ctx.fillStyle = pool;
      ctx.beginPath();
      ctx.ellipse(sx + 6, 616, 118, 42, 0, 0, Math.PI * 2);
      ctx.fill();

      // Crisp luminaire bulb core + optical lens bokeh halo
      ctx.filter = "blur(3px)";
      const core = ctx.createRadialGradient(sx, sy, 1.5, sx, sy, 38);
      core.addColorStop(0.0, `rgba(255, 254, 240, ${Math.min(1.0, 1.0 * sv).toFixed(3)})`);
      core.addColorStop(0.24, `rgba(255, 228, 162, ${(0.88 * sv).toFixed(3)})`);
      core.addColorStop(0.55, `rgba(255, 184, 92, ${(0.30 * sv).toFixed(3)})`);
      core.addColorStop(1.0, "rgba(0,0,0,0)");
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(sx, sy, 38, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 4) Traffic Signal (`SL_TRAF`): compact authentic amber signal lamp
    const slTraf = this.data.street_lights.find((s) => s.id === "SL_TRAF");
    if (slTraf && extStates["SL_TRAF"]) {
      const [tx, ty] = slTraf.pos;
      const tv = Math.min(1.0, Math.max(0.32, nightVisibility) * streetGlowScale);
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.filter = "blur(2.5px)";
      const tg = ctx.createRadialGradient(tx, ty, 1.0, tx, ty, 20);
      tg.addColorStop(0.0, `rgba(255, 232, 130, ${(0.96 * tv).toFixed(3)})`);
      tg.addColorStop(0.35, `rgba(255, 155, 32, ${(0.55 * tv).toFixed(3)})`);
      tg.addColorStop(1.0, "rgba(0,0,0,0)");
      ctx.fillStyle = tg;
      ctx.beginPath();
      ctx.arc(tx, ty, 20, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    this.texture.needsUpdate = true;
  }
}

// ============================================================================
// Helper: Exact Frustum-Matched Plane Size at World Depth Z
// ============================================================================
function planeSizeAtZ(z) {
  const dist = CAM_Z - z;
  const h = 2.0 * dist * CAM_TAN;
  const w = h * ASPECT;
  return [w, h];
}

// ============================================================================
// Robust Error Formatting, Diagnostics & Never-Black-Screen Overlay
// ============================================================================
const diagnostics = {
  requestedBackend: "auto",
  activeBackend: "none",
  webgpuAttempted: false,
  webgpuReason: null,
  webgl2Probe: null,
  attempts: [],
  runtimeFallbacks: [],
};

function formatError(err) {
  if (err === null || err === undefined) {
    const label = `Unknown error (${String(err)})`;
    return { name: "UnknownError", summary: label, detail: label };
  }
  if (typeof err === "string") {
    const msg = err.trim() || "Unknown empty error string";
    return { name: "Error", summary: msg, detail: msg };
  }
  // DOM Event / ErrorEvent (e.g. THREE.TextureLoader / HTMLImageElement onerror)
  if (
    (typeof Event !== "undefined" && err instanceof Event) ||
    (typeof err === "object" && typeof err.type === "string" && "target" in err && !("stack" in err))
  ) {
    const target = err.target || err.srcElement || null;
    const tag = target && target.tagName ? `<${String(target.tagName).toLowerCase()}>` : "";
    const src = (target && (target.currentSrc || target.src || target.href)) || "";
    const evMsg = typeof err.message === "string" && err.message.trim() ? err.message.trim() : "";
    const summary = evMsg
      ? `${err.constructor?.name || "Event"} (${err.type}): ${evMsg}`
      : src
        ? `Resource load failed (${err.type}) for ${tag ? tag + " " : ""}${src}`
        : `DOM ${err.constructor?.name || "Event"} (type="${err.type}")`;
    const parts = [summary];
    if (err.filename) parts.push(`File: ${err.filename}:${err.lineno || 0}:${err.colno || 0}`);
    if (err.error) parts.push(`Inner: ${formatError(err.error).detail}`);
    return { name: err.constructor?.name || "Event", summary, detail: parts.join("\n") };
  }
  if (err instanceof Error || (typeof err === "object" && ("message" in err || "stack" in err || "name" in err))) {
    const name =
      (typeof err.name === "string" && err.name.trim()) ||
      (err.constructor && err.constructor.name && err.constructor.name !== "Object" ? err.constructor.name : "Error");
    const rawMsg = typeof err.message === "string" && err.message.trim() ? err.message.trim() : "";
    const extraType = typeof err.type === "string" && err.type ? `[${err.type}] ` : "";
    const extraApi = typeof err.api === "string" && err.api ? `${err.api} ` : "";
    const extraReason = typeof err.reason === "string" && err.reason ? ` (reason: ${err.reason})` : "";
    const hasNamePrefix = rawMsg.startsWith(`${name}:`) || rawMsg.startsWith(`${extraApi}${extraType}${name}:`);
    let summary = rawMsg
      ? hasNamePrefix
        ? `${rawMsg}${extraReason}`
        : `${extraApi}${extraType}${name}: ${rawMsg}${extraReason}`
      : `${extraApi}${extraType}${name}${extraReason}`;
    if (summary === "Error" || summary === "Object") {
      try {
        summary = `${name}: ${JSON.stringify(err)}`;
      } catch {
        summary = String(err);
      }
    }
    const detailLines = [];
    if (typeof err.stack === "string" && err.stack.trim()) {
      detailLines.push(err.stack.trim());
    } else {
      detailLines.push(summary);
    }
    if (err.cause) {
      detailLines.push(`Caused by: ${formatError(err.cause).detail}`);
    }
    return { name, summary, detail: detailLines.join("\n") };
  }
  let text = "";
  try {
    text = typeof err === "object" ? JSON.stringify(err) : String(err);
  } catch {
    text = String(err);
  }
  if (!text || text === "{}" || text === "[object Object]") {
    text = Object.prototype.toString.call(err);
  }
  return { name: typeof err, summary: text, detail: text };
}

function setLoadingStatus(text) {
  if (fatalErrorShown) return;
  const loadingText = document.getElementById("loading-text");
  const badge = document.getElementById("backend-badge");
  if (loadingText) loadingText.textContent = text;
  if (badge) {
    badge.classList.remove("error", "fallback");
    badge.textContent = text;
  }
}

function hideLoadingOverlay() {
  const overlay = document.getElementById("loading-overlay");
  if (overlay) overlay.classList.add("hidden");
}

function updateBackendBadge(isWebGPU) {
  const badge = document.getElementById("backend-badge");
  if (!badge) return;
  badge.classList.remove("error");
  badge.classList.toggle("fallback", !isWebGPU);
  badge.textContent = isWebGPU ? "Three.js WebGPU" : "Three.js WebGL2 Fallback";
}

let fatalErrorShown = false;
function showFatalError(err, title = "シーンを描画できませんでした (Rendering Error)") {
  fatalErrorShown = true;
  const formatted = formatError(err);
  console.error("[JazzBar Fatal]", formatted.summary, err);

  hideLoadingOverlay();

  const badge = document.getElementById("backend-badge");
  if (badge) {
    badge.classList.remove("fallback");
    badge.classList.add("error");
    const prefixed = /^([A-Za-z]*Error|DOMException|Event)\b/.test(formatted.summary)
      ? formatted.summary
      : `Error: ${formatted.summary}`;
    const shortMsg = prefixed.length > 92 ? prefixed.slice(0, 89) + "…" : prefixed;
    badge.textContent = shortMsg;
  }

  const overlay = document.getElementById("error-overlay");
  const titleEl = document.getElementById("error-title");
  const summaryEl = document.getElementById("error-summary");
  const detailsEl = document.getElementById("error-details");
  const retryWebGLBtn = document.getElementById("retry-webgl2-btn");
  const reloadBtn = document.getElementById("reload-page-btn");

  if (titleEl) titleEl.textContent = title;
  if (summaryEl) summaryEl.textContent = formatted.summary;

  if (detailsEl) {
    const diagLines = [
      formatted.detail,
      "",
      "--- Environment & Backend Diagnostics ---",
      `Requested backend: ${diagnostics.requestedBackend}`,
      `Active backend: ${diagnostics.activeBackend}`,
      `navigator.gpu present: ${typeof navigator !== "undefined" && !!navigator.gpu}`,
      diagnostics.webgpuReason ? `WebGPU status: ${diagnostics.webgpuReason}` : null,
      diagnostics.webgl2Probe ? `WebGL2 probe: ${JSON.stringify(diagnostics.webgl2Probe)}` : null,
      diagnostics.attempts.length ? `Attempts:\n  - ${diagnostics.attempts.join("\n  - ")}` : null,
      diagnostics.runtimeFallbacks.length ? `Runtime fallbacks:\n  - ${diagnostics.runtimeFallbacks.join("\n  - ")}` : null,
      `URL: ${window.location.href}`,
      `UserAgent: ${navigator.userAgent}`,
    ].filter(Boolean);
    detailsEl.textContent = diagLines.join("\n");
  }

  if (retryWebGLBtn) {
    if (diagnostics.requestedBackend === "webgl2") {
      retryWebGLBtn.textContent = "通常モードで再試行";
      retryWebGLBtn.onclick = () => {
        const u = new URL(window.location.href);
        u.searchParams.delete("backend");
        window.location.href = u.toString();
      };
    } else {
      retryWebGLBtn.textContent = "WebGL2 モードで再試行";
      retryWebGLBtn.onclick = () => {
        const u = new URL(window.location.href);
        u.searchParams.set("backend", "webgl2");
        window.location.href = u.toString();
      };
    }
  }
  if (reloadBtn) {
    reloadBtn.onclick = () => window.location.reload();
  }
  if (overlay) overlay.classList.remove("hidden");
}

window.addEventListener("error", (ev) => {
  if (!window.__JAZZBAR_READY__ && !fatalErrorShown) {
    showFatalError(ev.error || ev, "初期化中にエラーが発生しました (Startup Error)");
  }
});
window.addEventListener("unhandledrejection", (ev) => {
  if (!window.__JAZZBAR_READY__ && !fatalErrorShown) {
    showFatalError(ev.reason, "非同期処理中にエラーが発生しました (Unhandled Rejection)");
  }
});

// ============================================================================
// Safe Asset Loaders (JSON + Textures with HTTP Status & Fallback Paths)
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

function loadTextureSingle(loader, url, isColor = true) {
  return new Promise((resolve, reject) => {
    loader.load(
      url,
      (t) => {
        t.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        t.minFilter = THREE.LinearFilter;
        t.magFilter = THREE.LinearFilter;
        t.generateMipmaps = false;
        t.wrapS = THREE.ClampToEdgeWrapping;
        t.wrapT = THREE.ClampToEdgeWrapping;
        resolve(t);
      },
      undefined,
      async (errEvent) => {
        const evInfo = formatError(errEvent).summary;
        const httpInfo = await diagnoseHttpStatus(url);
        reject(new Error(`Failed to load texture "${url}" (${httpInfo}; ${evInfo})`));
      }
    );
  });
}

async function loadTextureWithFallback(loader, urls, isColor = true) {
  const list = Array.isArray(urls) ? urls : [urls];
  const errors = [];
  for (let i = 0; i < list.length; i++) {
    try {
      return await loadTextureSingle(loader, list[i], isColor);
    } catch (e) {
      const msg = e instanceof Error && e.message ? e.message : formatError(e).summary;
      errors.push(msg);
      if (i + 1 < list.length) {
        console.warn(`[JazzBar] Texture "${list[i]}" failed (${msg}); trying fallback "${list[i + 1]}"`);
      }
    }
  }
  throw new Error(errors.join(" | "));
}

// ============================================================================
// WebGPU -> WebGL2 Probing, Canvas Swap & Renderer Bootstrap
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
    { antialias: true, alpha: false, depth: true, stencil: false, powerPreference: "high-performance" },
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
    } catch (e) {
      // Try next attribute set
    }
  }
  return {
    ok: false,
    reason: "canvas.getContext('webgl2') returned null (WebGL2 is disabled or unsupported in this browser/GPU environment)",
  };
}

function getRequestedBackend() {
  const q = new URLSearchParams(window.location.search);
  const b = (q.get("backend") || "auto").toLowerCase();
  if (b === "webgl2" || b === "webgl") return "webgl2";
  if (b === "webgpu") return "webgpu";
  return "auto";
}

// ============================================================================
// Main Application Bootstrap
// ============================================================================
async function main() {
  let canvas = document.getElementById("gl-canvas");
  const requestedBackend = getRequestedBackend();
  diagnostics.requestedBackend = requestedBackend;

  // Replacement helper: once a <canvas> obtains a 'webgpu' context, browser spec forbids
  // getting a 'webgl2' context from the same <canvas> instance -> swap in a clean <canvas>.
  const canvasListeners = [];
  function bindCanvasListener(type, fn) {
    canvasListeners.push([type, fn]);
    canvas.addEventListener(type, fn);
  }
  function replaceCanvas() {
    const fresh = document.createElement("canvas");
    fresh.id = "gl-canvas";
    canvas.replaceWith(fresh);
    canvas = fresh;
    for (const [type, fn] of canvasListeners) {
      canvas.addEventListener(type, fn);
    }
    return canvas;
  }

  async function initRenderer(preferWebGPU) {
    let webgpuErrMsg = null;

    if (preferWebGPU) {
      diagnostics.webgpuAttempted = true;
      setLoadingStatus("Initializing WebGPU…");
      const probe = await probeWebGPU(4000);
      if (!probe.ok) {
        webgpuErrMsg = probe.reason;
        diagnostics.webgpuReason = probe.reason;
        diagnostics.attempts.push(`WebGPU skipped: ${probe.reason}`);
        console.warn(`[JazzBar] ${probe.reason}. Falling back to WebGL2.`);
      } else {
        let gpuRenderer = null;
        try {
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
          diagnostics.attempts.push(usedWebGPU ? "WebGPU init succeeded" : "WebGPURenderer auto-fell back to WebGL2");
          return { renderer: gpuRenderer, isWebGPU: usedWebGPU };
        } catch (e) {
          webgpuErrMsg = formatError(e).summary;
          diagnostics.webgpuReason = webgpuErrMsg;
          diagnostics.attempts.push(`WebGPU init failed: ${webgpuErrMsg}`);
          console.warn(`[JazzBar] WebGPU initialization failed (${webgpuErrMsg}); switching to WebGL2 fallback.`);
          try {
            gpuRenderer?.dispose();
          } catch {}
          replaceCanvas();
        }
      }
    } else {
      diagnostics.attempts.push("WebGPU bypassed (WebGL2 mode requested)");
    }

    // Explicit WebGL2 fallback path
    setLoadingStatus("Initializing WebGL2 fallback…");
    const glProbe = probeWebGL2();
    diagnostics.webgl2Probe = glProbe;
    if (!glProbe.ok) {
      diagnostics.attempts.push(`WebGL2 probe failed: ${glProbe.reason}`);
      const parts = [];
      if (webgpuErrMsg) parts.push(`WebGPU: ${webgpuErrMsg}`);
      parts.push(`WebGL2: ${glProbe.reason}`);
      throw new Error(`No compatible GPU rendering backend is available. ${parts.join(" | ")}`);
    }

    const aaCandidates = glProbe.antialias ? [true, false] : [false];
    let lastGlErr = null;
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
          powerPreference: "high-performance",
        });
        glRenderer.outputColorSpace = THREE.SRGBColorSpace;
        glRenderer.toneMapping = THREE.NoToneMapping;
        await withTimeout(glRenderer.init(), 8000, "WebGL2 WebGPURenderer.init");
        diagnostics.activeBackend = "webgl2";
        diagnostics.attempts.push(`WebGL2 init succeeded (antialias=${useAA}, renderer=${glProbe.renderer || "unknown"})`);
        return { renderer: glRenderer, isWebGPU: false };
      } catch (e) {
        lastGlErr = e;
        diagnostics.attempts.push(`WebGL2 init failed (antialias=${useAA}): ${formatError(e).summary}`);
        try {
          glRenderer?.dispose();
        } catch {}
      }
    }
    const parts = [];
    if (webgpuErrMsg) parts.push(`WebGPU failed: ${webgpuErrMsg}`);
    parts.push(`WebGL2 failed: ${formatError(lastGlErr).summary}`);
    throw new Error(parts.join(" | "));
  }

  setLoadingStatus("Loading scene config…");

  // Load configs in parallel (with HTTP status validation)
  const [sceneCfg, extData] = await Promise.all([
    fetchJson("./assets/scene_config.json"),
    fetchJson("./assets/exterior_windows.json"),
  ]);
  state.extData = extData;

  // Initialize exterior light defaults (off at midday unless user clicks or switches to night)
  for (const w of extData.windows) state.extStates[w.id] = !!w.on;
  for (const sl of extData.street_lights) state.extStates[sl.id] = !!sl.on;

  // Apply URL query overrides before first render (for reproducible screenshots & testing)
  applyQueryParams();

  // Initialize Three.js WebGPURenderer with clean WebGPU -> WebGL2 fallback
  let { renderer, isWebGPU } = await initRenderer(requestedBackend !== "webgl2");
  updateBackendBadge(isWebGPU);

  // Setup PerspectiveCamera & 5-Layer Structural Scene Graph
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(CAM_FOV_DEG, ASPECT, 0.1, 50.0);
  camera.position.set(0, 0, CAM_Z);
  camera.lookAt(0, 0, 0);

  function resize() {
    if (!renderer) return;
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
  window.addEventListener("resize", resize);

  // Load all textures cleanly with explicit ColorSpace, progress reporting, and real error causes!
  const loader = new THREE.TextureLoader();
  const TOTAL_TEXTURES = 15;
  let loadedTextures = 0;
  setLoadingStatus(`Loading textures (0/${TOTAL_TEXTURES})…`);
  const loadTex = async (urlOrList, isColor = true) => {
    const tex = await loadTextureWithFallback(loader, urlOrList, isColor);
    loadedTextures++;
    setLoadingStatus(`Loading textures (${loadedTextures}/${TOTAL_TEXTURES})…`);
    return tex;
  };

  const [
    texOrig,
    texIntAlpha,
    texExtClean,
    texDepthMasks,
    texNormal,
    texGlassRefl,
    texLightL,
    texLightC,
    texLightR,
    texLightG,
    texLightBounce,
    texLightDay,
    texRecDisc,
    texRecSpec,
    texRecMasks,
  ] = await Promise.all([
    loadTex(["./assets/sunny_original.jpg", "./sunny_original.jpg"], true),
    loadTex("./assets/interior_alpha.png", false),
    loadTex("./assets/exterior_clean.jpg", true),
    loadTex("./assets/depth_masks.png", false),
    loadTex("./assets/normal.png", false),
    loadTex("./assets/window_glass_refl.png", true),
    loadTex("./assets/light_left.png", true),
    loadTex("./assets/light_center.png", true),
    loadTex("./assets/light_right.png", true),
    loadTex("./assets/light_globe.png", true),
    loadTex("./assets/light_bounce.png", true),
    loadTex("./assets/light_daylight.png", true),
    loadTex("./assets/record_disc.png", true),
    loadTex("./assets/record_specular.png", true),
    loadTex("./assets/record_masks.png", false),
  ]);

  const allLoadedTextures = [
    texOrig,
    texIntAlpha,
    texExtClean,
    texDepthMasks,
    texNormal,
    texGlassRefl,
    texLightL,
    texLightC,
    texLightR,
    texLightG,
    texLightBounce,
    texLightDay,
    texRecDisc,
    texRecSpec,
    texRecMasks,
  ];

  updateBackendBadge(isWebGPU);

  const extWinRenderer = new ExteriorWindowRenderer(extData);

  // ============================================================================
  // Shared Real-Time Uniforms
  // ============================================================================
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

  // Weather uniforms
  const uRainAmount = uniform(0.0);
  const uSnowAmount = uniform(0.0);

  // Interior light uniforms (k_i in [0..1.35], default 1.0)
  const uKL = uniform(1.0);
  const uKC = uniform(1.0);
  const uKR = uniform(1.0);
  const uKG = uniform(1.0);
  const uKBounce = uniform(1.0);
  const uDayLevel = uniform(1.0);
  const uDayTint = uniform(new THREE.Color(1.0, 1.0, 1.0));
  const uExtEmitBoost = uniform(0.0);
  const uStreetLampOn = uniform(1.0);

  // Record player 3D homography uniforms
  const Hinv = sceneCfg.turntable.Hinv;
  const uHinvRow0 = uniform(new THREE.Vector3(Hinv[0][0], Hinv[0][1], Hinv[0][2]));
  const uHinvRow1 = uniform(new THREE.Vector3(Hinv[1][0], Hinv[1][1], Hinv[1][2]));
  const uHinvRow2 = uniform(new THREE.Vector3(Hinv[2][0], Hinv[2][1], Hinv[2][2]));
  const uRecAngle = uniform(0.0);
  const uRecSpeed = uniform(0.0);

  // ============================================================================
  // Procedural Hash & Smooth Noise Helpers in TSL
  // ============================================================================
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

  // ============================================================================
  // LAYER 0 (Z = -10.0, renderOrder = 0): Dynamic Exterior Sky & Moving Sun Dome
  // ============================================================================
  const [w0, h0] = planeSizeAtZ(-10.0);
  const matSky = new THREE.MeshBasicNodeMaterial({ depthWrite: false, depthTest: true });
  matSky.colorNode = Fn(() => {
    const p = uv();
    // Window sky sits in top-left corner (p.y in [0.80, 1.0], p.x in [0.0, 0.16])
    const skyY = clamp(p.y.sub(0.76).div(0.24), 0.0, 1.0);
    // Rayleigh-style horizon-to-zenith gradient
    const skyCol = mix(uSkyHorizon, uSkyZenith, pow(skyY, float(0.62))).toVar();

    // Moving sun Mie glow + bright solar disc
    const aspectVec = vec2(p.x.sub(uSunUv.x).mul(ASPECT), p.y.sub(uSunUv.y));
    const sunDist = length(aspectVec);
    const mieGlow = exp(sunDist.mul(-7.5)).mul(0.85).add(exp(sunDist.mul(-28.0)).mul(1.8));
    const sunDisc = smoothstep(0.032, 0.008, sunDist).mul(2.4);
    const sunVisible = float(1.0).sub(uOvercast.mul(0.85)).mul(float(1.0).sub(uNightness));
    skyCol.addAssign(uSunCol.mul(mieGlow.add(sunDisc)).mul(sunVisible));

    // Procedural drifting clouds (soft cirrus in clear sky, dense layered storm clouds in rain/snow)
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

    // Twinkling stars at deep night (when clear)
    const starGrid = floor(p.mul(vec2(540.0, 300.0)));
    const starRnd = hash21(starGrid);
    const twinkle = float(0.6).add(float(0.4).mul(sin(uTime.mul(2.5).add(starRnd.mul(90.0)))));
    const isStar = smoothstep(0.992, 0.9995, starRnd).mul(twinkle).mul(skyY);
    skyCol.addAssign(vec3(0.85, 0.90, 1.0).mul(isStar).mul(uNightness).mul(float(1.0).sub(uOvercast)));

    // Exact match to sunny_original.jpg sky when at original midday & clear!
    const origSky = texture(texExtClean, p).rgb;
    return mix(origSky, skyCol, uRelightBlend);
  })();
  const meshSky = new THREE.Mesh(new THREE.PlaneGeometry(w0, h0), matSky);
  meshSky.position.z = -10.0;
  meshSky.renderOrder = 0;
  scene.add(meshSky);

  // ============================================================================
  // LAYER 1 (Z = -8.0, renderOrder = 1): Exterior Buildings + Sun Relighting + Individual Windows
  // ============================================================================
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
    const extDepth = dm.g; // 0=sky, 0.15..1.0=far bldg .. near bldg/pole/street
    const skyAlpha = dm.b;

    // Camera-space normal (already X-corrected in build_assets.py)
    const N = normalize(texture(texNormal, p).rgb.mul(2.0).sub(1.0));

    // 10-step depth-map contact shadow raymarch toward moving sun direction (inspired by ORIGINAL_POST.md!)
    const shadowVis = float(1.0).toVar();
    const stepDir = vec2(uSunDir.x.div(ASPECT), uSunDir.y).mul(0.0045);
    Loop(10, ({ i }) => {
      const fi = float(i).add(1.0);
      const sp = clamp(p.add(stepDir.mul(fi)), vec2(0.001), vec2(0.28, 0.999));
      const sDepth = texture(texDepthMasks, sp).g;
      // If sampled pixel along sun ray is closer to camera (larger extDepth) by threshold -> casts shadow!
      const occ = smoothstep(0.035, 0.14, sDepth.sub(extDepth).sub(fi.mul(0.004)));
      shadowVis.mulAssign(float(1.0).sub(occ.mul(0.18)));
    });

    // Original midday irradiance estimate vs new Time-of-Day irradiance
    const ndlOrig = max(dot(N, uOrigSunDir), 0.0);
    const irrOrig = vec3(0.45, 0.48, 0.53).add(vec3(0.95, 0.92, 0.88).mul(ndlOrig));

    const hemi = float(0.65).add(float(0.35).mul(N.y));
    const ndlNew = max(dot(N, uSunDir), 0.0);
    const irrNew = uExtAmb.mul(hemi).add(uSunCol.mul(ndlNew).mul(shadowVis));

    // Normalized relighting ratio (guaranteed = 1.0 when uRelightBlend == 0 -> original Day!)
    const ratio = clamp(irrNew.div(max(irrOrig, vec3(0.22))), vec3(0.015), vec3(2.4));
    const relit = baseRgb.mul(mix(vec3(1.0), ratio, uRelightBlend)).toVar();

    // Subtle rain-wet street & brick sheen when raining!
    const isStreet = smoothstep(0.65, 0.85, N.y).mul(smoothstep(0.66, 0.56, p.y));
    relit.mulAssign(float(1.0).sub(uRainAmount.mul(0.24).mul(float(0.35).add(isStreet.mul(0.65)))));
    // Subtle snow-frosted cool ambient lift on horizontal surfaces during snow
    const snowLedge = smoothstep(0.55, 0.88, N.y).mul(uSnowAmount).mul(0.14);
    relit.addAssign(mix(uSkyHorizon, vec3(0.75, 0.82, 0.92), 0.5).mul(snowLedge).mul(float(0.22).add(float(0.78).mul(float(1.0).sub(uNightness)))));

    // Individual Exterior Building Windows + Street Lamp + Traffic Signal (CanvasTexture covering 0..768px)
    const uPx = p.x.mul(2720.0);
    const vPx = float(1.0).sub(p.y).mul(1530.0);
    const inExtCanvas = smoothstep(768.0, 760.0, uPx).mul(smoothstep(768.0, 760.0, vPx));
    const eUv = vec2(clamp(uPx.div(768.0), 0.0, 1.0), clamp(float(1.0).sub(vPx.div(768.0)), 0.0, 1.0));
    const extEmit = texture(extWinRenderer.texture, eUv).rgb.mul(inExtCanvas);

    // Depth-aware pole occlusion for middle building windows behind the closer white lamppost (x in 186..204, y > 305)
    const inPoleBand = smoothstep(182.0, 190.0, uPx).mul(smoothstep(206.0, 198.0, uPx)).mul(smoothstep(300.0, 315.0, vPx));
    const isPole = inPoleBand.mul(smoothstep(0.55, 0.72, extDepth));
    const emitOccluded = extEmit.mul(float(1.0).sub(isPole.mul(0.72)));

    // Additive warm window & streetlamp illumination (scales cleanly with uExtEmitBoost)
    relit.addAssign(emitOccluded.mul(uExtEmitBoost));

    // Rain wet-street vertical specular reflection of streetlight & ground shopfronts!
    const reflUv = vec2(eUv.x, clamp(eUv.y.add(0.14), 0.0, 1.0));
    const wetRefl = texture(extWinRenderer.texture, reflUv).rgb.mul(isStreet).mul(uRainAmount).mul(inExtCanvas);
    relit.addAssign(wetRefl.mul(uExtEmitBoost).mul(0.55));

    // Also keep slight subtle sky-edge blend clean
    return relit.mul(float(1.0).sub(skyAlpha).add(skyAlpha.mul(0.0)));
  })();

  matBuildings.opacityNode = Fn(() => {
    const dm = texture(texDepthMasks, uv());
    // Pure open sky is transparent so Layer 0 sky shows behind the buildings!
    return clamp(float(1.0).sub(dm.b), 0.0, 1.0);
  })();

  const meshBuildings = new THREE.Mesh(new THREE.PlaneGeometry(w1, h1), matBuildings);
  meshBuildings.position.z = -8.0;
  meshBuildings.renderOrder = 1;
  scene.add(meshBuildings);

  // ============================================================================
  // LAYER 2a (Z = -6.0, renderOrder = 2): 3D Exterior Atmospheric Depth Fog
  // ============================================================================
  const [w2a, h2a] = planeSizeAtZ(-6.0);
  const matFog = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
  });

  const fogColorNode = Fn(() => {
    const p = uv();
    const uPx = p.x.mul(2720.0);
    const vPx = float(1.0).sub(p.y).mul(1530.0);
    const eUv = vec2(clamp(uPx.div(768.0), 0.0, 1.0), clamp(float(1.0).sub(vPx.div(768.0)), 0.0, 1.0));
    const emitScatter = texture(extWinRenderer.texture, eUv).rgb.mul(uExtEmitBoost).mul(0.10);
    const baseFog = mix(uSkyHorizon, uExtAmb.mul(1.6), 0.52);
    return baseFog.add(emitScatter);
  });
  matFog.colorNode = fogColorNode();
  matFog.opacityNode = Fn(() => {
    const p = uv();
    const dm = texture(texDepthMasks, p);
    const distFactor = float(1.0).sub(dm.g); // 1.0 at far sky/buildings, ~0.2 at near building
    const weatherFog = max(uRainAmount.mul(0.28), uSnowAmount.mul(0.34));
    const duskMist = uGolden.mul(0.06).add(uNightness.mul(0.05));
    const inWin = smoothstep(0.32, 0.27, p.x).mul(smoothstep(0.50, 0.56, p.y));
    return clamp(distFactor.mul(weatherFog.add(duskMist)).mul(inWin), 0.0, 0.62);
  })();

  const meshFog = new THREE.Mesh(new THREE.PlaneGeometry(w2a, h2a), matFog);
  meshFog.position.z = -6.0;
  meshFog.renderOrder = 2;
  scene.add(meshFog);

  // ============================================================================
  // LAYER 2b (Z = -4.5, renderOrder = 2): 3D Multi-Depth 8-Layer Exterior Rain
  // ============================================================================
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
    const extDepth = dm.g; // higher = closer building
    const inWin = smoothstep(0.30, 0.26, p.x).mul(smoothstep(0.52, 0.56, p.y));

    // Streetlight screen UV (132/2720, 1 - 297/1530) for Henyey-Greenstein backlit rain scatter!
    const slUv = vec2(132.0 / 2720.0, 1.0 - 297.0 / 1530.0);
    const slDist = length(vec2(p.x.sub(slUv.x).mul(ASPECT), p.y.sub(slUv.y)));
    const slScatter = exp(slDist.mul(-10.5)).mul(uStreetLampOn).mul(uExtEmitBoost).mul(2.4);

    // Local lit building window glow illuminating nearby rain streaks
    const uPx = p.x.mul(2720.0);
    const vPx = float(1.0).sub(p.y).mul(1530.0);
    const eUv = vec2(clamp(uPx.div(768.0), 0.0, 1.0), clamp(float(1.0).sub(vPx.div(768.0)), 0.0, 1.0));
    const winScatter = texture(extWinRenderer.texture, eUv).rgb.mul(uExtEmitBoost).mul(0.85);

    const acc = vec3(0.0).toVar();

    // 8 true depth-stratified parallax planes in 3D space outside the window (near 2m -> far 16m!)
    Loop(8, ({ i }) => {
      const fi = float(i);
      const depthFrac = fi.div(7.0); // 0 = nearest outside glass, 1 = farthest down the street
      const zMeters = float(2.0).add(depthFrac.mul(14.0));
      const perspScale = float(1.0).div(zMeters.mul(0.28)); // perspective scale shrinks with distance

      // Depth occlusion against exterior buildings: far rain planes fade behind nearer buildings!
      const planeClose = float(1.0).sub(depthFrac.mul(0.88)); // 1.0 near glass .. 0.12 far
      const notBehindBldg = smoothstep(extDepth.sub(0.12), extDepth.add(0.08), planeClose);

      // Wind slant + perspective-scaled falling speed (Nyquist-safe cellCols so every streak is silky AA!)
      const slant = float(0.10).add(depthFrac.mul(0.03));
      const fallSpeed = float(2.6).div(float(0.55).add(depthFrac.mul(1.65)));
      const cellCols = float(38.0).add(depthFrac.mul(105.0));
      const cellRows = float(3.4).add(depthFrac.mul(10.5));

      const sp = vec2(
        p.x.add(p.y.mul(slant)).mul(cellCols).add(fi.mul(37.13)),
        p.y.mul(cellRows).add(uTime.mul(fallSpeed)).add(fi.mul(19.7))
      );
      const cellId = floor(sp);
      const f = fract(sp);
      const rnd = hash21(cellId.add(vec2(fi.mul(13.7), fi.mul(29.3))));
      const rnd2 = hash21(cellId.add(vec2(71.3, fi.mul(11.1))));

      // Raindrop horizontal jitter & anti-aliased optical bokeh width (guaranteed >= 1.5px wide, zero dashing!)
      const xPos = float(0.20).add(rnd.mul(0.60));
      const dofWidth = mix(float(0.125), float(0.075), smoothstep(0.0, 0.35, depthFrac))
        .add(smoothstep(0.45, 1.0, depthFrac).mul(0.085));
      const dx = abs(f.x.sub(xPos));
      const streakX = pow(smoothstep(dofWidth, float(0.0), dx), float(1.35));

      // Shutter-speed vertical motion streak (~1/50s exposure tail tapering nicely!)
      const streakLen = float(0.34).add(rnd2.mul(0.50));
      const yHead = float(0.10).add(rnd2.mul(0.18));
      const yLocal = f.y.sub(yHead).div(streakLen);
      const streakY = smoothstep(0.0, 0.16, yLocal).mul(smoothstep(1.0, 0.22, yLocal));

      // Density gate controlled by weather intensity
      const activeDrop = smoothstep(float(0.80).sub(rainOn.mul(0.54)), float(0.92).sub(rainOn.mul(0.42)), rnd);

      // Perspective brightness & Henyey-Greenstein lighting (inspired by original_post_video.mp4:
      // subtle & dark in unlit night shadow, vividly backlit near the streetlamp & glowing building windows!)
      const layerAlpha = streakX.mul(streakY).mul(activeDrop).mul(notBehindBldg)
        .mul(mix(float(0.46), float(0.18), depthFrac)).mul(clamp(perspScale, 0.28, 1.15));

      const baseRainCol = mix(uSkyHorizon.mul(0.85), vec3(0.44, 0.56, 0.74), 0.42)
        .mul(float(0.085).add(float(0.85).mul(float(1.0).sub(uNightness))))
        .add(uSunCol.mul(0.28))
        .add(vec3(1.0, 0.78, 0.48).mul(slScatter).mul(float(0.70).add(depthFrac.mul(0.75))))
        .add(winScatter.mul(0.78));

      acc.addAssign(baseRainCol.mul(layerAlpha));
    });

    return acc.mul(rainOn).mul(inWin).mul(1.18);
  })();

  const meshRain = new THREE.Mesh(new THREE.PlaneGeometry(w2b, h2b), matRain);
  meshRain.position.z = -4.5;
  meshRain.renderOrder = 2;
  scene.add(meshRain);

  // ============================================================================
  // LAYER 2c (Z = -7.4 .. -1.6, renderOrder = 2): TRUE 3D INSTANCED SOFT BOKEH SNOW!
  // 950 real 3D snowflakes falling through the physical exterior frustum behind the glass!
  // Guaranteed circular smooth bokeh discs (NEVER square tiles) & structurally behind Layer 4!
  // ============================================================================
  const SNOW_COUNT = 950;
  const snowGeo = new THREE.PlaneGeometry(1, 1);

  // Per-instance 3D trajectory seeds:
  // aSnowPos0: (xNorm [0..1 across window], y0 [0..1], zDepth [-7.4 .. -1.6], baseRadius)
  // aSnowMotion: (fallSpeed, swayAmp, swayFreq, phase)
  const aPos0 = new Float32Array(SNOW_COUNT * 4);
  const aMotion = new Float32Array(SNOW_COUNT * 4);
  // Deterministic PRNG so screenshots are crisp & reproducible
  let seedVal = 20261211;
  const nextRand = () => {
    seedVal = (seedVal * 1664525 + 1013904223) >>> 0;
    return seedVal / 4294967296;
  };

  const dummy = new THREE.Object3D();
  for (let i = 0; i < SNOW_COUNT; i++) {
    // Stratify Z depth smoothly from just outside the window (-1.65) out to the far buildings (-7.4)!
    // Bias slightly more flakes in mid-to-far space so the 3D exterior volume feels deep & atmospheric!
    const uZ = Math.pow(nextRand(), 0.75);
    const zWorld = THREE.MathUtils.lerp(-1.7, -7.4, uZ);

    // Compute exact 3D world bounds corresponding to the exterior window opening at this flake's Z depth!
    const [zw, zh] = planeSizeAtZ(zWorld);
    // Window spans screen UV x in [-0.02, 0.30], y in [0.52, 1.03] -> NDC x in [-1.04, -0.40], y in [0.04, 1.06]
    const sx = THREE.MathUtils.lerp(-0.52 * zw, -0.18 * zw, nextRand());
    const syMin = 0.02 * zh;
    const syMax = 0.54 * zh;
    const sy0 = THREE.MathUtils.lerp(syMin, syMax, nextRand());

    // Physical snowflake radius in 3D meters: distinct near defocused bokeh orbs vs tiny distant flakes!
    const size3d = THREE.MathUtils.lerp(0.015, 0.044, nextRand()) * THREE.MathUtils.lerp(1.55, 0.80, uZ);

    aPos0[i * 4 + 0] = sx;
    aPos0[i * 4 + 1] = sy0;
    aPos0[i * 4 + 2] = zWorld;
    aPos0[i * 4 + 3] = size3d;

    // Gentle realistic gravity + 3D swirling wind
    aMotion[i * 4 + 0] = THREE.MathUtils.lerp(0.22, 0.46, nextRand()) * (1.0 + uZ * 0.45); // fall speed
    aMotion[i * 4 + 1] = THREE.MathUtils.lerp(0.04, 0.14, nextRand()) * (1.0 + uZ * 0.6); // horizontal wind sway
    aMotion[i * 4 + 2] = THREE.MathUtils.lerp(0.6, 1.8, nextRand()); // sway freq
    aMotion[i * 4 + 3] = nextRand() * Math.PI * 2.0; // phase
  }

  snowGeo.setAttribute("aSnowPos0", new THREE.InstancedBufferAttribute(aPos0, 4));
  snowGeo.setAttribute("aSnowMotion", new THREE.InstancedBufferAttribute(aMotion, 4));

  const matSnow = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending,
  });

  // Animate each flake cleanly on the GPU in TRUE 3D world space!
  matSnow.positionNode = Fn(() => {
    const p0 = attribute("aSnowPos0", "vec4");
    const mot = attribute("aSnowMotion", "vec4");
    const zW = p0.z;
    const dist = float(CAM_Z).sub(zW);
    const zh = dist.mul(2.0 * CAM_TAN);
    const zw = zh.mul(ASPECT);

    // Looping vertical fall inside this Z-slice's window height [0.00*zh .. 0.56*zh]
    const ySpan = zh.mul(0.56);
    const yNorm = fract(p0.y.sub(uTime.mul(mot.x)).div(ySpan));
    const yCur = yNorm.mul(ySpan);

    // 3D curling wind drift + gentle constant cross-breeze
    const breeze = uTime.mul(0.075).mul(float(0.6).add(dist.mul(0.08)));
    const swayX = sin(uTime.mul(mot.z).add(mot.w)).mul(mot.y)
      .add(cos(uTime.mul(mot.z.mul(0.53)).add(mot.w.mul(1.7))).mul(mot.y.mul(0.45)));
    const xSpan = zw.mul(0.36);
    const xOffset = fract(p0.x.add(breeze).add(zw.mul(0.53)).div(xSpan)).mul(xSpan).sub(zw.mul(0.53)).add(swayX);

    // Depth-of-field bokeh expansion: closest flakes right outside the window are larger creamy defocused orbs!
    const depthFrac = clamp(zW.negate().sub(1.7).div(5.7), 0.0, 1.0); // 0=near glass, 1=far buildings
    const dofScale = mix(float(2.15), float(0.82), smoothstep(0.0, 0.42, depthFrac));
    const finalSize = p0.w.mul(dofScale).mul(smoothstep(0.0, 0.08, uSnowAmount));

    return vec3(
      xOffset.add(positionLocal.x.mul(finalSize)),
      yCur.add(positionLocal.y.mul(finalSize)),
      zW
    );
  })();

  matSnow.colorNode = Fn(() => {
    const p0 = attribute("aSnowPos0", "vec4");
    const depthFrac = clamp(p0.z.negate().sub(1.7).div(5.7), 0.0, 1.0);
    // Sample screenUV to light snowflakes from the streetlight & glowing building windows!
    const sUv = screenUV;
    // Note: WebGPU screenUV.y is top-down (0 at top, 1 at bottom)! Convert cleanly for our flipY textures:
    const texUv = vec2(sUv.x, float(1.0).sub(sUv.y));
    const uPx = texUv.x.mul(2720.0);
    const vPx = float(1.0).sub(texUv.y).mul(1530.0);
    const eUv = vec2(clamp(uPx.div(768.0), 0.0, 1.0), clamp(float(1.0).sub(vPx.div(768.0)), 0.0, 1.0));
    const winGlow = texture(extWinRenderer.texture, eUv).rgb.mul(uExtEmitBoost);

    const slUv = vec2(132.0 / 2720.0, 1.0 - 297.0 / 1530.0);
    const slDist = length(vec2(texUv.x.sub(slUv.x).mul(ASPECT), texUv.y.sub(slUv.y)));
    const slLight = exp(slDist.mul(-8.5)).mul(uStreetLampOn).mul(uExtEmitBoost).mul(1.35);

    const baseSnow = mix(vec3(0.95, 0.97, 1.0), uSkyHorizon.mul(1.25), 0.35)
      .mul(float(0.26).add(float(0.74).mul(float(1.0).sub(uNightness))))
      .add(uSunCol.mul(0.25))
      .add(vec3(1.0, 0.78, 0.48).mul(slLight))
      .add(winGlow.mul(0.65));

    // Distant snowflakes fade slightly into atmospheric haze
    return mix(baseSnow, uSkyHorizon.mul(0.9).add(baseSnow.mul(0.3)), depthFrac.mul(0.32));
  })();

  matSnow.opacityNode = Fn(() => {
    const p0 = attribute("aSnowPos0", "vec4");
    const mot = attribute("aSnowMotion", "vec4");
    const depthFrac = clamp(p0.z.negate().sub(1.7).div(5.7), 0.0, 1.0);

    // STRICTLY CIRCULAR SOFT BOKEH DISC (smooth Gaussian-Airy radial falloff -> ZERO square edges!)
    const q = uv().sub(0.5).mul(2.0); // [-1, 1]
    const r = length(q);
    // Near flakes have softer, creamier optical bokeh edges; mid-far flakes slightly tighter soft rounds
    const innerR = mix(float(0.10), float(0.28), depthFrac);
    const disc = smoothstep(1.0, innerR, r);
    const softCircle = pow(disc, mix(float(1.8), float(1.35), depthFrac));

    // Depth occlusion against buildings in exterior space!
    const sUv = screenUV;
    const texUv = vec2(sUv.x, float(1.0).sub(sUv.y));
    const extDepth = texture(texDepthMasks, texUv).g;
    const flakeClose = float(1.0).sub(depthFrac.mul(0.86));
    const notBehindBldg = smoothstep(extDepth.sub(0.14), extDepth.add(0.08), flakeClose);

    // Density threshold based on snow intensity (smoothly brings in more flakes as intensity increases!)
    const flakeRank = fract(mot.w.mul(0.15915)); // [0..1]
    const densityGate = smoothstep(flakeRank.sub(0.08), flakeRank.add(0.05), clamp(uSnowAmount.mul(0.88), 0.0, 1.05));

    const alphaDepth = mix(float(0.62), float(0.88), smoothstep(0.0, 0.35, depthFrac))
      .mul(mix(float(1.0), float(0.45), smoothstep(0.55, 1.0, depthFrac)));

    return softCircle.mul(notBehindBldg).mul(densityGate).mul(alphaDepth).mul(clamp(uSnowAmount, 0.0, 1.0));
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

  // ============================================================================
  // LAYER 3 (Z = -1.0, renderOrder = 3): Window Glass Surface (Raindrops + Lamp 1 Reflection)
  // Structurally BEHIND Layer 4 (Window Frame, Mullions, Left Lamp, Potted Plant)!
  // ============================================================================
  const [w3, h3] = planeSizeAtZ(-1.0);
  const matGlass = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
  });

  matGlass.colorNode = Fn(() => {
    const p = uv();
    const out = vec3(0.0).toVar();

    // 1) Lamp-1 warm reflection on the right glass pane (dims & vanishes cleanly when Left Pendant turns OFF!)
    const lamp1Warmth = mix(vec3(1.15, 0.52, 0.18), vec3(1.0, 1.0, 1.0), clamp(uKL, 0.0, 1.0));
    const refl = texture(texGlassRefl, p).rgb.mul(uKL).mul(lamp1Warmth);
    // Slightly stronger reflection contrast on dark night glass (Fresnel realism!)
    out.addAssign(refl.mul(float(1.0).add(uNightness.mul(0.28))));

    // 2) Delicate organic vertical water trickles on outer window glass (strictly when raining, NO regular dot grid!)
    const inWin = smoothstep(0.28, 0.25, p.x).mul(smoothstep(0.54, 0.57, p.y));
    const gUv = vec2(p.x.mul(58.0), p.y.mul(18.0));
    const gId = floor(gUv);
    const gF = fract(gUv);
    const r1 = hash21(gId);
    const r2 = hash21(gId.add(vec2(17.3, 41.9)));
    const dropY = fract(r2.sub(uTime.mul(float(0.045).add(r1.mul(0.06)))));
    const wiggle = sin(gF.y.mul(10.0).add(r1.mul(30.0))).mul(0.045);
    const dropX = float(0.20).add(r1.mul(0.60)).add(wiggle);
    const dVec = vec2(gF.x.sub(dropX), gF.y.sub(dropY).mul(1.8));
    const headDrop = smoothstep(0.11, 0.025, length(dVec)).mul(smoothstep(0.74, 0.92, r1));
    // Subtle vertical wet trail directly above the sliding bead
    const trailMask = smoothstep(0.05, 0.0, abs(gF.x.sub(dropX)))
      .mul(smoothstep(dropY, dropY.add(0.04), gF.y))
      .mul(smoothstep(dropY.add(0.45), dropY.add(0.06), gF.y))
      .mul(smoothstep(0.76, 0.94, r1));
    const dropCol = mix(uSkyHorizon.mul(0.45), vec3(0.95, 0.78, 0.52), uNightness.mul(0.65).mul(uKL.mul(0.6).add(0.4)));
    out.addAssign(dropCol.mul(headDrop.mul(0.18).add(trailMask.mul(0.07))).mul(uRainAmount).mul(inWin));

    // 3) Subtle cold frosty breath glow at outer glass pane corners when snowing
    const frostEdge = smoothstep(0.18, 0.0, min(p.x, float(0.26).sub(p.x)))
      .add(smoothstep(0.12, 0.0, min(float(1.0).sub(p.y), p.y.sub(0.55))));
    const frostN = fbm3(p.mul(28.0));
    const frostCol = mix(vec3(0.62, 0.76, 0.94), uSkyHorizon, 0.4).mul(float(0.14).add(float(0.35).mul(float(1.0).sub(uNightness))));
    out.addAssign(frostCol.mul(clamp(frostEdge, 0.0, 1.0)).mul(frostN).mul(uSnowAmount).mul(0.12).mul(inWin));

    return out;
  })();

  const meshGlass = new THREE.Mesh(new THREE.PlaneGeometry(w3, h3), matGlass);
  meshGlass.position.z = -1.0;
  meshGlass.renderOrder = 3;
  scene.add(meshGlass);

  // ============================================================================
  // LAYER 4 (Z = 0.0, renderOrder = 4): FOREGROUND INTERIOR JAZZ BAR + NB3 RELIGHTING
  //                                     + 3D PERSPECTIVE ROTATING RECORD PLAYER
  // STRUCTURALLY DRAWN LAST & CLOSEST TO CAMERA -> GUARANTEED IN FRONT OF EVERYTHING EXTERIOR!
  // ============================================================================
  const [w4, h4] = planeSizeAtZ(0.0);
  const matInterior = new THREE.MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    depthTest: true,
  });

  // Reversible Reinhard K=0.97 HDR lift (exact formula from ORIGINAL_POST.md for boosting k > 1!)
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

  // Incandescent filament warm color shift when dimming (白熱電球は暗くするほど赤みが増す!)
  const filamentColor = Fn(([k]) => {
    const t = clamp(k, 0.0, 1.0);
    return vec3(
      pow(t, float(0.84)),
      pow(t, float(1.12)),
      pow(t, float(1.52))
    );
  });

  matInterior.colorNode = Fn(() => {
    const p = uv();
    const P = texture(texOrig, p).rgb;
    const alphaInt = texture(texIntAlpha, p).r;

    // Sample NB3-decomposed linear light layers
    const L_left = texture(texLightL, p).rgb;
    const L_center = texture(texLightC, p).rgb;
    const L_right = texture(texLightR, p).rgb;
    const L_globe = texture(texLightG, p).rgb;
    const L_bounce = texture(texLightBounce, p).rgb;
    const L_day = texture(texLightDay, p).rgb;

    // 1) Exact linear-space dimming (ORIGINAL_POST.md formula: D = max(P + sum(min(k-1, 0) * L), 0))
    //    With incandescent tungsten color shift as k drops below 1!
    //    Guaranteed: at k = 1.0 for all lamps & midday daylight, delta = vec3(0) -> 0/255 exact match!
    const dimL = min(filamentColor(uKL).sub(1.0), vec3(0.0));
    const dimC = min(filamentColor(uKC).sub(1.0), vec3(0.0));
    const dimR = min(filamentColor(uKR).sub(1.0), vec3(0.0));
    const dimG = min(filamentColor(uKG).sub(1.0), vec3(0.0));
    const dimB = min(vec3(uKBounce).sub(1.0), vec3(0.0));

    // Interior window daylight: subtract (1 - dayLevel) * L_day when dusk/night, tint golden at sunrise/sunset!
    const dayScale = uDayTint.mul(uDayLevel);
    const dayDelta = dayScale.sub(1.0);
    const dimDay = min(dayDelta, vec3(0.0));
    const boostDay = max(dayDelta, vec3(0.0));

    const D = max(
      P.add(L_left.mul(dimL))
        .add(L_center.mul(dimC))
        .add(L_right.mul(dimR))
        .add(L_globe.mul(dimG))
        .add(L_bounce.mul(dimB))
        .add(L_day.mul(dimDay)),
      vec3(0.0)
    ).toVar();

    // 2) Reversible Reinhard (K=0.97) HDR boost ONLY when brightening k > 1 or golden-hour sunlit boost!
    const boostL = max(uKL.sub(1.0), 0.0);
    const boostC = max(uKC.sub(1.0), 0.0);
    const boostR = max(uKR.sub(1.0), 0.0);
    const boostG = max(uKG.sub(1.0), 0.0);
    const totalBoost = L_left.mul(boostL)
      .add(L_center.mul(boostC))
      .add(L_right.mul(boostR))
      .add(L_globe.mul(boostG))
      .add(L_day.mul(boostDay));

    const hasBoost = max(max(totalBoost.r, totalBoost.g), totalBoost.b);
    If(hasBoost.greaterThan(0.0005), () => {
      const hdr = reinhardInv(D).add(totalBoost);
      D.assign(reinhardFwd(hdr));
    });

    // 3) Normal-mapped interior directional sunlight / night cool attenuation near the left window
    //    At original midday (uRelightBlend == 0), this contributes EXACTLY 0!
    const N = normalize(texture(texNormal, p).rgb.mul(2.0).sub(1.0));
    const nearWinX = smoothstep(0.62, 0.14, p.x);
    const faceWindow = clamp(dot(N, normalize(vec3(-0.75, 0.55, 0.35))), 0.0, 1.0);

    // At Night / Dusk: softly remove residual cool daylight bounce on left bar counter, stools, plant & window trim
    const nightDarken = uNightness.mul(nearWinX).mul(float(0.32).add(faceWindow.mul(0.38)));
    D.mulAssign(float(1.0).sub(nightDarken.mul(0.58)));

    // At Sunrise / Golden Hour / Sunset: warm golden sunbeams slant across the left counter, stools & lamp rims!
    const goldenBeam = uGolden.mul(float(1.0).sub(uOvercast.mul(0.75))).mul(nearWinX).mul(faceWindow);
    D.addAssign(D.mul(vec3(0.95, 0.38, 0.06)).mul(goldenBeam).mul(0.55));

    // Subtle cool-blue moonlight/night-sky rim kiss on window-facing edges at night
    const moonRim = uNightness.mul(nearWinX).mul(faceWindow).mul(0.032);
    D.addAssign(vec3(0.28, 0.44, 0.82).mul(moonRim));

    // True VFX daytime-background un-premultiplication along semi-transparent bokeh edges (plant leaves & window mullion)
    // Removes baked-in daytime window light-wrap at dusk/night without leaving any dark or bright outline halo!
    const inLeafEdge = smoothstep(0.98, 0.15, alphaInt).mul(smoothstep(0.02, 0.20, alphaInt));
    const dayWrapFactor = float(1.0).sub(alphaInt).mul(uNightness.mul(0.85).add(uOvercast.mul(0.20)));
    // Estimated daytime brick/window color baked into the bokeh fringe (~0.26 linear warm gray)
    D.assign(max(D.sub(vec3(0.24, 0.25, 0.27).mul(dayWrapFactor)), D.mul(0.28)));
    D.mulAssign(float(1.0).sub(inLeafEdge.mul(uNightness).mul(0.18)));

    // 4) 3D PERSPECTIVE RECORD PLAYER ROTATION (exact 3x3 projective homography Hinv!)
    //    Crop bounds: x in [1560..2584] (1024px), y in [890..1274] (384px) in top-down 2720x1530 pixel coords!
    const uPx = p.x.mul(2720.0);
    const vPx = float(1.0).sub(p.y).mul(1530.0);
    const cropU = uPx.sub(1560.0).div(1024.0);
    const cropVTop = vPx.sub(890.0).div(384.0);
    const inTurntable = cropU.greaterThan(0.002)
      .and(cropU.lessThan(0.998))
      .and(cropVTop.greaterThan(0.002))
      .and(cropVTop.lessThan(0.998));

    If(inTurntable, () => {
      const cUv = vec2(cropU, float(1.0).sub(cropVTop));
      const rMasks = texture(texRecMasks, cUv);
      const discMask = rMasks.r; // 1 inside outer vinyl rim
      const occMask = rMasks.g;  // 1 on stationary tonearm + cartridge + spindle pin!
      const lblMask = rMasks.b;  // 1 on colorful speckled center label
      const blendW = discMask.mul(float(1.0).sub(occMask));

      If(blendW.greaterThan(0.002), () => {
        // Exact projective mapping (uPx, vPx, 1) -> 3D horizontal disc coords (xd, yd)
        const pH = vec3(uPx, vPx, 1.0);
        const wDen = dot(uHinvRow2, pH);
        const xd = dot(uHinvRow0, pH).div(wDen);
        const yd = dot(uHinvRow1, pH).div(wDen);

        // 5-tap tangential arc motion blur when spinning (~1/50s real camera shutter at 33 1/3 RPM!)
        // When stopped (uRecSpeed == 0) AND angle == 0, samples exact crisp unblurred disc!
        const blurArc = clamp(uRecSpeed.mul(0.022), 0.0, 0.095);
        const rotCol = vec3(0.0).toVar();
        Loop(5, ({ i }) => {
          const offset = float(i).sub(2.0).mul(0.5).mul(blurArc);
          const ang = uRecAngle.add(offset);
          const ca = cos(ang);
          const sa = sin(ang);
          // Clockwise rotation on the horizontal platter (real turntable spins clockwise viewed from above!)
          const xr = xd.mul(ca).add(yd.mul(sa));
          const yr = xd.negate().mul(sa).add(yd.mul(ca));
          const dUv = vec2(xr.div(2.06).add(0.5), float(0.5).sub(yr.div(2.06)));
          rotCol.addAssign(texture(texRecDisc, dUv).rgb);
        });
        rotCol.mulAssign(0.2);

        // Stationary overhead anisotropic bowtie reflection (modulated live by interior lamps!)
        const fixedSpec = texture(texRecSpec, cUv).rgb;
        const lampModR = filamentColor(uKR);
        const lampModC = filamentColor(uKC);
        const lampModG = filamentColor(uKG);
        const specLight = vec3(0.08).mul(uDayLevel).mul(uDayTint)
          .add(lampModR.mul(0.76))
          .add(lampModC.mul(0.09))
          .add(lampModG.mul(0.07));

        // Diffuse illumination scaling on the rotating vinyl & center label so turning off Lamp 3 dims the record!
        const recDiffuseLight = vec3(0.14).mul(float(0.25).add(uDayLevel.mul(0.75))).mul(mix(vec3(1.0), uDayTint, 0.45))
          .add(lampModR.mul(0.62))
          .add(lampModC.mul(0.12))
          .add(lampModG.mul(0.08))
          .add(vec3(0.04).mul(uKBounce));

        // Subtle animated groove shimmer passing through the stationary overhead specular highlight while spinning
        const rDisc = length(vec2(xd, yd));
        const shimmer = float(1.0).add(
          sin(rDisc.mul(180.0).sub(uRecAngle.mul(4.0))).mul(0.055).mul(clamp(uRecSpeed.mul(0.5), 0.0, 1.0))
        );

        const vinylLit = rotCol.mul(recDiffuseLight).add(fixedSpec.mul(specLight).mul(shimmer));

        // At exact stopped initial state (angle==0 & speed==0), smoothly match D (0/255 exact original)!
        const isMoved = clamp(abs(uRecAngle).mul(100.0).add(uRecSpeed.mul(10.0)), 0.0, 1.0);
        // When stopped at angle==0, keep exact NB3-relit D; as soon as rotated or spinning, blend smoothly to 3D rotating vinyl!
        const finalRec = mix(D, vinylLit, isMoved);
        D.assign(mix(D, finalRec, blendW));
      });
    });

    return D;
  })();

  matInterior.opacityNode = Fn(() => {
    return texture(texIntAlpha, uv()).r;
  })();

  const meshInterior = new THREE.Mesh(new THREE.PlaneGeometry(w4, h4), matInterior);
  meshInterior.position.z = 0.0;
  meshInterior.renderOrder = 4;
  scene.add(meshInterior);

  // ============================================================================
  // UI Construction & Event Wiring
  // ============================================================================
  const timeSlider = document.getElementById("time-slider");
  const timeReadout = document.getElementById("time-readout");
  const clockBadge = document.getElementById("clock-badge");
  const sunInfo = document.getElementById("sun-info");
  const timelapseBtn = document.getElementById("timelapse-btn");
  const weatherReadout = document.getElementById("weather-readout");
  const weatherIntSlider = document.getElementById("weather-intensity");
  const weatherIntVal = document.getElementById("weather-int-val");
  const recordBtn = document.getElementById("record-toggle-btn");
  const rpmReadout = document.getElementById("rpm-readout");
  const extCountEl = document.getElementById("ext-count");
  const panelEl = document.getElementById("control-panel");
  const togglePanelBtn = document.getElementById("toggle-panel-btn");
  const closePanelBtn = document.getElementById("close-panel-btn");
  const hoverTip = document.getElementById("hover-tip");

  // Build Interior Lamp Controls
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

  // Build Exterior Street Lights & 29 Individual Building Windows UI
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

  // Time Presets & Slider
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

  // Weather Buttons & Intensity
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

  // Record Player Toggle
  function syncRecordUI() {
    recordBtn.classList.toggle("playing", state.recordPlaying);
    recordBtn.textContent = state.recordPlaying ? "■ 回転停止 (Stop)" : "▶ 回転開始 (33⅓ RPM)";
  }
  recordBtn.addEventListener("click", () => {
    state.recordPlaying = !state.recordPlaying;
    syncRecordUI();
  });

  // Panel Collapse
  function togglePanel() {
    panelEl.classList.toggle("collapsed");
  }
  togglePanelBtn.addEventListener("click", togglePanel);
  closePanelBtn.addEventListener("click", togglePanel);
  window.addEventListener("keydown", (e) => {
    if (e.key === "h" || e.key === "H") togglePanel();
    if (e.key === " ") {
      e.preventDefault();
      state.recordPlaying = !state.recordPlaying;
      syncRecordUI();
    }
  });

  // ============================================================================
  // Direct Click-on-Canvas Picking for All 29 Exterior Windows + 2 Street Lights
  // ============================================================================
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
    const nx = (clientX - rect.left) / rect.width;
    const ny = (clientY - rect.top) / rect.height;
    if (nx < 0 || nx > 0.28 || ny < 0 || ny > 0.50) return null;
    const px = nx * 2720;
    const py = ny * 1530;

    // Check streetlights first (circular hit radius)
    for (const sl of extData.street_lights) {
      if (Math.hypot(px - sl.pos[0], py - sl.pos[1]) < 24) return sl;
    }
    for (const w of extData.windows) {
      if (pointInQuad(px, py, w.quad)) return w;
    }
    return null;
  }

  bindCanvasListener("mousemove", (e) => {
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
    const hit = pickExteriorFixture(e.clientX, e.clientY);
    if (hit) {
      state.extStates[hit.id] = !state.extStates[hit.id];
      state.extForceVisible = true;
      syncExteriorUI();
    }
  });

  // Sync initial UI state
  setTime(state.timeOfDay);
  setWeather(state.weather);
  weatherIntSlider.value = String(state.weatherIntensity);
  weatherIntVal.textContent = `${Math.round(state.weatherIntensity * 100)}%`;
  syncLampUI();
  syncRecordUI();
  syncExteriorUI();

  // ============================================================================
  // Runtime WebGPU -> WebGL2 Fallback & Safe Render Loop
  // ============================================================================
  let runtimeFallbackInProgress = false;
  let runtimeFallbackDone = false;
  let renderLoopStopped = false;

  async function triggerRuntimeWebGL2Fallback(reasonErr) {
    if (runtimeFallbackInProgress || runtimeFallbackDone) return;
    runtimeFallbackInProgress = true;
    runtimeFallbackDone = true;
    const reasonText = formatError(reasonErr).summary;
    diagnostics.runtimeFallbacks.push(`WebGPU runtime failure -> switching to WebGL2: ${reasonText}`);
    console.warn(`[JazzBar] WebGPU runtime error (${reasonText}). Switching to WebGL2 fallback...`);

    const prevRenderer = renderer;
    try {
      prevRenderer.setAnimationLoop(null);
    } catch {}
    try {
      prevRenderer.dispose();
    } catch {}

    try {
      replaceCanvas();
      const next = await initRenderer(false);
      renderer = next.renderer;
      isWebGPU = next.isWebGPU;
      attachRendererErrorHandlers(renderer);
      resize();
      // Mark all materials & textures dirty so the fresh WebGL2 backend uploads them cleanly
      for (const t of allLoadedTextures) t.needsUpdate = true;
      extWinRenderer.texture.needsUpdate = true;
      scene.traverse((obj) => {
        if (obj.material) obj.material.needsUpdate = true;
      });
      extDirty = true;
      updateBackendBadge(false);
      runtimeFallbackInProgress = false;
      // Render immediately & resume loop
      stepAndRender(performance.now());
      if (!renderLoopStopped) {
        renderer.setAnimationLoop(stepAndRender);
      }
    } catch (fallbackErr) {
      runtimeFallbackInProgress = false;
      renderLoopStopped = true;
      showFatalError(
        new Error(`WebGPU runtime error (${reasonText}), and WebGL2 fallback failed (${formatError(fallbackErr).summary})`)
      );
    }
  }

  function attachRendererErrorHandlers(targetRenderer) {
    targetRenderer.onDeviceLost = (info) => {
      const msg = formatError(info).summary;
      if (isWebGPU && !runtimeFallbackDone) {
        triggerRuntimeWebGL2Fallback(new Error(`WebGPU device lost: ${msg}`));
      } else {
        renderLoopStopped = true;
        try {
          targetRenderer.setAnimationLoop(null);
        } catch {}
        showFatalError(new Error(`GPU context/device lost: ${msg}`), "GPUコンテキストが失われました (Device Lost)");
      }
    };
    targetRenderer.onError = (info) => {
      const msg = formatError(info).summary;
      if (isWebGPU && !runtimeFallbackDone) {
        triggerRuntimeWebGL2Fallback(new Error(`WebGPU uncaptured error: ${msg}`));
      } else if (!window.__JAZZBAR_READY__) {
        renderLoopStopped = true;
        try {
          targetRenderer.setAnimationLoop(null);
        } catch {}
        showFatalError(new Error(`Renderer error: ${msg}`));
      } else {
        console.error("[JazzBar Renderer Error]", msg, info);
      }
    };
  }

  attachRendererErrorHandlers(renderer);

  let lastNow = performance.now();
  let lastExtVis = -1;

  function stepAndRender(now) {
    if (renderLoopStopped || runtimeFallbackInProgress) return;

    const rawDt = Math.min((now - lastNow) * 0.001, 0.05);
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

    // Smooth filament warm-up/cool-down on interior lights
    const lerpRate = state.fixedTime !== null ? 1.0 : Math.min(1.0, dt * 8.5);
    for (const info of Object.values(state.lamps)) {
      const tgt = info.on ? info.target : 0.0;
      info.current += (tgt - info.current) * lerpRate;
    }

    // Realistic turntable motor spin-up / braking inertia
    const targetSpeed = state.recordPlaying ? TARGET_OMEGA : 0.0;
    if (state.fixedTime === null) {
      const accel = state.recordPlaying ? 3.2 : 2.6;
      state.recordSpeed += (targetSpeed - state.recordSpeed) * Math.min(1.0, dt * accel);
      if (!state.recordPlaying && Math.abs(state.recordSpeed) < 0.005) state.recordSpeed = 0.0;
      state.recordAngle = (state.recordAngle + state.recordSpeed * dt) % (Math.PI * 2.0);
    }

    // Update RPM display
    const rpm = (state.recordSpeed / (Math.PI * 2.0)) * 60.0;
    rpmReadout.textContent = `${rpm.toFixed(1)} RPM`;

    // Compute diurnal sun & sky lighting
    const L = computeLightingFromTime(state.timeOfDay, state.weather, state.weatherIntensity);
    clockBadge.textContent = `${timeReadout.textContent} · ${L.phaseLabel}`;
    sunInfo.textContent = `Sun Alt: ${L.altDeg.toFixed(0)}° · Az: ${L.azDeg.toFixed(0)}°`;

    // Update GPU uniforms
    uTime.value = state.simTime;
    uSunDir.value.copy(L.sunDir);
    uOrigSunDir.value.copy(L.origSunDir);
    uSunUv.value.copy(L.sunUv);
    uSkyZenith.value.copy(L.skyZenith);
    uSkyHorizon.value.copy(L.skyHorizon);
    uSunCol.value.copy(L.sunCol);
    uExtAmb.value.copy(L.extAmb);
    uRelightBlend.value = L.relightBlend;
    uNightness.value = L.nightness;
    uGolden.value = L.golden;
    uOvercast.value = L.overcast;

    uRainAmount.value = state.weather === "rain" ? state.weatherIntensity : 0.0;
    uSnowAmount.value = state.weather === "snow" ? state.weatherIntensity : 0.0;

    const kL = state.lamps.left.current;
    const kC = state.lamps.center.current;
    const kR = state.lamps.right.current;
    const kG = state.lamps.globe.current;
    uKL.value = kL;
    uKC.value = kC;
    uKR.value = kR;
    uKG.value = kG;
    uKBounce.value = Math.min(1.0, (kL + kC + kR + kG) * 0.25);

    uDayLevel.value = L.interiorDayLevel;
    uDayTint.value.copy(L.interiorDayTint);

    // Exterior window/streetlamp visibility:
    // Off (0.0) during sunrise/day/golden-sunset unless user manually toggled an exterior light;
    // comes on naturally from evening twilight / dusk (alt < 2 deg after 18:30) through deep night!
    const isEvening = state.timeOfDay > 17.5 || state.timeOfDay < 5.2;
    const autoVis = isEvening ? smoothRange(2.0, -9.0, L.altDeg) : 0.0;
    const manualMin = state.extForceVisible ? 0.42 : 0.0;
    const extVis = Math.max(autoVis, manualMin);
    uExtEmitBoost.value = extVis * (0.85 + 0.35 * L.nightness);
    uStreetLampOn.value = state.extStates["SL_MAIN"] ? 1.0 : 0.0;

    if (extDirty || Math.abs(extVis - lastExtVis) > 0.015) {
      extWinRenderer.redraw(state.extStates, Math.max(extVis, 0.0), 1.0 + L.nightness * 0.35);
      extDirty = false;
      lastExtVis = extVis;
    }

    uRecAngle.value = state.recordAngle;
    uRecSpeed.value = state.recordSpeed;

    try {
      renderer.render(scene, camera);
    } catch (renderErr) {
      if (isWebGPU && !runtimeFallbackDone) {
        triggerRuntimeWebGL2Fallback(renderErr);
        return;
      }
      renderLoopStopped = true;
      try {
        renderer.setAnimationLoop(null);
      } catch {}
      showFatalError(renderErr, "描画中にエラーが発生しました (Render Error)");
      return;
    }

    if (!window.__JAZZBAR_READY__) {
      hideLoadingOverlay();
      updateBackendBadge(isWebGPU);
      window.__JAZZBAR_READY__ = true;
    }
  }

  // Expose deterministic inspection / verification hook
  window.__JAZZBAR__ = {
    state,
    diagnostics,
    get isWebGPU() {
      return isWebGPU;
    },
    get backend() {
      return isWebGPU ? "webgpu" : "webgl2";
    },
    triggerWebGL2Fallback(reason = "Manual fallback test") {
      return triggerRuntimeWebGL2Fallback(new Error(reason));
    },
    setState(opts) {
      if (opts.time !== undefined) setTime(opts.time);
      if (opts.weather !== undefined) setWeather(opts.weather);
      if (opts.weatherIntensity !== undefined) {
        state.weatherIntensity = opts.weatherIntensity;
        weatherIntSlider.value = String(opts.weatherIntensity);
        weatherIntVal.textContent = `${Math.round(opts.weatherIntensity * 100)}%`;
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

  // Run first frame immediately (so any WebGPU shader/context error triggers WebGL2 fallback right away)
  stepAndRender(performance.now());
  if (!renderLoopStopped && !runtimeFallbackInProgress) {
    renderer.setAnimationLoop(stepAndRender);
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
    } else if (mode === "custom") {
      // Specific demo pattern highlighting individual building windows!
      for (const k of Object.keys(state.extStates)) state.extStates[k] = false;
      ["A4L", "A3R", "A0S", "B4L", "B3R", "B2L", "B1R", "B0S", "C3_2", "C3_5", "C2_2", "C2_5", "C1_L", "C1_D", "SL_MAIN", "SL_TRAF"].forEach(
        (id) => {
          state.extStates[id] = true;
        }
      );
      state.extForceVisible = true;
    }
  }
}

main().catch((err) => {
  showFatalError(err);
});
