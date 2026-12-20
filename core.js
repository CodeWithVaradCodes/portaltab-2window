/**
 * core.js - DOM-free simulation core for PortalTab.
 * All functions are pure/side-effect-minimal and accept injected dependencies
 * so the same module runs in Node (tests) and in the browser.
 */

// Timing constants (ms)
export const HEARTBEAT_MS = 400;
export const PEER_TIMEOUT_MS = 1200;
export const SWEEP_MS = 200;
export const COOLDOWN_MS = 150;
export const HELLO_WAIT_MS = 250;
export const GHOST_MARGIN_S = 0.05; // small extra so ghost covers the crossing

const RESTITUTION = 0.95;
const DRAG = 0.9995; // tiny drag per 1/60s frame, scaled by dt
const MAX_DT = 1 / 30;
const MIN_OVERLAP_PX = 40;
const MIN_GAP_PX = -24;
const MAX_GAP_PX = 48;

/**
 * Convert a point from local viewport coordinates to global screen coordinates.
 * @param {{left:number,top:number,width:number,height:number}} win
 * @param {{x:number,y:number}} local
 * @returns {{x:number,y:number}}
 */
export function toGlobal(win, local) {
  return {
    x: local.x + win.left,
    y: local.y + win.top,
  };
}

/**
 * Convert a point from global screen coordinates to local viewport coordinates.
 * @param {{left:number,top:number,width:number,height:number}} win
 * @param {{x:number,y:number}} global
 * @returns {{x:number,y:number}}
 */
export function toLocal(win, global) {
  return {
    x: global.x - win.left,
    y: global.y - win.top,
  };
}

/**
 * Find an adjacent peer on the given side.
 * Adjacent if vertical overlap >= 40px and horizontal gap between -24px and +48px.
 * Picks the peer with the smallest numeric gap.
 *
 * @param {{left:number,top:number,width:number,height:number}} me
 * @param {Map<string, any>|Array<any>} peers
 * @param {'left'|'right'} side
 * @returns {any|null} the peer object (with .id and .bounds) or null
 */
export function findNeighbour(me, peers, side) {
  const list = peers instanceof Map ? peers.values() : peers;
  let best = null;
  let bestGap = Infinity;

  for (const peer of list) {
    if (!peer || !peer.bounds) continue;
    const b = peer.bounds;
    const overlap =
      Math.min(me.top + me.height, b.top + b.height) - Math.max(me.top, b.top);
    if (overlap < MIN_OVERLAP_PX) continue;

    let gap;
    if (side === 'right') {
      gap = b.left - (me.left + me.width);
    } else if (side === 'left') {
      gap = me.left - (b.left + b.width);
    } else {
      continue;
    }

    if (gap < MIN_GAP_PX || gap > MAX_GAP_PX) continue;
    if (gap < bestGap) {
      bestGap = gap;
      best = peer;
    }
  }

  return best;
}

function clampDt(dt) {
  if (!Number.isFinite(dt) || dt < 0) return 0;
  return Math.min(dt, MAX_DT);
}

function canHandoffToNeighbour(ballY, r, view, neighbour) {
  if (!neighbour || !neighbour.bounds) return false;
  const b = neighbour.bounds;
  const globalY = view.top + ballY;
  const corridorTop = Math.max(view.top, b.top) + r;
  const corridorBottom = Math.min(view.top + view.height, b.top + b.height) - r;
  if (corridorBottom < corridorTop) return false;
  return globalY >= corridorTop && globalY <= corridorBottom;
}

function applyDrag(v, dt) {
  // Scale drag so it feels consistent across frame rates.
  // DRAG is per ~1/60s; for dt seconds apply DRAG^(dt*60).
  const factor = Math.pow(DRAG, dt * 60);
  return v * factor;
}

/**
 * Step the ball simulation by dt seconds.
 *
 * @param {{x:number,y:number,vx:number,vy:number,r:number}|null} ball
 * @param {number} dt seconds
 * @param {{left:number,top:number,width:number,height:number}} view viewport bounds (screen coords)
 * @param {{left:any,right:any}} neighbours adjacent peers (or null) per side
 * @param {{cooldownRemaining:number,pendingHandoff:any}} state
 * @returns {{ball:any|null, handoff?:{side:string,gx:number,gy:number,vx:number,vy:number,localX:number,localY:number}}}
 */
export function stepBall(ball, dt, view, neighbours, state) {
  if (!ball) return { ball: null };

  const sdt = clampDt(dt);
  const cooldownActive = (state && state.cooldownRemaining > 0) || false;
  const pending = !!(state && state.pendingHandoff);

  let x = ball.x;
  let y = ball.y;
  let vx = applyDrag(ball.vx, sdt);
  let vy = applyDrag(ball.vy, sdt);
  const r = ball.r;

  // Integrate position
  x += vx * sdt;
  y += vy * sdt;

  const w = view.width;
  const h = view.height;

  // Vertical walls (top/bottom) are always normal bounces.
  if (y - r < 0) {
    y = r;
    if (vy < 0) vy = -vy * RESTITUTION;
  }
  if (y + r > h) {
    y = h - r;
    if (vy > 0) vy = -vy * RESTITUTION;
  }

  // Horizontal edges: handoff or bounce.
  // Right edge
  if (x + r >= w) {
    const nb = neighbours && neighbours.right ? neighbours.right : null;
    const canHandoff =
      vx > 0 && !cooldownActive && !pending && nb && canHandoffToNeighbour(y, r, view, nb);
    if (canHandoff) {
      // Clamp leading edge to the boundary for a clean crossing.
      x = w - r;
      const globalPos = toGlobal(view, { x, y });
      return {
        ball: null,
        handoff: {
          side: 'right',
          gx: globalPos.x,
          gy: globalPos.y,
          vx,
          vy,
          localX: x,
          localY: y,
        },
      };
    }
    // Normal wall bounce
    x = w - r;
    if (vx > 0) vx = -vx * RESTITUTION;
  }

  // Left edge
  if (x - r <= 0) {
    const nb = neighbours && neighbours.left ? neighbours.left : null;
    const canHandoff =
      vx < 0 && !cooldownActive && !pending && nb && canHandoffToNeighbour(y, r, view, nb);
    if (canHandoff) {
      x = r;
      const globalPos = toGlobal(view, { x, y });
      return {
        ball: null,
        handoff: {
          side: 'left',
          gx: globalPos.x,
          gy: globalPos.y,
          vx,
          vy,
          localX: x,
          localY: y,
        },
      };
    }
    // Normal wall bounce
    x = r;
    if (vx < 0) vx = -vx * RESTITUTION;
  }

  return {
    ball: { x, y, vx, vy, r },
  };
}
/**
 * Create a simulation node that owns a ball/ghost and syncs over a message bus.
 *
 * @param {{
 *   id: string,
 *   bus: { subscribe: (fn:(msg:any)=>void)=>void, post: (msg:any)=>void },
 *   now: () => number,
 *   getBounds: () => ({left:number,top:number,width:number,height:number})
 * }} opts
 */
export function createNode(opts) {
  const { id, bus, now, getBounds } = opts;
  if (!id) throw new Error('createNode: id is required');
  if (!bus || typeof bus.post !== 'function' || typeof bus.subscribe !== 'function') {
    throw new Error('createNode: bus with post() and subscribe() is required');
  }
  if (typeof now !== 'function') throw new Error('createNode: now() is required');
  if (typeof getBounds !== 'function') throw new Error('createNode: getBounds() is required');

  const peers = new Map(); // id -> { id, bounds, lastSeenLocal }
  const seenTids = new Set();
  const seenTidQueue = []; // bounded pruning for long sessions
  const seenTidTimes = new Map(); // tid -> local receive time (ms)

  let ball = null;
  let ghost = null; // { x,y,vx,vy,r, remainingS, tid, side }
  let pendingHandoff = null; // { tid, targetId, side, startedLocal }
  let cooldownRemaining = 0; // ms
  let epochN = 0;
  let epochBy = '';
  let lastHeartbeatAt = -Infinity;
  let lastSweepAt = -Infinity;
  let helloDeadline = null; // ms timestamp (local now())
  let heardFromPeer = false;

  function isNewerEpoch(n, by, curN, curBy) {
    if (!Number.isFinite(n)) return false;
    if (n > curN) return true;
    if (n < curN) return false;
    const a = String(by || '');
    const b = String(curBy || '');
    if (a === b) return false;
    return a > b; // deterministic tie-breaker for reset collisions
  }

  function isStaleHandoffEpoch(msgEpochN, localEpochN) {
    // Only reject strictly older handoffs. Equal epochs are valid.
    // (Tie-broken reset collisions are handled by reset messages, not handoffs.)
    return Number.isFinite(msgEpochN) && msgEpochN < localEpochN;
  }

  function pruneSeenTids(tNow) {
    const MAX_SEEN_TIDS = 2000;
    const MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes; keeps dedupe window while bounding memory
    while (seenTidQueue.length > 0) {
      const oldest = seenTidQueue[0];
      const seenAt = seenTidTimes.get(oldest);
      const tooMany = seenTidQueue.length > MAX_SEEN_TIDS;
      const tooOld = seenAt !== undefined && (tNow - seenAt) > MAX_AGE_MS;
      if (!tooMany && !tooOld) break;
      seenTidQueue.shift();
      seenTidTimes.delete(oldest);
      seenTids.delete(oldest);
    }
  }

  function rememberTid(tid) {
    if (!tid || seenTids.has(tid)) return;
    const t = now();
    seenTids.add(tid);
    seenTidTimes.set(tid, t);
    seenTidQueue.push(tid);
    pruneSeenTids(t);
  }

  function post(msg) {
    bus.post({ ...msg, from: id });
  }

  function getLocalBounds() {
    const b = getBounds();
    // Defensive copy/normalize
    return {
      left: Number(b.left) || 0,
      top: Number(b.top) || 0,
      width: Number(b.width) || 0,
      height: Number(b.height) || 0,
    };
  }

  function ensurePeer(peerId) {
    let p = peers.get(peerId);
    if (!p) {
      p = { id: peerId, bounds: null, lastSeenLocal: 0 };
      peers.set(peerId, p);
    }
    return p;
  }

  function markSeen(peerId) {
    const p = ensurePeer(peerId);
    p.lastSeenLocal = now();
    return p;
  }

  function handleHello(msg) {
    if (msg.from === id) return;
    const p = markSeen(msg.from);
    if (msg.bounds) p.bounds = normalizeBounds(msg.bounds);
    heardFromPeer = true;
    // Reply with our bounds so the new node knows us.
    post({ type: 'bounds', bounds: getLocalBounds() });
  }

  function handleBounds(msg) {
    if (msg.from === id) return;
    const p = markSeen(msg.from);
    if (msg.bounds) p.bounds = normalizeBounds(msg.bounds);
    heardFromPeer = true;
  }

  function handleHandoff(msg) {
    if (msg.from === id) return;
    markSeen(msg.from);
    const tid = msg.tid;
    if (!tid || seenTids.has(tid)) {
      // Ignore duplicate/replayed handoff.
      return;
    }
    // Ignore stale handoffs from an older reset epoch (if epoch is present).
    if (msg.epoch !== undefined) {
      const msgEpochN = Number(msg.epoch);
      if (isStaleHandoffEpoch(msgEpochN, epochN)) {
        return;
      }
    }
    rememberTid(tid);

    const view = getLocalBounds();
    const local = toLocal(view, { x: Number(msg.gx) || 0, y: Number(msg.gy) || 0 });
    // Place ball fully inside the local viewport on the receiving side to avoid
    // immediately re-triggering a handoff. Keep velocity.
    const r = ball && Number.isFinite(ball.r) ? ball.r : (msg.r && Number(msg.r)) || 20;
    let x = local.x;
    let y = local.y;
    const vx = Number(msg.vx) || 0;
    const vy = Number(msg.vy) || 0;

    // Clamp inside bounds.
    if (x - r < 0) x = r;
    if (x + r > view.width) x = view.width - r;
    if (y - r < 0) y = r;
    if (y + r > view.height) y = view.height - r;

    // If the handoff came from the right neighbour, the ball should appear
    // near our right edge moving left (or as given). The coordinates already
    // encode that; clamping keeps it safe. For safety, nudge slightly inside
    // based on velocity direction so we don't immediately retrigger.
    if (vx < 0 && x + r > view.width - 0.5) x = Math.max(r, view.width - r - 0.5);
    if (vx > 0 && x - r < 0.5) x = Math.min(view.width - r, r + 0.5);

    ball = { x, y, vx, vy, r };
    ghost = null;
    pendingHandoff = null;
    cooldownRemaining = COOLDOWN_MS;

    post({ type: 'ack', tid });
  }

  function handleAck(msg) {
    if (msg.from === id) return;
    markSeen(msg.from);
    const tid = msg.tid;
    if (pendingHandoff && tid === pendingHandoff.tid) {
      pendingHandoff = null;
      // Keep ghost alive until its natural duration expires so both windows
      // can render the crossing (spec: "keeps a collision-free ghost... for about (2r+gap)/|vx| seconds").
    }
  }

  function handleReset(msg) {
    if (msg.from === id) return;
    markSeen(msg.from);
    const nextEpoch = Number(msg.epoch);
    const nextBy = msg.epochBy || msg.from || '';
    if (!Number.isFinite(nextEpoch)) return;
    if (isNewerEpoch(nextEpoch, nextBy, epochN, epochBy)) {
      epochN = nextEpoch;
      epochBy = nextBy;
      ball = null;
      ghost = null;
      pendingHandoff = null;
      cooldownRemaining = COOLDOWN_MS;
    }
  }

  function handleBye(msg) {
    if (msg.from === id) return;
    peers.delete(msg.from);
    // If we had a pending handoff to this peer, reclaim only if peer timed out.
    // A bye means peer is gone now; treat as timed out for reclaim.
    reclaimIfTargetGone(msg.from);
  }

  function normalizeBounds(b) {
    if (!b || typeof b !== 'object') return null;
    const left = Number(b.left);
    const top = Number(b.top);
    const width = Number(b.width);
    const height = Number(b.height);
    if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
    if (width <= 0 || height <= 0) return null;
    return { left, top, width, height };
  }

  function reclaimIfTargetGone(peerId) {
    if (!pendingHandoff) return;
    if (pendingHandoff.targetId !== peerId) return;
    // Peer is gone (bye or timed out). Reclaim ball from ghost.
    if (ghost && ghost.tid === pendingHandoff.tid) {
      ball = { x: ghost.x, y: ghost.y, vx: ghost.vx, vy: ghost.vy, r: ghost.r };
      // Clamp back inside our view so it bounces.
      const view = getLocalBounds();
      ball.x = Math.min(Math.max(ball.x, ball.r), Math.max(ball.r, view.width - ball.r));
      ball.y = Math.min(Math.max(ball.y, ball.r), Math.max(ball.r, view.height - ball.r));
      ghost = null;
    }
    pendingHandoff = null;
    cooldownRemaining = 0;
  }

  function onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.from === id) return;
    switch (msg.type) {
      case 'hello':
        handleHello(msg);
        break;
      case 'bounds':
        handleBounds(msg);
        break;
      case 'handoff':
        handleHandoff(msg);
        break;
      case 'ack':
        handleAck(msg);
        break;
      case 'reset':
        handleReset(msg);
        break;
      case 'bye':
        handleBye(msg);
        break;
      default:
        break;
    }
  }

  bus.subscribe(onMessage);
  function sweepPeers() {
    const t = now();
    for (const [peerId, peer] of peers) {
      if (!peer) {
        peers.delete(peerId);
        continue;
      }
      if (t - peer.lastSeenLocal > PEER_TIMEOUT_MS) {
        peers.delete(peerId);
        reclaimIfTargetGone(peerId);
      }
    }
  }

  function maybeSendHeartbeat() {
    const t = now();
    if (t - lastHeartbeatAt >= HEARTBEAT_MS) {
      lastHeartbeatAt = t;
      post({ type: 'bounds', bounds: getLocalBounds() });
    }
  }

  function maybeSweep() {
    const t = now();
    if (t - lastSweepAt >= SWEEP_MS) {
      lastSweepAt = t;
      sweepPeers();
    }
  }

  function stepGhost(dtSeconds) {
    if (!ghost) return;
    const dt = clampDt(dtSeconds);
    // Collision-free linear advance (no drag, no bounce).
    ghost.x += ghost.vx * dt;
    ghost.y += ghost.vy * dt;
    ghost.remainingS -= dt;
    if (ghost.remainingS <= 0) {
      // Visual ghost duration elapsed. If a handoff is still pending, keep the
      // ghost state as the reclaim source (do not lose the ball on timeout).
      if (pendingHandoff && pendingHandoff.tid === ghost.tid) {
        ghost.remainingS = 0;
        // Freeze in place as reclaim anchor; do not delete.
      } else {
        ghost = null;
      }
    }
  }

  function computeGhostDurationSeconds(ballState, side, neighbourBounds, view) {
    const speed = Math.abs(side === 'right' ? ballState.vx : ballState.vx);
    const vx = Math.abs(ballState.vx);
    if (vx < 0.0001) return 0;
    let gap = 0;
    if (neighbourBounds) {
      if (side === 'right') {
        gap = neighbourBounds.left - (view.left + view.width);
      } else if (side === 'left') {
        gap = view.left - (neighbourBounds.left + neighbourBounds.width);
      }
    }
    // Duration for the ball to cross the gap: (2r + gap) / |vx|
    const distance = 2 * ballState.r + gap;
    // If distance is negative (overlapping windows), still give a tiny duration
    // so both sides can render the crossing frame.
    const duration = Math.max(0, distance / vx);
    return duration + GHOST_MARGIN_S;
  }

  function makeTid() {
    // Deterministic-enough unique id without DOM APIs.
    return `${id}-${Date.now ? Date.now() : Math.floor(now())}-${Math.random().toString(16).slice(2)}`;
  }

  function executeHandoff(handoff, view) {
    // SAME synchronous call: set ball=null, post ONE message, set pending and cooldown.
    const tid = makeTid();
    const side = handoff.side;
    const neighbour = side === 'right' ? findNeighbour(view, peers, 'right') : findNeighbour(view, peers, 'left');
    const targetId = neighbour ? neighbour.id : null;

    const msg = {
      type: 'handoff',
      tid,
      gx: handoff.gx,
      gy: handoff.gy,
      vx: handoff.vx,
      vy: handoff.vy,
      r: ball ? ball.r : 20,
      epoch: epochN,
      epochBy: epochBy || id,
    };

    // Capture ghost before nulling ball.
    const ghostDuration = computeGhostDurationSeconds(
      { x: handoff.localX, y: handoff.localY, vx: handoff.vx, vy: handoff.vy, r: (ball && ball.r) || 20 },
      side,
      neighbour ? neighbour.bounds : null,
      view
    );

    ghost = {
      x: handoff.localX,
      y: handoff.localY,
      vx: handoff.vx,
      vy: handoff.vy,
      r: (ball && ball.r) || 20,
      remainingS: ghostDuration,
      tid,
      side,
    };

    ball = null;
    pendingHandoff = { tid, targetId, side, startedLocal: now() };
    cooldownRemaining = COOLDOWN_MS;

    post(msg);
  }

  function spawnDefaultBall() {
    const view = getLocalBounds();
    const r = 20;
    ball = {
      x: view.width / 2,
      y: view.height / 2,
      vx: 220,
      vy: 140,
      r,
    };
    ghost = null;
    pendingHandoff = null;
  }

  function start() {
    const t = now();
    heardFromPeer = false;
    helloDeadline = t + HELLO_WAIT_MS;
    lastHeartbeatAt = t; // we've just announced ourselves
    post({ type: 'hello', bounds: getLocalBounds() });
  }

  function tick(dtSeconds) {
    const rawDt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0;
    const dtMs = rawDt * 1000;

    // Cooldown countdown (real elapsed time)
    if (cooldownRemaining > 0) {
      cooldownRemaining = Math.max(0, cooldownRemaining - dtMs);
    }

    // Sweep peers on schedule
    maybeSweep();
    // Heartbeat on schedule
    maybeSendHeartbeat();

    // Hello deadline: spawn if nobody replied
    if (helloDeadline !== null) {
      if (heardFromPeer) {
        helloDeadline = null;
      } else if (now() >= helloDeadline) {
        helloDeadline = null;
        if (!ball && !pendingHandoff) {
          spawnDefaultBall();
        }
      }
    }

    // Substep physics to avoid losing time on long frames while keeping MAX_DT stability.
    let remaining = rawDt;
    const maxSteps = 8; // bounded work per tick
    let steps = 0;
    if (remaining === 0) {
      // still allow ghost/cleanup logic to settle
      remaining = 0;
      steps = 0;
    }
    while (remaining > 1e-9 && steps < maxSteps) {
      const stepDt = Math.min(MAX_DT, remaining);
      remaining -= stepDt;
      steps += 1;

      // Step ghost (visual only)
      stepGhost(stepDt);

      // Step ball physics / handoff
      if (ball) {
        const view = getLocalBounds();
        const neighbours = {
          left: findNeighbour(view, peers, 'left'),
          right: findNeighbour(view, peers, 'right'),
        };
        const result = stepBall(ball, stepDt, view, neighbours, {
          cooldownRemaining,
          pendingHandoff,
        });
        if (result.handoff) {
          // stepBall returned handoff decision; execute synchronously.
          const r = ball ? ball.r : 20;
          const handoff = result.handoff;
          if (!handoff.r) handoff.r = r;
          executeHandoff(handoff, view);
          break; // ball is gone
        } else {
          ball = result.ball;
        }
      } else {
        // no ball; ghost already stepped
      }

      if (pendingHandoff && !ball) {
        // No local ball to simulate; remaining time doesn't matter for physics.
      }
    }

    // If pending handoff target timed out, reclaim (safety net; sweep also handles)
    if (pendingHandoff && pendingHandoff.targetId) {
      const target = peers.get(pendingHandoff.targetId);
      if (!target) {
        reclaimIfTargetGone(pendingHandoff.targetId);
      }
    }
  }

  function resetAndSpawn(newBall) {
    epochN += 1;
    epochBy = id;
    const view = getLocalBounds();
    const r = 20;
    ball = newBall
      ? { ...newBall }
      : {
          x: view.width / 2,
          y: view.height / 2,
          vx: 220,
          vy: 140,
          r,
        };
    // clamp spawn inside
    ball.r = Number(ball.r) || r;
    ball.x = Math.min(Math.max(ball.x, ball.r), Math.max(ball.r, view.width - ball.r));
    ball.y = Math.min(Math.max(ball.y, ball.r), Math.max(ball.r, view.height - ball.r));
    ghost = null;
    pendingHandoff = null;
    cooldownRemaining = 0;
    post({ type: 'reset', epoch: epochN, epochBy: id });
  }

  function sendBye() {
    post({ type: 'bye' });
  }

  function getState() {
    return {
      id,
      ball: ball ? { ...ball } : null,
      ghost: ghost ? { ...ghost } : null,
      peers,
      pendingHandoff: pendingHandoff ? { ...pendingHandoff } : null,
      cooldownRemaining,
      epoch: epochN,
      epochN,
      epochBy,
      seenTids,
      heardFromPeer,
    };
  }

  return {
    id,
    start,
    tick,
    resetAndSpawn,
    spawnDefaultBall,
    sendBye,
    getState,
    // Expose for tests/debug
    get ball() {
      return ball;
    },
    set ball(v) {
      ball = v;
    },
    get ghost() {
      return ghost;
    },
    get peers() {
      return peers;
    },
    get pendingHandoff() {
      return pendingHandoff;
    },
    get epoch() {
      return epochN;
    },
    get epochN() {
      return epochN;
    },
    get epochBy() {
      return epochBy;
    },
    get seenTids() {
      return seenTids;
    },
    get cooldownRemaining() {
      return cooldownRemaining;
    },
    // direct message handler (useful for tests)
    receive: onMessage,
    postBounds: () => post({ type: 'bounds', bounds: getLocalBounds() }),
  };
}
