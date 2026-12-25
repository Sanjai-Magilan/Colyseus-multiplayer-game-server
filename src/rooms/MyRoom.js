import { Room, CloseCode, ServerError, ErrorCode, matchMaker, JWT } from "colyseus";
import { MyRoomState, ShipState, CannonballState } from "./schema/MyRoomState.js";
import { DEFAULT_LIVE_CONFIG, gameData } from "../db/gameData.js";

export const ARENA_WIDTH = 1280;
export const ARENA_HEIGHT = 720;
export const SHIP_MAX_HP = 10;
export const SHIP_RADIUS = 28;
export const CANNONBALL_RADIUS = 6;
export const HIT_RADIUS = SHIP_RADIUS + CANNONBALL_RADIUS;
export const TURN_SPEED_DEG = 50;
export const THRUST_SPEED = 100;
export const CANNONBALL_SPEED = 150;
export const CANNONBALL_MAX_LIFE = 8;
export const FIRE_COOLDOWN_MS = 3000;
export const ROUND_OVER_DELAY_MS = 1500;
export const WINS_TO_MATCH = 2;
/** Fixed server simulation rate (Hz) used by Colyseus 0.18 `setFixedTimestep`. */
export const TICK_RATE = 60;
/** State patch broadcast interval (ms) — 20 Hz snapshots for client interpolation. */
export const PATCH_RATE_MS = 50;
/** Built-in Colyseus 0.18 rewind buffer duration (ms) snapshotted per patch. */
export const REWIND_MAX_MS = 500;
/** Reconnection grace window (seconds) for unconsented disconnects. */
export const RECONNECTION_SECONDS = 20;
const DEG_TO_RAD = Math.PI / 180;
const BROADSIDE_OFFSETS = [-20, 0, 20];

const SPAWN_POSITIONS = {
  red: { x: 200, y: 360, angle: 0 },
  green: { x: 1080, y: 360, angle: 180 },
};

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizeDegrees(angle) {
  return ((angle % 360) + 360) % 360;
}

function sanitizeDisplayName(value) {
  if (typeof value !== "string") return "Guest";
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 32) : "Guest";
}

export class MyRoom extends Room {
  maxClients = 2;
  autoDispose = false;
  /** Decoupled 20 Hz snapshot broadcasts; clients interpolate between patches. */
  patchRate = PATCH_RATE_MS;
  /** Colyseus 0.18: batch outgoing messages/patches produced within a tick into one socket write. */
  autoBatchMessages = true;
  state = new MyRoomState();

  inputs = new Map();
  cooldownTimers = new Map();
  playerIdentities = new Map();
  nextCannonballId = 0;
  roundResetTimer = null;
  rewind = null;
  reconnectionSeconds = RECONNECTION_SECONDS;
  liveConfig = { ...DEFAULT_LIVE_CONFIG };
  matchRecorded = false;

  /**
   * Optional guest/token-based authentication (Colyseus 0.18 static `onAuth`).
   * - If a token is explicitly supplied (via Authorization Bearer header or
   *   join option `token`), verify it with `@colyseus/auth` `JWT.verify` and
   *   reject invalid/expired tokens with ErrorCode.AUTH_FAILED.
   * - If no token is supplied, allow guest join so Playground & unauthenticated
   *   clients continue to work seamlessly.
   */
  static async onAuth(token, options = {}) {
    const suppliedToken =
      typeof token === "string" && token.length > 0
        ? token
        : (typeof options?.token === "string" ? options.token : undefined);

    if (suppliedToken !== undefined) {
      if (suppliedToken.trim().length === 0) {
        throw new ServerError(ErrorCode.AUTH_FAILED, "Invalid authentication token");
      }

      try {
        const decoded = await JWT.verify(suppliedToken);
        const playerId = typeof decoded?.sub === "string" ? decoded.sub : undefined;
        if (!playerId) {
          throw new ServerError(ErrorCode.AUTH_FAILED, "Invalid authentication token");
        }
        const displayName = sanitizeDisplayName(decoded.displayName || options?.displayName);
        const isGuest = decoded.isGuest !== false;
        await gameData.ensurePlayer({ id: playerId, displayName, isGuest });
        return { playerId, displayName, isGuest };
      } catch (err) {
        if (err instanceof ServerError) {
          throw err;
        }
        throw new ServerError(ErrorCode.AUTH_FAILED, "Invalid authentication token");
      }
    }

    return {
      playerId: null,
      displayName: sanitizeDisplayName(options?.displayName),
      isGuest: true,
    };
  }

  messages = {
    yourMessageType: (client, message) => {
      /**
       * Handle "yourMessageType" message.
       */
      console.log(client.sessionId, "sent a message:", message);
    },
  };

  async onCreate(options = {}) {
    /**
     * Called when a new room is created.
     */
    if (options.maxRooms !== undefined) {
      const activeRooms = await matchMaker.query({ name: this.roomName });
      if (activeRooms.length >= options.maxRooms) {
        throw new ServerError(
          ErrorCode.MATCHMAKE_INVALID_CRITERIA,
          `Maximum number of "${this.roomName}" rooms (${options.maxRooms}) reached`
        );
      }
    }

    const roomName = options.roomName || this.roomId;
    this.liveConfig = await gameData.getLiveConfig();
    this.matchRecorded = false;
    this.state.roomName = roomName;
    await this.setMetadata(this.buildMetadata());

    this.onMessage("input", (client, payload) => this.handleInput(client, payload));
    this.onMessage("fire", (client, payload) => this.handleFire(client, payload));

    /**
     * Colyseus 0.18 lag-compensation buffer: automatically records ship
     * x/y/angle on each broadcast (patchRate cadence). Query past states via
     * `this.rewind.at(elapsedTimeMs)`. Using `this.rewind.lastSeenBy(sid)` or
     * SDK `Predict`/`Reconciler` additionally requires switching from JSON
     * "input" messages to a flat Schema via `this.defineInput(InputSchema)`.
     */
    this.rewind = this.allowRewindState({ maxRewindMs: REWIND_MAX_MS });
    this.rewind.attachAll(this.state.players, { fields: ["x", "y", "angle"] });

    /**
     * Colyseus 0.18 fixed-timestep accumulator (replaces deprecated
     * `setSimulationInterval`). Advances simulation in deterministic 1/60s steps.
     */
    this.setFixedTimestep((ctx) => {
      this.stepSimulation(ctx.dt);
    }, TICK_RATE);

    console.log(`Room created: ${roomName}`);
  }

  onJoin(client, options) {
    /**
     * Called when a client joins the room.
     */
    const takenTeams = new Set();
    for (const player of this.state.players.values()) {
      takenTeams.add(player.team);
    }
    const team = takenTeams.has("red") ? "green" : "red";
    const spawn = SPAWN_POSITIONS[team];

    const ship = new ShipState({
      sessionId: client.sessionId,
      team,
      x: spawn.x,
      y: spawn.y,
      angle: spawn.angle,
      hp: this.liveConfig.maxHp,
      fireLeftReady: true,
      fireRightReady: true,
      alive: true,
    });

    const authData = client.auth || {};
    this.playerIdentities.set(client.sessionId, {
      playerId: authData.playerId || `guest_${client.sessionId}`,
      displayName: authData.displayName || "Guest",
      isGuest: authData.isGuest !== false,
      team,
    });

    this.state.players.set(client.sessionId, ship);
    this.inputs.set(client.sessionId, { left: false, right: false, up: false });

    if (this.state.players.size >= 2) {
      this.state.phase = "playing";
    }

    this.syncMetadata();

    console.log(
      `Client ${client.sessionId} joined room ${this.roomId} as ${team} (${this.clients.length}/${this.maxClients})`
    );
  }

  async onLeave(client, code) {
    /**
     * Called when a client leaves the room.
     * In Colyseus 0.18, the second argument is a WebSocket CloseCode number
     * (CloseCode.CONSENTED === 4000 for explicit client.leave()).
     */
    const consented = code === CloseCode.CONSENTED;
    const isActiveRoom =
      code !== CloseCode.SERVER_SHUTDOWN &&
      this.state.players.has(client.sessionId);

    if (!consented && isActiveRoom) {
      // Stop ship drift while waiting for the player to reconnect.
      this.inputs.set(client.sessionId, { left: false, right: false, up: false });
      try {
        await this.allowReconnection(client, this.reconnectionSeconds);
        // Reconnected within grace window: keep existing ShipState, team, HP, and score.
        this.inputs.set(client.sessionId, { left: false, right: false, up: false });
        console.log(`Client ${client.sessionId} reconnected to room ${this.roomId}`);
        return;
      } catch {
        // Reconnection window expired or rejected; fall through to cleanup.
      }
    }

    this.clearCooldownTimers(client.sessionId);
    this.inputs.delete(client.sessionId);
    this.playerIdentities.delete(client.sessionId);
    this.state.players.delete(client.sessionId);

    if (this.state.players.size < 2) {
      this.clearRoundResetTimer();
      this.state.cannonballs.clear();
      this.state.phase = "waiting";
    }

    if (code !== CloseCode.SERVER_SHUTDOWN) {
      this.syncMetadata();
    }

    console.log(`Client ${client.sessionId} left room ${this.roomId}`);
  }

  onDispose() {
    /**
     * Called when the room is disposed.
     */
    this.clearRoundResetTimer();
    this.clearAllCooldownTimers();
    this.inputs.clear();
    this.playerIdentities.clear();
    console.log(`Room ${this.roomId} disposed`);
  }

  handleInput(client, payload) {
    if (this.state.phase !== "playing") {
      return;
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      return;
    }

    const ship = this.state.players.get(client.sessionId);
    if (!ship || !ship.alive) {
      return;
    }

    this.inputs.set(client.sessionId, {
      left: payload.left === true,
      right: payload.right === true,
      up: payload.up === true,
    });
  }

  handleFire(client, payload) {
    if (this.state.phase !== "playing") {
      return;
    }

    const side = typeof payload === "string"
      ? payload
      : (payload !== null && typeof payload === "object" && !Array.isArray(payload)
          ? payload.side
          : undefined);

    if (side !== "left" && side !== "right") {
      return;
    }

    const ship = this.state.players.get(client.sessionId);
    if (!ship || !ship.alive) {
      return;
    }

    const readyField = side === "left" ? "fireLeftReady" : "fireRightReady";
    if (!ship[readyField]) {
      return;
    }

    ship[readyField] = false;
    this.scheduleCooldownReset(client.sessionId, side);

    const fireAngleDeg = side === "left" ? ship.angle : ship.angle + 180;
    const fireRad = fireAngleDeg * DEG_TO_RAD;
    const vx = Math.cos(fireRad) * CANNONBALL_SPEED;
    const vy = Math.sin(fireRad) * CANNONBALL_SPEED;

    const forwardRad = (ship.angle + 90) * DEG_TO_RAD;
    const forwardX = Math.cos(forwardRad);
    const forwardY = Math.sin(forwardRad);

    for (const offset of BROADSIDE_OFFSETS) {
      const id = `cb_${++this.nextCannonballId}`;
      const ball = new CannonballState({
        id,
        ownerTeam: ship.team,
        ownerSessionId: ship.sessionId,
        x: ship.x + forwardX * offset,
        y: ship.y + forwardY * offset,
        vx,
        vy,
        life: 0,
      });
      this.state.cannonballs.set(id, ball);
    }
  }

  stepSimulation(dt) {
    if (this.state.phase !== "playing" || dt <= 0) {
      return;
    }

    // Update living ships from validated inputs
    for (const ship of this.state.players.values()) {
      if (!ship.alive) {
        continue;
      }

      const input = this.inputs.get(ship.sessionId);
      if (!input) {
        continue;
      }

      let angularVelocity = 0;
      if (input.left) angularVelocity -= TURN_SPEED_DEG;
      if (input.right) angularVelocity += TURN_SPEED_DEG;
      if (angularVelocity !== 0) {
        ship.angle = normalizeDegrees(ship.angle + angularVelocity * dt);
      }

      if (input.up) {
        const thrustRad = (ship.angle + 90) * DEG_TO_RAD;
        ship.x = clamp(ship.x + Math.cos(thrustRad) * THRUST_SPEED * dt, 0, ARENA_WIDTH);
        ship.y = clamp(ship.y + Math.sin(thrustRad) * THRUST_SPEED * dt, 0, ARENA_HEIGHT);
      }
    }

    // Advance cannonballs and check collisions with enemy ships
    const ballsToDelete = [];
    const hitRadiusSq = HIT_RADIUS * HIT_RADIUS;
    let roundEnded = false;

    for (const [id, ball] of this.state.cannonballs.entries()) {
      ball.x += ball.vx * dt;
      ball.y += ball.vy * dt;
      ball.life += dt;

      if (
        ball.life >= CANNONBALL_MAX_LIFE ||
        ball.x < 0 ||
        ball.x > ARENA_WIDTH ||
        ball.y < 0 ||
        ball.y > ARENA_HEIGHT
      ) {
        ballsToDelete.push(id);
        continue;
      }

      for (const ship of this.state.players.values()) {
        if (
          !ship.alive ||
          ship.sessionId === ball.ownerSessionId ||
          ship.team === ball.ownerTeam
        ) {
          continue;
        }

        const dx = ball.x - ship.x;
        const dy = ball.y - ship.y;
        if (dx * dx + dy * dy <= hitRadiusSq) {
          ballsToDelete.push(id);
          ship.hp = Math.max(0, ship.hp - 1);

          if (ship.hp <= 0) {
            ship.alive = false;
            this.handleShipDestroyed(ship);
            roundEnded = true;
          }
          break;
        }
      }

      if (roundEnded) {
        break;
      }
    }

    if (!roundEnded) {
      for (const id of ballsToDelete) {
        this.state.cannonballs.delete(id);
      }
    }
  }

  handleShipDestroyed(destroyedShip) {
    const winningTeam = destroyedShip.team === "red" ? "green" : "red";
    if (winningTeam === "red") {
      this.state.redW += 1;
    } else {
      this.state.greenW += 1;
    }

    this.inputs.clear();
    this.clearAllCooldownTimers();
    this.state.cannonballs.clear();

    const winsNeeded = this.liveConfig.roundWinsToFinish;
    if (this.state.redW >= winsNeeded || this.state.greenW >= winsNeeded) {
      this.state.phase = "finished";
      this.state.winner = this.state.redW >= winsNeeded ? "red" : "green";
      this.syncMetadata();

      if (!this.matchRecorded) {
        this.matchRecorded = true;
        const participants = Array.from(this.playerIdentities.values());
        void gameData
          .recordMatchResult({
            roomName: this.state.roomName,
            winnerTeam: this.state.winner,
            redW: this.state.redW,
            greenW: this.state.greenW,
            participants,
          })
          .catch((err) => {
            console.error(`Failed to record match result for ${this.state.roomName}:`, err);
          });
      }
      return;
    }

    this.state.phase = "round_over";
    this.syncMetadata();
    this.clearRoundResetTimer();
    this.roundResetTimer = this.clock.setTimeout(() => {
      this.startNextRound();
    }, ROUND_OVER_DELAY_MS);
  }

  startNextRound() {
    this.roundResetTimer = null;
    this.clearAllCooldownTimers();
    this.state.cannonballs.clear();
    this.inputs.clear();

    for (const ship of this.state.players.values()) {
      const spawn = SPAWN_POSITIONS[ship.team];
      ship.x = spawn.x;
      ship.y = spawn.y;
      ship.angle = spawn.angle;
      ship.hp = this.liveConfig.maxHp;
      ship.fireLeftReady = true;
      ship.fireRightReady = true;
      ship.alive = true;
      this.inputs.set(ship.sessionId, { left: false, right: false, up: false });
    }

    if (this.state.players.size < 2) {
      this.state.phase = "waiting";
      this.syncMetadata();
      return;
    }

    this.state.round += 1;
    this.state.phase = "playing";
    this.syncMetadata();
  }

  buildMetadata() {
    return {
      roomName: this.state.roomName,
      phase: this.state.phase,
      playerCount: this.state.players.size,
    };
  }

  syncMetadata() {
    void this.setMetadata(this.buildMetadata());
  }

  scheduleCooldownReset(sessionId, side) {
    const key = `${sessionId}:${side}`;
    const existing = this.cooldownTimers.get(key);
    if (existing) {
      existing.clear();
    }

    const readyField = side === "left" ? "fireLeftReady" : "fireRightReady";
    const timer = this.clock.setTimeout(() => {
      this.cooldownTimers.delete(key);
      const ship = this.state.players.get(sessionId);
      if (ship) {
        ship[readyField] = true;
      }
    }, this.liveConfig.broadsideCooldownMs);

    this.cooldownTimers.set(key, timer);
  }

  clearCooldownTimers(sessionId) {
    for (const side of ["left", "right"]) {
      const key = `${sessionId}:${side}`;
      const timer = this.cooldownTimers.get(key);
      if (timer) {
        timer.clear();
        this.cooldownTimers.delete(key);
      }
    }
  }

  clearAllCooldownTimers() {
    for (const timer of this.cooldownTimers.values()) {
      timer.clear();
    }
    this.cooldownTimers.clear();
  }

  clearRoundResetTimer() {
    if (this.roundResetTimer) {
      this.roundResetTimer.clear();
      this.roundResetTimer = null;
    }
  }

}
