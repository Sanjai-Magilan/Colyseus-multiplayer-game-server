/**
 * Ships of War — Colyseus 0.18 Client Integration Helper (GDevelop / Browser / JS SDK)
 *
 * Uses the standard Colyseus 0.18 `Callbacks.get(room)` API (re-exported from
 * `@colyseus/sdk` and `@colyseus/schema`) to subscribe to schema updates and
 * smooth 20 Hz server patches into 60/120 Hz visual transforms.
 *
 * Note on 0.18 prediction vs. this helper:
 * - The server runs a fixed 60 Hz accumulator (`setFixedTimestep`), broadcasts
 *   snapshots at 20 Hz (`patchRate = 50ms`), and records ship positions with
 *   `allowRewindState({ maxRewindMs: 500 })`.
 * - Because clients send JSON `"input"` / `"fire"` messages (easy to wire in
 *   GDevelop JS events), this helper uses snapshot interpolation and shortest-arc
 *   degree lerping. Upgrading to `@colyseus/sdk`'s `Predict` / `Reconciler` or
 *   `rewind.lastSeenBy(sid)` later requires declaring a flat input Schema with
 *   `room.defineInput(InputSchema)` on the server.
 *
 * ---------------------------------------------------------------------------
 * GDevelop JavaScript Event-Sheet Quickstart
 * ---------------------------------------------------------------------------
 *
 * // 1) At scene start (once): Login -> List Rooms -> Join existing Room-1..Room-4
 * import {
 *   loginGuest,
 *   fetchRooms,
 *   connectToGame,
 *   reconnect,
 *   createShipsOfWarSync,
 *   getShipAnimationState,
 * } from "./shipsOfWarClient.js";
 *
 * const { token } = await loginGuest("http://localhost:2567", "Captain");
 * const rooms = await fetchRooms("http://localhost:2567");
 * const openRoom = rooms.find((r) => !r.locked);
 * const room = await connectToGame("http://localhost:2567", {
 *   token,
 *   roomId: openRoom?.roomId, // or omit to auto-join any open "game" room
 * });
 * const sync = createShipsOfWarSync(room, {
 *   onShipAdded(sessionId, visual) { // create Red or Green sprite },
 *   onShipRemoved(sessionId) { // delete sprite matching sessionId },
 *   onCannonballAdded(id, visual) { // create Cannon_ball sprite },
 *   onCannonballRemoved(id) { // delete Cannon_ball sprite matching id },
 *   onPhaseChange(phase) { // update HUD / round banner },
 *   onScoreChange({ round, redW, greenW, winner }) { // update scoreboard },
 * });
 *
 * // On unexpected drop, reconnect with the saved token:
 * // const restoredRoom = await reconnect("http://localhost:2567", room.reconnectionToken);
 *
 * // 2) Every frame (GDevelop dt = runtimeScene.getElapsedTime() / 1000):
 * sync.update(dt);
 *
 * for (const [, ship] of sync.ships) {
 *   const obj = ship.team === "red" ? redShipObj : greenShipObj;
 *   obj.setX(ship.x);
 *   obj.setY(ship.y);
 *   obj.setAngle(ship.angle); // Already in GDevelop degrees [0, 360)!
 *   // HP animation state: normal (>= 7), damage1 (4..6), damage2 (1..3), dead (<= 0)
 *   obj.setAnimationName(getShipAnimationState(ship.hp));
 * }
 *
 * for (const [id, ball] of sync.cannonballs) {
 *   const ballObj = cannonballObjs.get(id);
 *   if (ballObj) {
 *     ballObj.setX(ball.x);
 *     ballObj.setY(ball.y);
 *   }
 * }
 *
 * // 3) Send controls / fire broadsides / clean up on scene exit:
 * sync.sendInput({ left, right, up });
 * sync.sendFire("left"); // or "right"
 * // sync.dispose();
 */

import { Client, Callbacks } from "@colyseus/sdk";

const DEFAULT_LERP_RATE = 14; // Higher = snappier tracking, lower = smoother
const DEFAULT_SNAP_DISTANCE = 200; // Teleport threshold (e.g., round reset to spawn)

let savedSession = null;
let lastReconnectionToken = null;

function lerp(current, target, alpha) {
  return current + (target - current) * alpha;
}

function toHttpUrl(serverUrl) {
  const normalized = String(serverUrl || "http://localhost:2567").trim().replace(/\/+$/, "");
  if (normalized.startsWith("wss://")) return `https://${normalized.slice(6)}`;
  if (normalized.startsWith("ws://")) return `http://${normalized.slice(5)}`;
  return normalized;
}

function toWsUrl(serverUrl) {
  const normalized = String(serverUrl || "http://localhost:2567").trim().replace(/\/+$/, "");
  if (normalized.startsWith("https://")) return `wss://${normalized.slice(8)}`;
  if (normalized.startsWith("http://")) return `ws://${normalized.slice(7)}`;
  return normalized;
}

/**
 * Shortest-arc linear interpolation for GDevelop angles in degrees [0, 360).
 * Avoids spinning 350 degrees when crossing the 0/360 seam.
 */
export function lerpAngleDeg(current, target, alpha) {
  const delta = ((target - current + 540) % 360) - 180;
  return (((current + delta * alpha) % 360) + 360) % 360;
}

/**
 * Map authoritative ship HP to GDevelop sprite animation name:
 *   normal: >= 7, damage1: 4..6, damage2: 1..3, dead: <= 0
 */
export function getShipAnimationState(hp) {
  if (hp <= 0) return "dead";
  if (hp <= 3) return "damage2";
  if (hp <= 6) return "damage1";
  return "normal";
}

/** Returns the cached `{ token, player }` session from `loginGuest()`, or null. */
export function getSession() {
  return savedSession ? { ...savedSession, player: { ...savedSession.player } } : null;
}

/** Clears the cached guest session. */
export function clearSession() {
  savedSession = null;
}

/** Returns the most recent `room.reconnectionToken` saved by `connectToGame()`/`reconnect()`. */
export function getLastReconnectionToken() {
  return lastReconnectionToken;
}

/**
 * Authenticate as a guest player via `POST /api/auth/guest`.
 * Stores `{ token, player }` in memory and returns it.
 */
export async function loginGuest(serverUrl, displayName = "Guest") {
  const httpUrl = toHttpUrl(serverUrl);
  const response = await fetch(`${httpUrl}/api/auth/guest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ displayName }),
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok || !data?.token || !data?.player) {
    const message = data?.error || data?.message || `Guest login failed (HTTP ${response.status})`;
    throw new Error(message);
  }

  savedSession = { token: data.token, player: data.player };
  return getSession();
}

/**
 * Query active `"game"` rooms (Room-1..Room-4) from `GET /api/rooms`
 * with `{ roomId, roomName, phase, playerCount, maxClients, locked }`.
 */
export async function fetchRooms(serverUrl) {
  const httpUrl = toHttpUrl(serverUrl);
  const response = await fetch(`${httpUrl}/api/rooms`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok || !Array.isArray(data?.rooms)) {
    const message = data?.error || data?.message || `Failed to fetch rooms (HTTP ${response.status})`;
    throw new Error(message);
  }

  return data.rooms;
}

/**
 * Join an existing `"game"` room (never creates a 5th room).
 * Saves `room.reconnectionToken` for `reconnect()`.
 */
export async function connectToGame(serverUrl, { token, roomId, roomName } = {}) {
  const client = new Client(toWsUrl(serverUrl));
  const joinOptions = {};

  if (token !== undefined) {
    joinOptions.token = token;
  } else if (savedSession?.token) {
    joinOptions.token = savedSession.token;
  }

  let targetRoomId = roomId;
  if (!targetRoomId && roomName) {
    const rooms = await fetchRooms(serverUrl);
    const match = rooms.find((r) => r.roomName === roomName);
    if (!match) {
      throw new Error(`Room "${roomName}" not found`);
    }
    if (match.locked || match.playerCount >= match.maxClients) {
      throw new Error(`Room "${roomName}" is full`);
    }
    targetRoomId = match.roomId;
  }

  const room = targetRoomId
    ? await client.joinById(targetRoomId, joinOptions)
    : await client.join("game", joinOptions);

  lastReconnectionToken = room.reconnectionToken || null;
  return room;
}

/**
 * Reconnect to a previously joined room using a saved `reconnectionToken`.
 */
export async function reconnect(serverUrl, reconnectionToken = lastReconnectionToken) {
  if (!reconnectionToken) {
    throw new Error("No reconnectionToken available");
  }
  const client = new Client(toWsUrl(serverUrl));
  const room = await client.reconnect(reconnectionToken);
  lastReconnectionToken = room.reconnectionToken || reconnectionToken;
  return room;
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
        animationState: getShipAnimationState(ship.hp),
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
          visual.animationState = getShipAnimationState(ship.hp);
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
