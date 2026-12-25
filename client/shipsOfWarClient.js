/**
 * Ships of War — Colyseus 0.18 Client Integration Helper (GDevelop / JS SDK)
 *
 * Uses the standard Colyseus 0.18 `Callbacks.get(room)` API (re-exported from
 * `@colyseus/sdk` and `@colyseus/schema`) to subscribe to schema updates and
 * smooth 20 Hz server patches into 60/120 Hz visual transforms.
 *
 * Note on 0.18 prediction vs. this helper:
 * - The server runs a fixed 60 Hz accumulator (`setFixedTimestep`), broadcasts
 *   snapshots at 20 Hz (`patchRate = 50ms`), and records ship positions with
 *   `allowRewindState({ maxRewindMs: 500 })`.
 * - Because clients currently send JSON `"input"` / `"fire"` messages (easy to
 *   wire in GDevelop JS events), this helper uses snapshot interpolation and
 *   shortest-arc degree lerping. Upgrading to `@colyseus/sdk`'s `Predict` /
 *   `Reconciler` or `rewind.lastSeenBy(sid)` later requires declaring a flat
 *   input Schema with `room.defineInput(InputSchema)` on the server.
 *
 * Example usage in a GDevelop JS Code Event (or browser app):
 *
 *   import { Client } from "@colyseus/sdk";
 *   import { createShipsOfWarSync } from "./shipsOfWarClient.js";
 *
 *   const client = new Client("ws://localhost:2567");
 *   const room = await client.joinOrCreate("game");
 *   const sync = createShipsOfWarSync(room, {
 *     onShipAdded(sessionId, visual) { // spawn GDevelop ship sprite },
 *     onShipRemoved(sessionId) { // delete GDevelop ship sprite },
 *     onCannonballAdded(id, visual) { // spawn GDevelop cannonball sprite },
 *     onCannonballRemoved(id) { // delete GDevelop cannonball sprite },
 *     onPhaseChange(phase) { // update HUD / round banner },
 *     onScoreChange({ round, redW, greenW, winner }) { // update scoreboard },
 *   });
 *
 *   // Every frame (e.g. GDevelop dt = runtimeScene.getElapsedTime() / 1000):
 *   sync.update(dt);
 *   for (const [sessionId, ship] of sync.ships) {
 *     // Apply ship.x, ship.y, ship.angle (already in GDevelop degrees!)
 *   }
 *   for (const [id, ball] of sync.cannonballs) {
 *     // Apply ball.x, ball.y
 *   }
 *
 *   // On input changes / button presses:
 *   sync.sendInput({ left, right, up });
 *   sync.sendFire("left"); // or "right"
 *
 *   // On scene exit:
 *   sync.dispose();
 */

import { Callbacks } from "@colyseus/sdk";

const DEFAULT_LERP_RATE = 14; // Higher = snappier tracking, lower = smoother
const DEFAULT_SNAP_DISTANCE = 200; // Teleport threshold (e.g., round reset to spawn)

function lerp(current, target, alpha) {
  return current + (target - current) * alpha;
}

/**
 * Shortest-arc linear interpolation for GDevelop angles in degrees [0, 360).
 * Avoids spinning 350 degrees when crossing the 0/360 seam.
 */
export function lerpAngleDeg(current, target, alpha) {
  const delta = ((target - current + 540) % 360) - 180;
  return (((current + delta * alpha) % 360) + 360) % 360;
}

export function createShipsOfWarSync(room, handlers = {}, options = {}) {
  const lerpRate = options.lerpRate ?? DEFAULT_LERP_RATE;
  const snapDistanceSq = (options.snapDistance ?? DEFAULT_SNAP_DISTANCE) ** 2;

  const callbacks = Callbacks.get(room);
  const unsubscribers = [];

  /** Rendered (interpolated) ship transforms keyed by sessionId. */
  const ships = new Map();
  /** Rendered (interpolated) cannonball transforms keyed by cannonball id. */
  const cannonballs = new Map();

  const score = { round: 1, redW: 0, greenW: 0, winner: "" };

  function emitScore() {
    handlers.onScoreChange?.({ ...score });
  }

  function snapAll() {
    for (const entry of ships.values()) {
      entry.x = entry.targetX;
      entry.y = entry.targetY;
      entry.angle = entry.targetAngle;
    }
    for (const entry of cannonballs.values()) {
      entry.x = entry.targetX;
      entry.y = entry.targetY;
    }
  }

  // Room-level state listeners
  unsubscribers.push(
    callbacks.listen("phase", (phase, previousPhase) => {
      // Snap ships back to spawn coordinates when a new round begins.
      if (previousPhase === "round_over" && phase === "playing") {
        snapAll();
      }
      handlers.onPhaseChange?.(phase, previousPhase);
    })
  );

  unsubscribers.push(
    callbacks.listen("round", (round) => {
      score.round = round;
      emitScore();
    }),
    callbacks.listen("redW", (redW) => {
      score.redW = redW;
      emitScore();
    }),
    callbacks.listen("greenW", (greenW) => {
      score.greenW = greenW;
      emitScore();
    }),
    callbacks.listen("winner", (winner) => {
      score.winner = winner;
      emitScore();
    })
  );

  // Ships (MapSchema<ShipState>)
  unsubscribers.push(
    callbacks.onAdd("players", (ship, sessionId) => {
      const visual = {
        sessionId,
        team: ship.team,
        x: ship.x,
        y: ship.y,
        angle: ship.angle,
        targetX: ship.x,
        targetY: ship.y,
        targetAngle: ship.angle,
        hp: ship.hp,
        fireLeftReady: ship.fireLeftReady,
        fireRightReady: ship.fireRightReady,
        alive: ship.alive,
      };
      ships.set(sessionId, visual);

      // Update interpolation targets whenever the server sends a patch
      unsubscribers.push(
        callbacks.onChange(ship, () => {
          const dx = ship.x - visual.x;
          const dy = ship.y - visual.y;
          visual.team = ship.team;
          visual.targetX = ship.x;
          visual.targetY = ship.y;
          visual.targetAngle = ship.angle;
          visual.hp = ship.hp;
          visual.fireLeftReady = ship.fireLeftReady;
          visual.fireRightReady = ship.fireRightReady;
          visual.alive = ship.alive;

          // Snap immediately on large teleports (e.g., respawn/round reset)
          if (dx * dx + dy * dy > snapDistanceSq) {
            visual.x = ship.x;
            visual.y = ship.y;
            visual.angle = ship.angle;
          }
        })
      );

      handlers.onShipAdded?.(sessionId, visual);
    })
  );

  unsubscribers.push(
    callbacks.onRemove("players", (_ship, sessionId) => {
      ships.delete(sessionId);
      handlers.onShipRemoved?.(sessionId);
    })
  );

  // Cannonballs (MapSchema<CannonballState>)
  unsubscribers.push(
    callbacks.onAdd("cannonballs", (ball, id) => {
      const visual = {
        id,
        ownerTeam: ball.ownerTeam,
        ownerSessionId: ball.ownerSessionId,
        x: ball.x,
        y: ball.y,
        targetX: ball.x,
        targetY: ball.y,
        vx: ball.vx,
        vy: ball.vy,
        life: ball.life,
      };
      cannonballs.set(id, visual);

      unsubscribers.push(
        callbacks.onChange(ball, () => {
          visual.targetX = ball.x;
          visual.targetY = ball.y;
          visual.vx = ball.vx;
          visual.vy = ball.vy;
          visual.life = ball.life;
        })
      );

      handlers.onCannonballAdded?.(id, visual);
    })
  );

  unsubscribers.push(
    callbacks.onRemove("cannonballs", (_ball, id) => {
      cannonballs.delete(id);
      handlers.onCannonballRemoved?.(id);
    })
  );

  /**
   * Call once per render frame with delta time in seconds.
   * Ships ease smoothly toward the latest server snapshot; cannonballs combine
   * dead-reckoning velocity with gentle correction toward the server position.
   */
  function update(dt) {
    if (dt <= 0) {
      return;
    }
    const alpha = 1 - Math.exp(-lerpRate * dt);

    for (const ship of ships.values()) {
      ship.x = lerp(ship.x, ship.targetX, alpha);
      ship.y = lerp(ship.y, ship.targetY, alpha);
      ship.angle = lerpAngleDeg(ship.angle, ship.targetAngle, alpha);
    }

    for (const ball of cannonballs.values()) {
      // Advance along authoritative velocity between 20 Hz patches
      ball.targetX += ball.vx * dt;
      ball.targetY += ball.vy * dt;
      ball.x = lerp(ball.x, ball.targetX, alpha);
      ball.y = lerp(ball.y, ball.targetY, alpha);
    }
  }

  function sendInput({ left = false, right = false, up = false } = {}) {
    room.send("input", {
      left: Boolean(left),
      right: Boolean(right),
      up: Boolean(up),
    });
  }

  function sendFire(side) {
    if (side !== "left" && side !== "right") {
      return;
    }
    room.send("fire", { side });
  }

  function dispose() {
    for (const unsubscribe of unsubscribers) {
      try {
        unsubscribe();
      } catch {
        // Ignore already-detached callbacks
      }
    }
    unsubscribers.length = 0;
    ships.clear();
    cannonballs.clear();
  }

  return {
    ships,
    cannonballs,
    score,
    update,
    snapAll,
    sendInput,
    sendFire,
    dispose,
  };
}
