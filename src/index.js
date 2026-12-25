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

// Import Colyseus config
import app, { precreateGameRooms } from "./app.config.js";

// Create and listen on 2567 (or PORT environment variable.)
await listen(app);

// Pre-create up to MAX_GAME_ROOMS persistent "game" rooms (Room-1 to Room-4)
// without duplicating rooms across dev restarts.
await precreateGameRooms();
