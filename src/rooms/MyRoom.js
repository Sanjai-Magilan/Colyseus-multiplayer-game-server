import { Room, ServerError, ErrorCode, matchMaker } from "colyseus";
import { MyRoomState, ShipState } from "./schema/MyRoomState.js";

const SPAWN_POSITIONS = {
  red: { x: 200, y: 360, angle: 0 },
  green: { x: 1080, y: 360, angle: Math.PI },
};

export class MyRoom extends Room {
  maxClients = 2;
  autoDispose = false;
  state = new MyRoomState();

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
      hp: 10,
      fireLeftReady: true,
      fireRightReady: true,
      alive: true,
    });

    this.state.players.set(client.sessionId, ship);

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
    this.state.players.delete(client.sessionId);

    if (this.state.players.size < 2) {
      this.state.phase = "waiting";
    }

    console.log(`Client ${client.sessionId} left room ${this.roomId}`);
  }

  onDispose() {
    /**
     * Called when the room is disposed.
     */
    console.log(`Room ${this.roomId} disposed`);
  }

}
