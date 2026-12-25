import { randomUUID } from "node:crypto";
import path from "node:path";
import express from "express";
import {
  defineServer,
  defineRoom,
  matchMaker,
  monitor,
  playground,
  createRouter,
  createEndpoint,
  auth,
  JWT,
} from "colyseus";

/**
 * Import your Room files
 */
import { MyRoom } from "./rooms/MyRoom.js";
import { gameData } from "./db/gameData.js";

export const MAX_GAME_ROOMS = 4;

/**
 * Configure JWT signing secret for `@colyseus/auth`.
 * Always set JWT_SECRET in production; non-production falls back to a local dev secret.
 */
export function ensureJwtSecret() {
  if (process.env.JWT_SECRET) {
    JWT.settings.secret = process.env.JWT_SECRET;
    return;
  }
  if (JWT.settings.secret) {
    return;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("Missing JWT_SECRET environment variable in production.");
  }
  JWT.settings.secret = "ships-of-war-dev-jwt-secret";
}

export function createServer() {
  ensureJwtSecret();

  const server = defineServer({

    /**
     * Structural database adapter (swap with `@colyseus/database` once installed).
     */
    database: gameData,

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

      auth_guest: createEndpoint("/api/auth/guest", { method: "POST" }, async (ctx) => {
        const rawName = ctx.body?.displayName;
        const displayName =
          typeof rawName === "string" && rawName.trim().length > 0
            ? rawName.trim().slice(0, 32)
            : "Guest";
        const playerId = `guest_${randomUUID()}`;
        const player = await gameData.ensurePlayer({
          id: playerId,
          displayName,
          isGuest: true,
        });
        const token = await JWT.sign(
          { sub: player.id, displayName: player.displayName, isGuest: true },
          { expiresIn: "7d" }
        );
        return { token, player };
      }),

      api_config: createEndpoint("/api/config", { method: "GET" }, async () => {
        return await gameData.getLiveConfig();
      }),

      api_leaderboard: createEndpoint("/api/leaderboard", { method: "GET" }, async () => {
        return { entries: await gameData.getLeaderboard(20) };
      }),

      api_rooms: createEndpoint("/api/rooms", { method: "GET" }, async () => {
        const rooms = await matchMaker.query({ name: "game" });
        const list = rooms
          .map((room) => ({
            roomId: room.roomId,
            roomName: room.metadata?.roomName || room.roomId,
            phase: room.metadata?.phase || "waiting",
            playerCount: room.metadata?.playerCount ?? room.clients ?? 0,
            maxClients: room.maxClients ?? 2,
            locked: Boolean(room.locked),
          }))
          .sort((a, b) => a.roomName.localeCompare(b.roomName));
        return { rooms: list };
      }),

      api_player_me: createEndpoint(
        "/api/players/me",
        { method: "GET", use: [auth.middleware()] },
        async (ctx) => {
          const payload = ctx.context.auth;
          const playerId = payload?.sub;
          const player = playerId ? await gameData.getPlayer(playerId) : null;
          return { player };
        }
      ),
    }),

    /**
     * Bind your custom express routes here:
     * Read more: https://expressjs.com/en/starter/basic-routing.html
     */
    express: (app) => {

      app.get("/hi", (req, res) => {
        res.send("It's time to kick ass and chew bubblegum!");
      });

      // Local browser smoke-test client (served before the "/" playground catch-all)
      const clientDir = path.resolve(process.cwd(), "client");
      const sdkBundlePath = path.resolve(
        process.cwd(),
        "node_modules/@colyseus/sdk/dist/colyseus.js"
      );
      app.get("/client/vendor/colyseus.js", (req, res) => {
        res.sendFile(sdkBundlePath);
      });
      app.get("/client/sdk.mjs", (req, res) => {
        res.type("application/javascript").send(
          "const { Client, Callbacks, CloseCode, ErrorCode, ServerError, MatchMakeError } = globalThis.Colyseus;\n" +
          "export { Client, Callbacks, CloseCode, ErrorCode, ServerError, MatchMakeError };\n"
        );
      });
      app.use("/client", express.static(clientDir));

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

