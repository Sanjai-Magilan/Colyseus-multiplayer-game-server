/**
 * IMPORTANT:
 * ---------
 * Do not manually edit this file if you'd like to host your server on Colyseus Cloud
 *
 * If you're self-hosting (without Colyseus Cloud), you can manually
 * instantiate a Colyseus Server as documented here:
 *
 * See: https://docs.colyseus.io/server/api/#constructor-options
 */
import { listen } from "@colyseus/tools";
import { matchMaker } from "colyseus";

// Import Colyseus config
import app, { MAX_GAME_ROOMS } from "./app.config.js";

// Create and listen on 2567 (or PORT environment variable.)
await listen(app);

// Pre-create up to MAX_GAME_ROOMS persistent "game" rooms (Room-1 to Room-4)
// without duplicating rooms across dev restarts.
const existingRooms = await matchMaker.query({ name: "game" });
const existingRoomNames = new Set(
  existingRooms.map((room) => room.metadata?.roomName).filter(Boolean)
);
let remainingSlots = Math.max(0, MAX_GAME_ROOMS - existingRooms.length);

for (let i = 1; i <= MAX_GAME_ROOMS && remainingSlots > 0; i++) {
  const roomName = `Room-${i}`;
  if (existingRoomNames.has(roomName)) {
    continue;
  }
  await matchMaker.createRoom("game", { roomName });
  remainingSlots--;
}
