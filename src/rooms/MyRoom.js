import { Room, ServerError, ErrorCode, matchMaker } from "colyseus";
import { MyRoomState, ShipState, CannonballState } from "./schema/MyRoomState.js";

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
const SIMULATION_INTERVAL_MS = 1000 / 60;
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

export class MyRoom extends Room {
  maxClients = 2;
  autoDispose = false;
  state = new MyRoomState();

  inputs = new Map();
  cooldownTimers = new Map();
  nextCannonballId = 0;
  roundResetTimer = null;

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
    this.state.roomName = roomName;
    await this.setMetadata({ roomName });

    this.onMessage("input", (client, payload) => this.handleInput(client, payload));
    this.onMessage("fire", (client, payload) => this.handleFire(client, payload));

    this.setSimulationInterval((deltaTime) => {
      const dt = Math.min(deltaTime / 1000, 0.1);
      this.stepSimulation(dt);
    }, SIMULATION_INTERVAL_MS);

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
      hp: SHIP_MAX_HP,
      fireLeftReady: true,
      fireRightReady: true,
      alive: true,
    });

    this.state.players.set(client.sessionId, ship);
    this.inputs.set(client.sessionId, { left: false, right: false, up: false });

    if (this.state.players.size >= 2) {
      this.state.phase = "playing";
    }

    console.log(
      `Client ${client.sessionId} joined room ${this.roomId} as ${team} (${this.clients.length}/${this.maxClients})`
    );
  }

  onLeave(client, code) {
    /**
     * Called when a client leaves the room.
     */
    this.clearCooldownTimers(client.sessionId);
    this.inputs.delete(client.sessionId);
    this.state.players.delete(client.sessionId);

    if (this.state.players.size < 2) {
      this.clearRoundResetTimer();
      this.state.cannonballs.clear();
      this.state.phase = "waiting";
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

    if (this.state.redW >= WINS_TO_MATCH || this.state.greenW >= WINS_TO_MATCH) {
      this.state.phase = "finished";
      this.state.winner = this.state.redW >= WINS_TO_MATCH ? "red" : "green";
      return;
    }

    this.state.phase = "round_over";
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
      ship.hp = SHIP_MAX_HP;
      ship.fireLeftReady = true;
      ship.fireRightReady = true;
      ship.alive = true;
      this.inputs.set(ship.sessionId, { left: false, right: false, up: false });
    }

    if (this.state.players.size < 2) {
      this.state.phase = "waiting";
      return;
    }

    this.state.round += 1;
    this.state.phase = "playing";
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
    }, FIRE_COOLDOWN_MS);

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
