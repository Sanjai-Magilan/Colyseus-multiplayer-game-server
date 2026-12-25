import { Room, ServerError, ErrorCode, matchMaker } from "colyseus";
import { MyRoomState } from "./schema/MyRoomState.js";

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
    await this.setMetadata({ roomName });
    console.log(`Room created: ${roomName}`);
  }

  onJoin(client, options) {
    /**
     * Called when a client joins the room.
     */
    console.log(
      `Client ${client.sessionId} joined room ${this.roomId} (${this.clients.length}/${this.maxClients})`
    );
  }

  onLeave(client, code) {
    /**
     * Called when a client leaves the room.
     */
    console.log(`Client ${client.sessionId} left room ${this.roomId}`);
  }

  onDispose() {
    /**
     * Called when the room is disposed.
     */
    console.log(`Room ${this.roomId} disposed`);
  }

}
