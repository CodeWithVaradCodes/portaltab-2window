# PortalTab (2-Window Edition) — Script Wars 2026

PortalTab is a pure Vanilla HTML/CSS/JavaScript demo where a moving ball seamlessly travels between two side-by-side browser windows. The simulation core is DOM-free and testable in Node; the browser UI only wires DOM/events to the core.

## Live demo / deployment

- **GitHub repo:** https://github.com/CodeWithVaradCodes/portaltab-2window
- **GitHub Pages:** https://codewithvaradcodes.github.io/portaltab-2window/

## Screenshots

Captured from `http://localhost:8080/` on 2026-12-20. Console errors: 0 (checked via browser console after load). Two-tab BC smoke also confirmed peer discovery (`connected (1)...`) with 0 console errors.

<!-- Demo embed (add file as screenshots/portaltab-demo.gif or .mp4): -->
<!-- ![PortalTab real two-window demo](screenshots/portaltab-demo.gif) -->

![PortalTab main view](screenshots/ui-main.png)

![PortalTab second tab connected peer (BroadcastChannel discovery)](screenshots/ui-connected-peer.png)

![PortalTab debug HUD open (D)](screenshots/ui-debug-hud.png)

## Setup (open two side-by-side windows)

1. Serve this folder over **localhost** or **HTTPS** (ES modules + BroadcastChannel require a served context).
   - Example: `npx serve .`
   - Or: `python -m http.server 8080`
2. Open the served URL in **two browser windows** (same browser, same profile).
3. Place the windows side-by-side (left/right) so their viewports are adjacent.
4. Click once inside each window (mouse event calibrates viewport screen coordinates).
5. Use **“Reset / Spawn Ball”** if needed (a new window also auto-spawns only if nobody replies within 250ms).

**Notes**
- Use the same browser profile. **Do not use incognito/private mode**.
- Press **`D`** to toggle the debug HUD (bounds, peer bounds, gap/overlap, calibration offsets).
- Click and flick the ball to launch it (pointer capture, velocity from last ~80ms samples, clamped to 3500 px/s).

## Files

- `index.html` — static page shell (canvas, HUD, debug HUD, reset button)
- `style.css` — styles (HUD, glowing portal edges, layout)
- `core.js` — DOM-free simulation core (required exports; runs in Node and browser)
- `main.js` — browser glue (BroadcastChannel, rAF, DPR canvas, calibration, pointer flick, HUD wiring)
- `test.mjs` — Node tests (`node:assert/strict`)

## Run tests

```bash
node test.mjs
```

Prints `PASS/FAIL` per test and exits non-zero on failure.

## README Questions (required)

### Question 01
**What exact values are you sending over BroadcastChannel when the ball crosses over? If Window B is placed slightly lower than Window A on my screen, show me where you adjust the ball's y position so it lines up.**

When `stepBall(ball, dt, view, neighbours, state)` detects a valid handoff (leading edge reached viewport edge, moving toward a valid neighbour, no cooldown, no pending handoff), it returns a handoff payload with global screen coordinates computed via `toGlobal(view, {x,y})` (`gx = localX + view.left`, `gy = localY + view.top`).

In the same synchronous call, `createNode(...).tick()` executes the handoff (`executeHandoff`) and posts **one** BroadcastChannel message:

```js
{
  type: 'handoff',
  from: nodeId,
  tid,
  gx,   // global screen X (px)
  gy,   // global screen Y (px)
  vx,   // velocity X (px/s)
  vy,   // velocity Y (px/s)
  r,    // ball radius (extra field)
  epoch,   // reset epoch number (stale-handoff guard)
  epochBy  // epoch writer id (tie-break / stale-handoff guard)
}
```

If Window B is lower on screen (e.g. A top=80, B top=137), the receiver adjusts Y in `createNode(...)`’s `handleHandoff(msg)` by converting global -> local using `toLocal(view, {x: msg.gx, y: msg.gy})`:

- `localX = gx - view.left`
- `localY = gy - view.top`  (**this is the alignment fix**)

Example from tests: A local `y=300` with A top `80` => `gy=380`; B receives and computes `localY = 380 - 137 = 243`, so the ball lines up visually at the same screen height.

### Question 02
**Walk me through the exact frame where the ball hits the portal edge. How do you stop the first window from sending multiple handoff messages and spawning duplicate balls?**

On each `requestAnimationFrame` frame, `main.js` computes `dt`, polls/broadcasts bounds on change, then calls `node.tick(dtSeconds)`. Inside `tick()`, `createNode(...)`:

1. Sweeps peers by local receive time (heartbeat timeout) and sends heartbeat bounds on schedule.
2. Calls `stepBall(ball, dt, view, neighbours, state)` with current local ball state and adjacent neighbours from `findNeighbour(...)`.
3. If the leading edge crosses the edge toward a valid neighbour, the ball's global Y is inside the shared visible vertical corridor (`max(topA,topB)+r .. min(bottomA,bottomB)-r`), and `cooldownRemaining <= 0` with no `pendingHandoff`, `stepBall(...)` returns `{ ball: null, handoff: {gx,gy,vx,vy,...} }`.
4. In the same synchronous tick, `executeHandoff(...)`:
   - creates a unique `tid`
   - creates a collision-free local ghost (linear, ~`(2r+gap)/|vx|` seconds)
   - sets `ball = null`
   - sets `pendingHandoff = { tid, targetId, ... }`
   - sets `cooldownRemaining = COOLDOWN_MS` (150ms)
   - posts exactly one `handoff` message

This prevents duplicate sends because subsequent frames see `pendingHandoff` set / ball null / cooldown active, so `stepBall(...)` will not trigger another handoff.

On the receiver side, `handleHandoff(msg)` ignores any `tid` already in `seenTids` (so the same handoff delivered twice creates one ball), converts global->local with `toLocal(...)`, spawns the ball locally, and posts `{type:'ack', tid}`. The sender clears pending state on ack; it only reclaims an unacked ball if the peer timed out (`PEER_TIMEOUT_MS`), never on a slow ack.

## Geometry calibration note

Browser APIs don’t expose the true viewport origin directly. `main.js` calibrates it from mouse events:

- `ox = e.screenX - e.clientX`
- `oy = e.screenY - e.clientY`

It stores the offset from `window.screenX/window.screenY` in localStorage (try/catch) so movement stays accurate after calibration. Before the first mouse event it falls back to:

- `left = screenX + (outerWidth - innerWidth) / 2`
- `top = screenY + (outerHeight - innerHeight)`

This is used by `getViewportBounds()` -> `createNode(...getBounds)` and is critical for `toGlobal()/toLocal()` and `findNeighbour()` gap/overlap math.

## Known limitations

- The receiver clamps the ball fully inside its viewport on arrival (`core.js` `handleHandoff`), so at very low speeds the ball appears about `2r+gap` ahead of where it left while the sender's ghost fades.
- If the window holding the ball is closed, the ball is lost; use **Reset / Spawn Ball**.
- Windows must be the same browser profile and not incognito; click each window once to calibrate.
