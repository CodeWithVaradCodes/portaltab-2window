import assert from 'node:assert/strict';
import {
  toGlobal,
  toLocal,
  findNeighbour,
  stepBall,
  createNode,
  HEARTBEAT_MS,
  PEER_TIMEOUT_MS,
  SWEEP_MS,
  COOLDOWN_MS,
  HELLO_WAIT_MS,
} from './core.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.log(`FAIL: ${name}`);
    console.error(err && err.stack ? err.stack : err);
    failed++;
  }
}

function makeRng(seed = 1) {
  // Simple deterministic LCG for reproducible tests.
  let s = seed >>> 0;
  return function rng() {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

class FakeBus {
  constructor({ minLatency = 3, maxLatency = 7, rng = Math.random, nowFn = () => 0 } = {}) {
    this.minLatency = minLatency;
    this.maxLatency = maxLatency;
    this.rng = rng;
    this.nowFn = nowFn;
    this.subs = [];
    this.queue = [];
  }

  subscribe(fn) {
    this.subs.push(fn);
    return () => {
      const i = this.subs.indexOf(fn);
      if (i >= 0) this.subs.splice(i, 1);
    };
  }

  post(msg) {
    const latency = this.minLatency + this.rng() * (this.maxLatency - this.minLatency);
    const deliverAt = this.nowFn() + latency;
    // Clone to avoid accidental mutation across nodes.
    const copy = JSON.parse(JSON.stringify(msg));
    this.queue.push({ deliverAt, msg: copy });
    this.queue.sort((a, b) => a.deliverAt - b.deliverAt);
  }

  deliverDue() {
    const t = this.nowFn();
    // Deliver in order; messages posted during delivery go into queue.
    while (this.queue.length > 0 && this.queue[0].deliverAt <= t) {
      const item = this.queue.shift();
      for (const fn of this.subs) {
        fn(JSON.parse(JSON.stringify(item.msg)));
      }
    }
  }

  hasPending() {
    return this.queue.length > 0;
  }

  nextDeliveryTime() {
    if (this.queue.length === 0) return null;
    return this.queue[0].deliverAt;
  }
}

function makeSim({ seed = 1, minLatency = 3, maxLatency = 7 } = {}) {
  const rng = makeRng(seed);
  let t = 0;
  const nowFn = () => t;
  const bus = new FakeBus({ minLatency, maxLatency, rng, nowFn });
  const nodes = [];

  function addNode(config) {
    const node = createNode({
      now: nowFn,
      bus,
      ...config,
    });
    nodes.push(node);
    return node;
  }

  function deliverDue() {
    bus.deliverDue();
  }

  function tick(dtMs) {
    // Advance time in small steps so message delivery happens at the right moment.
    // We advance to t + dtMs, but deliver any messages due in between.
    const target = t + dtMs;
    // Deliver anything due at current time first.
    deliverDue();
    // If there are messages due before target, step to them.
    while (bus.hasPending() && bus.nextDeliveryTime() <= target) {
      const next = bus.nextDeliveryTime();
      if (next > t) {
        const step = next - t;
        for (const n of nodes) n.tick(step / 1000);
        t = next;
      }
      deliverDue();
      // loop in case delivery produced immediate messages (shouldn't with latency)
      if (bus.hasPending() && bus.nextDeliveryTime() <= t) {
        // deliverDue already handled t; break safety
        deliverDue();
      }
    }
    if (t < target) {
      const step = target - t;
      for (const n of nodes) n.tick(step / 1000);
      t = target;
      deliverDue();
    }
  }

  function runFor(ms, stepMs = 16) {
    const end = t + ms;
    while (t < end - 1e-9) {
      const step = Math.min(stepMs, end - t);
      tick(step);
    }
  }

  return { nowFn, bus, nodes, addNode, tick, runFor, get time() { return t; } };
}
function approx(a, b, eps = 0.001) {
  return Math.abs(a - b) <= eps;
}

// Test 1: coordinate transform across different viewport tops with 8px gap
test('handoff maps local Y across different viewport tops (A top=80 y=300 -> B top=137 y=243)', () => {
  const sim = makeSim({ seed: 42, minLatency: 3, maxLatency: 7 });

  const boundsA = { left: 0, top: 80, width: 800, height: 600 };
  const boundsB = { left: 808, top: 137, width: 800, height: 600 }; // 8px gap

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  const nodeB = sim.addNode({ id: 'B', getBounds: () => boundsB });

  nodeA.start();
  nodeB.start();
  // Run past hello window so they know each other; no ball spawned because they reply.
  sim.runFor(300, 16);

  // Ensure peers are known.
  assert.ok(nodeA.peers.has('B'), 'A should know B');
  assert.ok(nodeB.peers.has('A'), 'B should know A');

  // Place ball in A near right edge, moving right, at local y=300.
  nodeA.ball = { x: 800 - 20 - 1, y: 300, vx: 200, vy: 0, r: 20 };
  nodeB.ball = null;

  // Run until handoff completes.
  sim.runFor(1000, 8);

  assert.equal(nodeA.ball, null, 'A should no longer own the ball');
  assert.ok(nodeB.ball, 'B should own the ball after handoff');
  assert.ok(approx(nodeB.ball.y, 243), `B local y should be 243, got ${nodeB.ball.y}`);
  assert.ok(nodeB.ball.vx > 0, 'B ball should keep moving right');
});
// Test 2: 200 random flights - no double balls, no lost balls
test('200 random flights: never 2 balls; no flight ends with 0 balls after in-flight completes', () => {
  const sim = makeSim({ seed: 123, minLatency: 3, maxLatency: 7 });

  const boundsA = { left: 0, top: 100, width: 600, height: 500 };
  const boundsB = { left: 608, top: 130, width: 600, height: 500 }; // 8px gap, vertical overlap plenty

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  const nodeB = sim.addNode({ id: 'B', getBounds: () => boundsB });

  nodeA.start();
  nodeB.start();
  sim.runFor(300, 16);

  // Spawn initial ball in A
  nodeA.resetAndSpawn({ x: 100, y: 200, vx: 250, vy: 80, r: 20 });

  const rng = makeRng(999);
  let handoffCount = 0;
  let prevPendingA = false;
  let prevPendingB = false;

  // Run for enough ticks to produce 200 handoffs.
  const maxTicks = 200000;
  for (let i = 0; i < maxTicks && handoffCount < 200; i++) {
    // Occasionally nudge the ball to keep it moving and create flights.
    if (i % 120 === 0) {
      const owner = nodeA.ball ? nodeA : (nodeB.ball ? nodeB : null);
      if (owner && owner.ball) {
        // Aim toward a random side with some vertical randomness.
        const dir = rng() < 0.5 ? -1 : 1;
        const speed = 250 + rng() * 250;
        owner.ball.vx = dir * speed;
        owner.ball.vy = (rng() - 0.5) * 220;
      }
    }

    sim.tick(16);

    const aHas = !!nodeA.ball;
    const bHas = !!nodeB.ball;
    const ballCount = (aHas ? 1 : 0) + (bHas ? 1 : 0);
    assert.ok(ballCount <= 1, `Tick ${i}: found ${ballCount} balls (double ball)`);

    const aPending = !!nodeA.pendingHandoff;
    const bPending = !!nodeB.pendingHandoff;

    // Count completed handoffs when pending clears and a ball exists.
    if (prevPendingA && !aPending) {
      // Handoff completed (acked) or reclaimed; count as flight resolution.
      handoffCount++;
      // After in-flight completes, there must be exactly 1 ball.
      const total = (nodeA.ball ? 1 : 0) + (nodeB.ball ? 1 : 0);
      assert.equal(total, 1, `Flight ended with ${total} balls after A pending cleared (handoff ${handoffCount})`);
    }
    if (prevPendingB && !bPending) {
      handoffCount++;
      const total = (nodeA.ball ? 1 : 0) + (nodeB.ball ? 1 : 0);
      assert.equal(total, 1, `Flight ended with ${total} balls after B pending cleared (handoff ${handoffCount})`);
    }

    prevPendingA = aPending;
    prevPendingB = bPending;
  }

  assert.ok(handoffCount >= 200, `Expected >= 200 flights, got ${handoffCount}`);

  // Let any in-flight handoff finish.
  sim.runFor(1000, 16);
  const finalCount = (nodeA.ball ? 1 : 0) + (nodeB.ball ? 1 : 0);
  assert.equal(finalCount, 1, `After settling, expected 1 ball, got ${finalCount}`);
});
// Test 3: duplicate handoff message creates only one ball
test('delivering the same handoff message twice creates one ball', () => {
  const sim = makeSim({ seed: 7, minLatency: 3, maxLatency: 7 });
  const boundsA = { left: 0, top: 0, width: 800, height: 600 };
  const boundsB = { left: 808, top: 0, width: 800, height: 600 };

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  const nodeB = sim.addNode({ id: 'B', getBounds: () => boundsB });

  nodeA.start();
  nodeB.start();
  sim.runFor(300, 16);

  // Make sure B has no ball.
  nodeB.ball = null;

  const msg = {
    type: 'handoff',
    from: 'A',
    tid: 'tid-dup-1',
    gx: 800 - 20, // near A right edge in global coords
    gy: 200,
    vx: 200,
    vy: 30,
    r: 20,
  };

  // Deliver the same message twice.
  nodeB.receive(JSON.parse(JSON.stringify(msg)));
  const firstBall = nodeB.ball ? { ...nodeB.ball } : null;
  assert.ok(firstBall, 'B should create a ball on first handoff');

  nodeB.receive(JSON.parse(JSON.stringify(msg)));
  assert.ok(nodeB.ball, 'B should still have a ball after duplicate');
  // Ball should not have been replaced/reset in a weird way; position should remain same.
  assert.equal(nodeB.ball.x, firstBall.x, 'duplicate handoff must not replace the ball');
  assert.equal(nodeB.ball.y, firstBall.y, 'duplicate handoff must not replace the ball');

  // Also confirm no second ball was spawned anywhere else (only B has state here).
  assert.equal(nodeA.ball, null, 'A should not have a ball');
});
// Test 4: peer timeout turns edge into a wall bounce (no handoff)
test('removing the peer (no bounds for >1200ms) makes the edge a wall: ball bounces, no handoff sent', () => {
  const sim = makeSim({ seed: 99, minLatency: 3, maxLatency: 7 });

  const boundsA = { left: 0, top: 0, width: 800, height: 600 };
  const boundsB = { left: 808, top: 0, width: 800, height: 600 }; // 8px gap to the right

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  nodeA.start();
  sim.runFor(300, 16); // past hello window, A spawns a ball because nobody replied

  // Inject peer B bounds directly via a message (as if B existed).
  nodeA.receive({ type: 'bounds', from: 'B', bounds: boundsB });
  assert.ok(nodeA.peers.has('B'), 'A should know B after bounds message');

  // Keep the ball parked away from the edge while we wait for timeout.
  nodeA.ball = { x: 400, y: 300, vx: 0, vy: 0, r: 20 };

  // Advance time past PEER_TIMEOUT_MS without any new bounds from B.
  sim.runFor(1500, 16);

  // The peer should have been removed by sweep.
  assert.equal(nodeA.peers.has('B'), false, 'B should have timed out and been removed');

  // Now place ball near right edge moving right.
  nodeA.ball = { x: 800 - 20 - 1, y: 200, vx: 200, vy: 0, r: 20 };

  // Count handoff messages posted by A.
  let handoffCount = 0;
  const originalPost = sim.bus.post.bind(sim.bus);
  sim.bus.post = (msg) => {
    if (msg && msg.type === 'handoff' && msg.from === 'A') handoffCount++;
    return originalPost(msg);
  };

  // Run a few ticks so the ball hits the edge.
  sim.runFor(200, 16);

  // Ball should still exist (bounced) and no handoff should have been sent.
  assert.ok(nodeA.ball, 'A should still have the ball (bounced)');
  assert.ok(nodeA.ball.vx < 0, `Ball should have bounced left, vx=${nodeA.ball.vx}`);
  assert.equal(handoffCount, 0, 'No handoff should have been sent');
});
// Test 5: heartbeat timeout fires between 1.2s and 1.5s after last bounds message
test('heartbeat timeout fires between 1.2s and 1.5s after the last bounds message', () => {
  const sim = makeSim({ seed: 55, minLatency: 3, maxLatency: 7 });

  const boundsA = { left: 0, top: 0, width: 800, height: 600 };
  const boundsB = { left: 808, top: 0, width: 800, height: 600 };

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  nodeA.start();
  sim.runFor(100, 16);

  // Record time of last bounds message from B.
  const lastBoundsAt = sim.time;
  nodeA.receive({ type: 'bounds', from: 'B', bounds: boundsB });
  assert.ok(nodeA.peers.has('B'), 'B should be present after bounds');

  let removedAt = null;
  for (let i = 0; i < 200; i++) {
    sim.tick(16); // 16ms steps
    if (removedAt === null && !nodeA.peers.has('B')) {
      removedAt = sim.time;
      break;
    }
  }

  assert.ok(removedAt !== null, 'Peer B should have timed out');
  const elapsed = removedAt - lastBoundsAt;
  assert.ok(elapsed >= 1200, `Timeout fired too early: ${elapsed}ms`);
  assert.ok(elapsed <= 1500, `Timeout fired too late: ${elapsed}ms`);
});
// Test 6: reset from B with newer epoch deletes A's ball and ghost
test('reset from B with a newer epoch deletes A\'s ball and ghost', () => {
  const sim = makeSim({ seed: 78, minLatency: 3, maxLatency: 7 });

  const boundsA = { left: 0, top: 0, width: 800, height: 600 };
  const boundsB = { left: 808, top: 0, width: 800, height: 600 };

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  const nodeB = sim.addNode({ id: 'B', getBounds: () => boundsB });

  nodeA.start();
  nodeB.start();
  sim.runFor(300, 16);

  // Ensure peers are known so A can handoff and create a ghost.
  assert.ok(nodeA.peers.has('B'), 'A should know B');

  // Place ball near right edge moving right slowly so ghost lasts long enough.
  nodeA.ball = { x: 800 - 20 - 1, y: 200, vx: 50, vy: 0, r: 20 };
  sim.runFor(120, 16);

  assert.equal(nodeA.ball, null, 'A should have handed off the ball');
  assert.ok(nodeA.ghost, 'A should have a ghost (slow crossing)');

  // B sends reset with newer epoch; A should drop ball+ghost on receive.
  nodeB.resetAndSpawn({ x: 300, y: 250, vx: -100, vy: 60, r: 20 });
  sim.runFor(100, 16);

  assert.equal(nodeA.ball, null, 'A ball should be deleted by newer epoch reset');
  assert.equal(nodeA.ghost, null, 'A ghost should be deleted by newer epoch reset');
});

// Test 7: P1 - do not hand off when ball Y is outside shared vertical corridor
test('does not hand off when ball global Y is outside neighbour visible corridor (bounces instead)', () => {
  const sim = makeSim({ seed: 201, minLatency: 3, maxLatency: 7 });

  // A: top 0, height 800. B: top 500, height 600. Overlap is 300px (>=40) so windows are adjacent.
  const boundsA = { left: 0, top: 0, width: 800, height: 800 };
  const boundsB = { left: 808, top: 500, width: 800, height: 600 }; // 8px gap

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  const nodeB = sim.addNode({ id: 'B', getBounds: () => boundsB });

  nodeA.start();
  nodeB.start();
  sim.runFor(300, 16);

  assert.ok(nodeA.peers.has('B'), 'A should know B');
  assert.ok(nodeB.peers.has('A'), 'B should know A');

  // Ball is at local y=100 in A (global y=100). B visible corridor starts at global 500+r.
  // So this ball must NOT be handed off; it should bounce on A's right wall.
  nodeA.ball = { x: 800 - 20 - 1, y: 100, vx: 250, vy: 0, r: 20 };
  nodeB.ball = null;

  let handoffCount = 0;
  const originalPost = sim.bus.post.bind(sim.bus);
  sim.bus.post = (msg) => {
    if (msg && msg.type === 'handoff' && msg.from === 'A') handoffCount++;
    return originalPost(msg);
  };

  sim.runFor(300, 16);

  assert.equal(handoffCount, 0, 'No handoff should be sent when Y is outside shared corridor');
  assert.ok(nodeA.ball, 'A should keep the ball');
  assert.ok(nodeA.ball.vx < 0, `Ball should bounce left, got vx=${nodeA.ball.vx}`);
  assert.equal(nodeB.ball, null, 'B should not receive ball');
});

// Test 8: handoff allowed when ball Y is inside shared vertical corridor
test('hands off when ball global Y is inside shared vertical corridor', () => {
  const sim = makeSim({ seed: 202, minLatency: 3, maxLatency: 7 });

  // Same windows as test 7, but ball is inside overlap.
  const boundsA = { left: 0, top: 0, width: 800, height: 800 };
  const boundsB = { left: 808, top: 500, width: 800, height: 600 }; // 8px gap

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  const nodeB = sim.addNode({ id: 'B', getBounds: () => boundsB });

  nodeA.start();
  nodeB.start();
  sim.runFor(300, 16);

  // Global y=600 is inside B's visible area (500..1100). A local y=600.
  nodeA.ball = { x: 800 - 20 - 1, y: 600, vx: 250, vy: 0, r: 20 };
  nodeB.ball = null;

  sim.runFor(1000, 16);

  assert.equal(nodeA.ball, null, 'A should hand off the ball');
  assert.ok(nodeB.ball, 'B should receive the ball');
  // Global y should be preserved: B local y = 600 - 500 = 100
  assert.ok(approx(nodeB.ball.y, 100), `Expected B local y 100, got ${nodeB.ball.y}`);
});

// Test 9: simultaneous reset collision resolves to one ball (epoch tie-break)
test('simultaneous reset collision resolves to a single ball (deterministic tie-break)', () => {
  const sim = makeSim({ seed: 303, minLatency: 3, maxLatency: 7 });

  const boundsA = { left: 0, top: 0, width: 800, height: 600 };
  const boundsB = { left: 808, top: 0, width: 800, height: 600 };

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  const nodeB = sim.addNode({ id: 'B', getBounds: () => boundsB });

  nodeA.start();
  nodeB.start();
  sim.runFor(300, 16);

  // Both reset at nearly the same moment (same epoch number).
  nodeA.resetAndSpawn({ x: 200, y: 200, vx: 100, vy: 0, r: 20 });
  nodeB.resetAndSpawn({ x: 300, y: 300, vx: -100, vy: 0, r: 20 });

  // Deliver reset messages.
  sim.runFor(200, 16);

  const total = (nodeA.ball ? 1 : 0) + (nodeB.ball ? 1 : 0);
  assert.equal(total, 1, `Expected exactly 1 ball after simultaneous reset, got ${total}`);
});

// Test 10: reclaim ball when peer disappears before ACK (handoff in flight)
test('reclaims ball when peer disappears before ACK after handoff', () => {
  const sim = makeSim({ seed: 404, minLatency: 3, maxLatency: 7 });

  const boundsA = { left: 0, top: 0, width: 800, height: 600 };
  const boundsB = { left: 808, top: 0, width: 800, height: 600 };

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  const nodeB = sim.addNode({ id: 'B', getBounds: () => boundsB });

  nodeA.start();
  nodeB.start();
  sim.runFor(300, 16);

  // Ensure peer known.
  assert.ok(nodeA.peers.has('B'), 'A should know B');

  // Trigger handoff from A to B.
  nodeA.ball = { x: 800 - 20 - 1, y: 200, vx: 200, vy: 0, r: 20 };

  // Run just enough for A to emit handoff but before B's ACK can be processed reliably.
  sim.tick(32); // A ticks, detects handoff, posts handoff
  assert.equal(nodeA.ball, null, 'A should have handed off');
  assert.ok(nodeA.pendingHandoff, 'A should have pending handoff');

  // Simulate B disappearing: stop ticking B and drop any queued B messages (including ACK).
  sim.bus.queue = sim.bus.queue.filter((item) => !(item.msg && item.msg.from === 'B'));
  const bIndex = sim.nodes.indexOf(nodeB);
  if (bIndex >= 0) sim.nodes.splice(bIndex, 1);

  // Advance past timeout so A reclaims.
  sim.runFor(2000, 16);

  assert.equal(nodeA.peers.has('B'), false, 'B should have timed out');
  assert.ok(nodeA.ball, 'A should reclaim the ball after peer timeout');
  assert.equal(nodeA.pendingHandoff, null, 'Pending handoff should be cleared after reclaim');
});

// Test 11: stale handoff from older epoch is ignored after reset
test('stale handoff from older epoch is ignored after reset', () => {
  const sim = makeSim({ seed: 505, minLatency: 3, maxLatency: 7 });

  const boundsA = { left: 0, top: 0, width: 800, height: 600 };
  const boundsB = { left: 808, top: 0, width: 800, height: 600 };

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  const nodeB = sim.addNode({ id: 'B', getBounds: () => boundsB });

  nodeA.start();
  nodeB.start();
  sim.runFor(300, 16);

  // B resets to epoch 1.
  nodeB.resetAndSpawn({ x: 300, y: 300, vx: -100, vy: 0, r: 20 });
  sim.runFor(100, 16);

  // B (epoch 1) receives a stale handoff from epoch 0.
  nodeB.ball = null;
  nodeB.receive({
    type: 'handoff',
    from: 'A',
    tid: 'stale-old-epoch-2',
    gx: 100,
    gy: 200,
    vx: 120,
    vy: 0,
    r: 20,
    epoch: 0,
    epochBy: 'A',
  });

  assert.equal(nodeB.ball, null, 'B should ignore stale handoff from older epoch');
});

// Test 12: leftward handoff also works (symmetry)
test('leftward handoff transfers ball to left neighbour with preserved global Y', () => {
  const sim = makeSim({ seed: 606, minLatency: 3, maxLatency: 7 });

  const boundsA = { left: 808, top: 100, width: 800, height: 600 }; // right window
  const boundsB = { left: 0, top: 140, width: 800, height: 600 };   // left window

  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  const nodeB = sim.addNode({ id: 'B', getBounds: () => boundsB });

  nodeA.start();
  nodeB.start();
  sim.runFor(300, 16);

  // Ball near left edge of A moving left.
  nodeA.ball = { x: 1, y: 250, vx: -250, vy: 0, r: 20 };
  nodeB.ball = null;
  sim.runFor(1000, 16);

  assert.equal(nodeA.ball, null, 'A should hand off left');
  assert.ok(nodeB.ball, 'B should receive ball');
  // global Y = 100+250=350; B local = 350-140 = 210
  assert.ok(approx(nodeB.ball.y, 210), `Expected B local y 210, got ${nodeB.ball.y}`);
  assert.ok(nodeB.ball.vx < 0, 'Velocity direction should be preserved');
});

// Test 13: malformed bounds messages are ignored (no crash, no bad peer)
test('malformed bounds messages are ignored safely', () => {
  const sim = makeSim({ seed: 707, minLatency: 3, maxLatency: 7 });
  const boundsA = { left: 0, top: 0, width: 800, height: 600 };
  const nodeA = sim.addNode({ id: 'A', getBounds: () => boundsA });
  nodeA.start();
  sim.runFor(50, 16);

  // Missing/invalid bounds should not create a usable peer bounds entry.
  nodeA.receive({ type: 'bounds', from: 'BAD1', bounds: { left: NaN, top: 0, width: 800, height: 600 } });
  nodeA.receive({ type: 'bounds', from: 'BAD2', bounds: { left: 0, top: 0, width: 0, height: 600 } });
  nodeA.receive({ type: 'bounds', from: 'BAD3', bounds: { left: 0, top: 0, width: -1, height: 600 } });
  nodeA.receive({ type: 'bounds', from: 'BAD4', bounds: null });

  assert.equal(nodeA.peers.get('BAD1')?.bounds ?? null, null, 'NaN bounds should be ignored');
  assert.equal(nodeA.peers.get('BAD2')?.bounds ?? null, null, 'Zero-size bounds should be ignored');
  assert.equal(nodeA.peers.get('BAD3')?.bounds ?? null, null, 'Negative-size bounds should be ignored');
  assert.equal(nodeA.peers.get('BAD4')?.bounds ?? null, null, 'Null bounds should be ignored');
});

console.log(`\n=== RESULTS: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
