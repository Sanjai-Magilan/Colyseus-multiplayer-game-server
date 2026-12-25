import {
  defineServer,
  defineRoom,
  matchMaker,
  monitor,
  playground,
  createRouter,
  createEndpoint,
} from "colyseus";

/**
 * Import your Room files
 */
import { MyRoom } from "./rooms/MyRoom.js";

export const MAX_GAME_ROOMS = 4;

export function createServer() {
  const server = defineServer({

    /**
     * Define your room handlers:
     */
    rooms: {
      my_room: defineRoom(MyRoom),
    },

    /**
     * Experimental: Define API routes. Built-in integration with the "playground" and SDK.
     *
     * Usage from SDK:
     *   client.http.get("/api/hello").then((response) => {})
     *
     */
    routes: createRouter({
      api_hello: createEndpoint("/api/hello", { method: "GET" }, async (ctx) => {
        return { message: "Hello World" };
      }),
    }),

    /**
     * Bind your custom express routes here:
     * Read more: https://expressjs.com/en/starter/basic-routing.html
     */
    express: (app) => {

      app.get("/hi", (req, res) => {
        res.send("It's time to kick ass and chew bubblegum!");
      });

      /**
       * Use @colyseus/monitor
       * If you expose it in production, make sure to protect it with a password:
       * https://docs.colyseus.io/tools/monitoring#password-protection
       */
      if (process.env.NODE_ENV !== "production") {
        app.use("/monitor", monitor());
      }

      /**
       * Use @colyseus/playground
       * (It is not recommended to expose this route in a production environment)
       */
      if (process.env.NODE_ENV !== "production") {
        app.use("/", playground());
      }
    }
  });

  // Register "game" room handler with a hard cap (keeping "my_room" for existing tests/loadtest)
  server.define("game", MyRoom, { maxRooms: MAX_GAME_ROOMS });

  return server;
}

const server = createServer();

/**
 * Pre-create up to MAX_GAME_ROOMS persistent "game" rooms (Room-1 to Room-4)
 * without duplicating rooms across dev restarts.
 */
export async function precreateGameRooms(maxRooms = MAX_GAME_ROOMS) {
  const existingRooms = await matchMaker.query({ name: "game" });
  const existingRoomNames = new Set(
    existingRooms.map((room) => room.metadata?.roomName).filter(Boolean)
  );
  let remainingSlots = Math.max(0, maxRooms - existingRooms.length);

  for (let i = 1; i <= maxRooms && remainingSlots > 0; i++) {
    const roomName = `Room-${i}`;
    if (existingRoomNames.has(roomName)) {
      continue;
    }
    await matchMaker.createRoom("game", { roomName });
    remainingSlots--;
  }
}

export default server;

