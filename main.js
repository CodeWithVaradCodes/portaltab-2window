import {
  createNode,
  findNeighbour,
} from './core.js';

const CHANNEL_NAME = 'portaltab-sync';
const STORAGE_KEY = 'portaltab.calibration.v1';
const MAX_FLICK_SPEED = 3500; // px/s
const FLICK_SAMPLE_MS = 80;
const GRAB_RADIUS_MULT = 2.5;
const DEFAULT_BALL_RADIUS = 24;

function safeJsonParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

function safeLocalStorageGet(key) {
  try {
    if (!('localStorage' in window)) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalStorageSet(key, value) {
  try {
    if (!('localStorage' in window)) return false;
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function loadCalibration() {
  const raw = safeLocalStorageGet(STORAGE_KEY);
  if (typeof raw !== 'string' || !raw) return null;
  const parsed = safeJsonParse(raw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') return null;
  const { offsetX, offsetY, dpr } = parsed.value;
  if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) return null;
  const savedDpr = Number.isFinite(dpr) ? dpr : null;
  return { offsetX, offsetY, dpr: savedDpr };
}

function saveCalibration(cal) {
  if (!cal || !Number.isFinite(cal.offsetX) || !Number.isFinite(cal.offsetY)) return;
  const payload = {
    offsetX: cal.offsetX,
    offsetY: cal.offsetY,
    dpr: Number(window.devicePixelRatio) || 1,
    innerWidth: Number(window.innerWidth) || 0,
    innerHeight: Number(window.innerHeight) || 0,
  };
  safeLocalStorageSet(STORAGE_KEY, JSON.stringify(payload));
}

function isCalibrationStale(cal) {
  if (!cal || !Number.isFinite(cal.offsetX) || !Number.isFinite(cal.offsetY)) return true;
  const currentDpr = Number(window.devicePixelRatio) || 1;
  const savedDpr = Number.isFinite(cal.dpr) ? cal.dpr : null;
  // If we know the saved DPR, invalidate when zoom/DPR changes.
  if (savedDpr !== null && Math.abs(savedDpr - currentDpr) > 0.01) return true;
  return false;
}

function makeId() {
  try {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
  } catch {
    // fall through
  }
  // Math.random fallback
  const rnd = () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0');
  return `w-${rnd()}-${rnd().slice(0, 4)}`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function createBus() {
  const listeners = new Set();
  let bc = null;

  try {
    if ('BroadcastChannel' in window) {
      bc = new BroadcastChannel(CHANNEL_NAME);
      bc.onmessage = (event) => {
        const msg = event ? event.data : null;
        for (const fn of listeners) {
          try {
            fn(msg);
          } catch {
            // isolate listener errors
          }
        }
      };
    }
  } catch {
    bc = null;
  }

  return {
    subscribe(fn) {
      if (typeof fn === 'function') listeners.add(fn);
      return () => listeners.delete(fn);
    },
    post(msg) {
      if (!bc) return;
      try {
        bc.postMessage(msg);
      } catch {
        // ignore post errors
      }
    },
    close() {
      if (!bc) return;
      try {
        bc.close();
      } catch {
        // ignore
      }
      bc = null;
    },
  };
}

// --- DOM refs ---
const canvas = document.getElementById('portal-canvas');
const ctx = canvas && canvas.getContext ? canvas.getContext('2d') : null;
const hudWindowId = document.getElementById('window-id');
const hudPeerStatus = document.getElementById('peer-status');
const resetSpawnBtn = document.getElementById('reset-spawn-btn');
const debugHud = document.getElementById('debug-hud');
const debugHudContent = document.getElementById('debug-hud-content');
const edgeLeft = document.getElementById('portal-edge-left');
const edgeRight = document.getElementById('portal-edge-right');

const bus = createBus();
const nodeId = makeId();

let calibration = loadCalibration();
if (calibration && isCalibrationStale(calibration)) {
  calibration = null;
}
let hasCalibration = !!calibration;

function getViewportBounds() {
  const screenX = Number(window.screenX) || 0;
  const screenY = Number(window.screenY) || 0;
  const innerWidth = Number(window.innerWidth) || 0;
  const innerHeight = Number(window.innerHeight) || 0;
  const outerWidth = Number(window.outerWidth) || innerWidth;
  const outerHeight = Number(window.outerHeight) || innerHeight;

  let left;
  let top;

  if (calibration && Number.isFinite(calibration.offsetX) && Number.isFinite(calibration.offsetY)) {
    left = screenX + calibration.offsetX;
    top = screenY + calibration.offsetY;
  } else {
    // Fallback before first mouse calibration event.
    left = screenX + (outerWidth - innerWidth) / 2;
    top = screenY + (outerHeight - innerHeight);
  }

  return {
    left,
    top,
    width: innerWidth,
    height: innerHeight,
    screenX,
    screenY,
    outerWidth,
    outerHeight,
  };
}

const node = createNode({
  id: nodeId,
  bus,
  now: () => performance.now(),
  getBounds: () => {
    const b = getViewportBounds();
    return { left: b.left, top: b.top, width: b.width, height: b.height };
  },
});

// --- Canvas sizing (DPR-aware) ---
let canvasW = 0;
let canvasH = 0;
let dpr = 1;

function resizeCanvas() {
  if (!canvas || !ctx) return;
  const nextDpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const nextW = Math.max(1, Math.floor(window.innerWidth));
  const nextH = Math.max(1, Math.floor(window.innerHeight));
  if (nextW === canvasW && nextH === canvasH && nextDpr === dpr) return;

  dpr = nextDpr;
  canvasW = nextW;
  canvasH = nextH;
  canvas.width = Math.floor(canvasW * dpr);
  canvas.height = Math.floor(canvasH * dpr);
  canvas.style.width = canvasW + 'px';
  canvas.style.height = canvasH + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

// --- Calibration from mouse events ---
function calibrateFromMouseEvent(e) {
  if (!e) return;
  if (!Number.isFinite(e.screenX) || !Number.isFinite(e.screenY) || !Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) {
    return;
  }
  const ox = e.screenX - e.clientX;
  const oy = e.screenY - e.clientY;
  const offsetX = ox - (Number(window.screenX) || 0);
  const offsetY = oy - (Number(window.screenY) || 0);
  if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) return;
  calibration = {
    offsetX,
    offsetY,
    dpr: Number(window.devicePixelRatio) || 1,
  };
  hasCalibration = true;
  saveCalibration(calibration);
}

window.addEventListener('mousemove', calibrateFromMouseEvent, { passive: true });
window.addEventListener('mousedown', calibrateFromMouseEvent, { passive: true });
window.addEventListener('pointerdown', calibrateFromMouseEvent, { passive: true });

// --- Bounds polling / change detection ---
let lastBoundsKey = '';

function boundsKey(b) {
  // Round to integers for stability.
  return [
    Math.round(b.left),
    Math.round(b.top),
    Math.round(b.width),
    Math.round(b.height),
  ].join('|');
}

function pollBoundsAndBroadcastOnChange() {
  // Invalidate stale calibration after browser zoom/DPR changes.
  if (calibration && isCalibrationStale(calibration)) {
    calibration = null;
    hasCalibration = false;
  }
  const b = getViewportBounds();
  const key = boundsKey(b);
  if (key !== lastBoundsKey) {
    lastBoundsKey = key;
    // Broadcast bounds on change (heartbeat also broadcasts).
    node.postBounds();
  }
  return b;
}
// --- Pointer / flick interaction ---
let pointerState = null; // { pointerId, lastX, lastY, samples: [{t,x,y}], grabbing: true }

function getBallForInteraction() {
  return node.ball ? node.ball : null;
}

function canvasPointFromEvent(e) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: e.clientX - rect.left,
    y: e.clientY - rect.top,
  };
}

function addPointerSample(x, y) {
  if (!pointerState) return;
  const t = performance.now();
  pointerState.samples.push({ t, x, y });
  const cutoff = t - FLICK_SAMPLE_MS;
  while (pointerState.samples.length > 2 && pointerState.samples[0].t < cutoff) {
    pointerState.samples.shift();
  }
  pointerState.lastX = x;
  pointerState.lastY = y;
  pointerState.lastT = t;
}

function computeFlickVelocity() {
  if (!pointerState || pointerState.samples.length < 2) return { vx: 0, vy: 0 };
  const samples = pointerState.samples;
  const last = samples[samples.length - 1];
  // Find earliest sample within ~80ms window (or the first available).
  let first = samples[0];
  for (let i = 0; i < samples.length - 1; i++) {
    if (last.t - samples[i].t <= FLICK_SAMPLE_MS) {
      first = samples[i];
      break;
    }
  }
  const dtMs = Math.max(1, last.t - first.t);
  let vx = ((last.x - first.x) / dtMs) * 1000;
  let vy = ((last.y - first.y) / dtMs) * 1000;
  const speed = Math.hypot(vx, vy);
  if (speed > MAX_FLICK_SPEED) {
    const scale = MAX_FLICK_SPEED / speed;
    vx *= scale;
    vy *= scale;
  }
  return { vx, vy };
}

function onPointerDown(e) {
  if (!canvas) return;
  if (e.button !== 0) return;
  calibrateFromMouseEvent(e);

  const ball = getBallForInteraction();
  if (!ball) return;
  const p = canvasPointFromEvent(e);
  const dx = p.x - ball.x;
  const dy = p.y - ball.y;
  const dist = Math.hypot(dx, dy);
  const grabRadius = ball.r * GRAB_RADIUS_MULT;
  if (dist > grabRadius) return;

  pointerState = {
    pointerId: e.pointerId,
    grabbing: true,
    samples: [],
    lastX: p.x,
    lastY: p.y,
    lastT: performance.now(),
  };
  addPointerSample(p.x, p.y);

  // Grab: stop ball and attach.
  node.ball = { ...ball, x: p.x, y: p.y, vx: 0, vy: 0 };

  try {
    canvas.setPointerCapture(e.pointerId);
  } catch {
    // ignore
  }
  e.preventDefault();
}

function onPointerMove(e) {
  if (!pointerState || !pointerState.grabbing) return;
  if (e.pointerId !== pointerState.pointerId) return;
  calibrateFromMouseEvent(e);

  const p = canvasPointFromEvent(e);
  addPointerSample(p.x, p.y);

  const ball = node.ball;
  if (ball) {
    const r = ball.r || DEFAULT_BALL_RADIUS;
    const view = getViewportBounds();
    const x = clamp(p.x, r, Math.max(r, view.width - r));
    const y = clamp(p.y, r, Math.max(r, view.height - r));
    node.ball = { ...ball, x, y, vx: 0, vy: 0 };
  }
  e.preventDefault();
}

function endPointer(e) {
  if (!pointerState || !pointerState.grabbing) return;
  if (e.pointerId !== pointerState.pointerId) return;
  calibrateFromMouseEvent(e);

  const p = canvasPointFromEvent(e);
  addPointerSample(p.x, p.y);
  const { vx, vy } = computeFlickVelocity();

  const ball = node.ball;
  if (ball) {
    node.ball = { ...ball, vx, vy };
  }

  try {
    if (canvas && canvas.hasPointerCapture && canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
  } catch {
    // ignore
  }

  pointerState = null;
  e.preventDefault();
}

if (canvas) {
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
}

// --- Reset / Spawn button ---
if (resetSpawnBtn) {
  resetSpawnBtn.addEventListener('click', () => {
    const view = getViewportBounds();
    const r = DEFAULT_BALL_RADIUS;
    node.resetAndSpawn({
      x: view.width * 0.35,
      y: view.height * 0.45,
      vx: 260,
      vy: -180,
      r,
    });
  });
}
// --- Debug HUD toggle (D) ---
let debugVisible = false;
function setDebugVisible(visible) {
  debugVisible = !!visible;
  if (debugHud) {
    debugHud.hidden = !debugVisible;
  }
}

window.addEventListener('keydown', (e) => {
  if (!e) return;
  if (e.repeat) return;
  const key = e.key === 'd' || e.key === 'D';
  if (!key) return;
  const target = e.target;
  const tag = target && target.tagName ? String(target.tagName).toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || (target && target.isContentEditable)) {
    return;
  }
  setDebugVisible(!debugVisible);
});

// --- Bye on pagehide AND beforeunload ---
let byeSent = false;
function sendByeOnce() {
  if (byeSent) return;
  byeSent = true;
  try {
    node.sendBye();
  } catch {
    // ignore
  }
}

window.addEventListener('pagehide', () => {
  sendByeOnce();
});
window.addEventListener('beforeunload', () => {
  sendByeOnce();
});
window.addEventListener('pageshow', (e) => {
  // If restored from BFCache, re-announce presence and resume heartbeats.
  if (e && e.persisted) {
    byeSent = false;
    try {
      node.start();
      node.postBounds();
    } catch {
      // ignore
    }
  }
});

// --- Rendering ---
function clear() {
  if (!ctx) return;
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, canvasW, canvasH);

  // Subtle background grid/glow
  const g = ctx.createRadialGradient(canvasW * 0.5, canvasH * 0.3, 20, canvasW * 0.5, canvasH * 0.5, Math.max(canvasW, canvasH) * 0.8);
  g.addColorStop(0, 'rgba(40, 60, 120, 0.18)');
  g.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, canvasW, canvasH);

  ctx.restore();
}

function drawBall(ball, opts = {}) {
  if (!ctx || !ball) return;
  const { x, y, r } = ball;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(r)) return;
  const alpha = typeof opts.alpha === 'number' ? opts.alpha : 1;
  const ghost = !!opts.ghost;

  ctx.save();
  ctx.globalAlpha = alpha;

  // Glow
  const glow = ctx.createRadialGradient(x, y, r * 0.2, x, y, r * 2.2);
  if (ghost) {
    glow.addColorStop(0, 'rgba(124, 247, 212, 0.35)');
    glow.addColorStop(1, 'rgba(124, 247, 212, 0)');
  } else {
    glow.addColorStop(0, 'rgba(122, 162, 255, 0.45)');
    glow.addColorStop(1, 'rgba(122, 162, 255, 0)');
  }
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(x, y, r * 2.2, 0, Math.PI * 2);
  ctx.fill();

  // Ball body
  const grad = ctx.createRadialGradient(x - r * 0.35, y - r * 0.35, r * 0.2, x, y, r);
  if (ghost) {
    grad.addColorStop(0, 'rgba(220, 255, 245, 0.9)');
    grad.addColorStop(0.45, 'rgba(124, 247, 212, 0.85)');
    grad.addColorStop(1, 'rgba(30, 120, 110, 0.75)');
  } else {
    grad.addColorStop(0, 'rgba(235, 245, 255, 1)');
    grad.addColorStop(0.4, 'rgba(122, 162, 255, 0.98)');
    grad.addColorStop(1, 'rgba(45, 70, 160, 0.95)');
  }
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();

  // Outline
  ctx.strokeStyle = ghost ? 'rgba(124, 247, 212, 0.8)' : 'rgba(210, 225, 255, 0.9)';
  ctx.lineWidth = ghost ? 1.5 : 2;
  ctx.stroke();

  ctx.restore();
}

function drawGhost(ghost) {
  if (!ghost) return;
  // Draw clipped so it visually crosses the edge without looking wrong.
  // (Canvas is already clipped to viewport; the ghost position may be outside.)
  drawBall(ghost, { alpha: 0.55, ghost: true });
}

function drawScene() {
  if (!ctx) return;
  clear();

  const view = getViewportBounds();

  // Clip to local viewport area
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, view.width, view.height);
  ctx.clip();

  // Draw ghost first, then ball.
  const ghost = node.ghost;
  if (ghost) drawGhost(ghost);

  const ball = node.ball;
  if (ball) drawBall(ball, { alpha: 1, ghost: false });

  // Small hint when no ball and no ghost
  if (!ball && !ghost) {
    ctx.save();
    ctx.fillStyle = 'rgba(232, 238, 255, 0.55)';
    ctx.font = '14px ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('No ball here. Press "Reset / Spawn Ball" or wait for a handoff.', view.width / 2, view.height / 2);
    ctx.restore();
  }

  ctx.restore();
}
function getPeerList() {
  return Array.from(node.peers.values());
}

function computeGapAndOverlap(me, peerBounds, side) {
  if (!peerBounds) return { gap: null, overlap: null };
  const overlap =
    Math.min(me.top + me.height, peerBounds.top + peerBounds.height) -
    Math.max(me.top, peerBounds.top);
  let gap = null;
  if (side === 'right') {
    gap = peerBounds.left - (me.left + me.width);
  } else if (side === 'left') {
    gap = me.left - (peerBounds.left + peerBounds.width);
  }
  return { gap, overlap };
}

function updateHud(view) {
  if (hudWindowId) {
    hudWindowId.textContent = nodeId;
  }

  const peers = getPeerList();
  const leftPeer = findNeighbour(view, node.peers, 'left');
  const rightPeer = findNeighbour(view, node.peers, 'right');

  if (hudPeerStatus) {
    if (peers.length === 0) {
      hudPeerStatus.textContent = 'no peers (solo)';
    } else {
      const names = peers.map((p) => p.id).join(', ');
      const parts = [];
      if (leftPeer) parts.push(`left: ${leftPeer.id}`);
      if (rightPeer) parts.push(`right: ${rightPeer.id}`);
      if (parts.length === 0) {
        hudPeerStatus.textContent = `connected (${peers.length}) but not adjacent: ${names}`;
      } else {
        hudPeerStatus.textContent = `connected (${peers.length}) ${parts.join(' | ')}`;
      }
    }
  }

  // Glowing portal edge only while a neighbour exists.
  if (edgeLeft) edgeLeft.classList.toggle('active', !!leftPeer);
  if (edgeRight) edgeRight.classList.toggle('active', !!rightPeer);

  if (debugVisible && debugHudContent) {
    const lines = [];
    lines.push(`time: ${performance.now().toFixed(1)} ms`);
    lines.push(`window id: ${nodeId}`);
    lines.push('');
    lines.push('own bounds (viewport, screen px):');
    lines.push(`  left=${Math.round(view.left)} top=${Math.round(view.top)} width=${Math.round(view.width)} height=${Math.round(view.height)}`);
    lines.push(`  screenX=${Math.round(view.screenX)} screenY=${Math.round(view.screenY)} outer=${Math.round(view.outerWidth)}x${Math.round(view.outerHeight)} inner=${Math.round(view.width)}x${Math.round(view.height)}`);
    lines.push('');
    lines.push('calibration offsets (from window.screenX/Y):');
    if (calibration && Number.isFinite(calibration.offsetX) && Number.isFinite(calibration.offsetY)) {
      lines.push(`  offsetX=${calibration.offsetX.toFixed(2)} offsetY=${calibration.offsetY.toFixed(2)} (calibrated=${hasCalibration ? 'yes' : 'no'})`);
    } else {
      lines.push('  (none - using fallback estimate until first mouse event)');
      const fallbackLeft = (Number(window.screenX) || 0) + ((Number(window.outerWidth) || 0) - (Number(window.innerWidth) || 0)) / 2;
      const fallbackTop = (Number(window.screenY) || 0) + ((Number(window.outerHeight) || 0) - (Number(window.innerHeight) || 0));
      lines.push(`  fallback left=${fallbackLeft.toFixed(2)} top=${fallbackTop.toFixed(2)}`);
    }
    lines.push('');
    lines.push(`peers (${peers.length}):`);
    if (peers.length === 0) {
      lines.push('  (none)');
    } else {
      for (const p of peers) {
        const b = p.bounds;
        lines.push(`- ${p.id}`);
        if (b) {
          lines.push(`  bounds: left=${Math.round(b.left)} top=${Math.round(b.top)} width=${Math.round(b.width)} height=${Math.round(b.height)}`);
          const leftStats = computeGapAndOverlap(view, b, 'left');
          const rightStats = computeGapAndOverlap(view, b, 'right');
          lines.push(`  if LEFT neighbour:  gap=${leftStats.gap === null ? 'n/a' : Math.round(leftStats.gap)} px  overlap=${leftStats.overlap === null ? 'n/a' : Math.round(leftStats.overlap)} px`);
          lines.push(`  if RIGHT neighbour: gap=${rightStats.gap === null ? 'n/a' : Math.round(rightStats.gap)} px  overlap=${rightStats.overlap === null ? 'n/a' : Math.round(rightStats.overlap)} px`);
        } else {
          lines.push('  bounds: (unknown)');
        }
        lines.push(`  lastSeenAgeMs=${Math.max(0, Math.round(performance.now() - (p.lastSeenLocal || 0)))}`);
      }
    }
    lines.push('');
    lines.push('state:');
    lines.push(`  ball=${node.ball ? `x=${node.ball.x.toFixed(1)} y=${node.ball.y.toFixed(1)} vx=${node.ball.vx.toFixed(1)} vy=${node.ball.vy.toFixed(1)} r=${node.ball.r}` : 'null'}`);
    lines.push(`  ghost=${node.ghost ? `x=${node.ghost.x.toFixed(1)} y=${node.ghost.y.toFixed(1)} vx=${node.ghost.vx.toFixed(1)} vy=${node.ghost.vy.toFixed(1)} remainingS=${node.ghost.remainingS.toFixed(3)}` : 'null'}`);
    lines.push(`  pendingHandoff=${node.pendingHandoff ? JSON.stringify(node.pendingHandoff) : 'null'}`);
    lines.push(`  cooldownRemainingMs=${Math.round(node.cooldownRemaining || 0)}`);
    lines.push(`  epoch=${node.epoch}`);

    debugHudContent.textContent = lines.join('\n');
  }
}

// --- Main loop ---
let lastFrameTime = performance.now();

function frame(now) {
  const dtMs = Math.min(100, Math.max(0, now - lastFrameTime));
  lastFrameTime = now;

  resizeCanvas();
  const view = pollBoundsAndBroadcastOnChange();

  // Step simulation. Node handles heartbeat/sweep/hello deadline internally.
  node.tick(dtMs / 1000);

  updateHud(view);
  drawScene();

  requestAnimationFrame(frame);
}

// --- Start ---
function init() {
  resizeCanvas();
  lastBoundsKey = boundsKey(getViewportBounds());
  node.start();
  // Post initial bounds immediately (start() also sends hello with bounds).
  node.postBounds();
  // Backup heartbeat: keeps peer liveness fresh if rAF is throttled.
  setInterval(() => {
    try {
      node.postBounds();
    } catch {
      // ignore
    }
  }, 1000);
  requestAnimationFrame((t) => {
    lastFrameTime = t;
    requestAnimationFrame(frame);
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}
