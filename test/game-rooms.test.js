import assert from "assert";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { boot } from "@colyseus/testing";
import { matchMaker, JWT } from "colyseus";

import {
  createServer,
  ensureJwtSecret,
  MAX_GAME_ROOMS,
  precreateGameRooms,
} from "../src/app.config.js";
import { FileGameDataAdapter, gameData } from "../src/db/gameData.js";
import { CannonballState } from "../src/rooms/schema/MyRoomState.js";
import {
  ARENA_HEIGHT,
  ARENA_WIDTH,
  CANNONBALL_MAX_LIFE,
  CANNONBALL_SPEED,
  PATCH_RATE_MS,
  ROUND_OVER_DELAY_MS,
} from "../src/rooms/MyRoom.js";
import { createShipsOfWarSync, lerpAngleDeg } from "../client/shipsOfWarClient.js";

const EXPECTED_ROOM_NAMES = ["Room-1", "Room-2", "Room-3", "Room-4"];

async function getGameRooms() {
  return await matchMaker.query({ name: "game" });
}

function getSortedRoomNames(rooms) {
  return rooms.map((room) => room.metadata?.roomName).sort();
}

describe("game rooms pre-creation, capacity cap, and persistence", () => {
  let colyseus;
  let connectedClients = [];

  before(async () => {
    colyseus = await boot(createServer());
  });

  beforeEach(async () => {
    connectedClients = [];
    await colyseus.cleanup();
  });

  afterEach(async () => {
    for (const client of connectedClients) {
      try {
        await client.leave();
      } catch {
        // Ignore already-closed test connections during teardown
      }
    }
    connectedClients = [];
    await colyseus.cleanup();
  });

  after(async () => {
    await colyseus.shutdown();
  });

  describe("pre-creation & deduplication", () => {
    it("creates exactly 4 game rooms (Room-1 to Room-4) with metadata.roomName", async () => {
      await precreateGameRooms();

      const rooms = await getGameRooms();
      assert.strictEqual(rooms.length, MAX_GAME_ROOMS);
      assert.deepStrictEqual(getSortedRoomNames(rooms), EXPECTED_ROOM_NAMES);
    });

    it("does not duplicate rooms when pre-creation runs again", async () => {
      await precreateGameRooms();
      const firstRunRooms = await getGameRooms();
      const firstRunIds = firstRunRooms.map((room) => room.roomId).sort();

      await precreateGameRooms();
      const secondRunRooms = await getGameRooms();
      const secondRunIds = secondRunRooms.map((room) => room.roomId).sort();

      assert.strictEqual(secondRunRooms.length, MAX_GAME_ROOMS);
      assert.deepStrictEqual(getSortedRoomNames(secondRunRooms), EXPECTED_ROOM_NAMES);
      assert.deepStrictEqual(secondRunIds, firstRunIds);
    });

    it("creates only Room-2 and Room-4 when Room-1 and Room-3 already exist", async () => {
      const room1 = await matchMaker.createRoom("game", { roomName: "Room-1" });
      const room3 = await matchMaker.createRoom("game", { roomName: "Room-3" });

      await precreateGameRooms();

      const rooms = await getGameRooms();
      assert.strictEqual(rooms.length, MAX_GAME_ROOMS);
      assert.deepStrictEqual(getSortedRoomNames(rooms), EXPECTED_ROOM_NAMES);

      const roomIdsByName = new Map(
        rooms.map((room) => [room.metadata?.roomName, room.roomId])
      );
      assert.strictEqual(roomIdsByName.get("Room-1"), room1.roomId);
      assert.strictEqual(roomIdsByName.get("Room-3"), room3.roomId);
      assert.ok(roomIdsByName.get("Room-2"));
      assert.ok(roomIdsByName.get("Room-4"));
    });
  });

  describe("capacity & overflow rejection", () => {
    it("distributes 8 clients across 4 rooms (max 2 per room) and rejects a 9th or 5th room", async () => {
      await precreateGameRooms();

      const clientsByRoomId = new Map();
      for (let i = 0; i < 8; i++) {
        const client = await colyseus.sdk.joinOrCreate("game");
        connectedClients.push(client);
        clientsByRoomId.set(
          client.roomId,
          (clientsByRoomId.get(client.roomId) || 0) + 1
        );
      }

      let rooms = await getGameRooms();
      assert.strictEqual(rooms.length, MAX_GAME_ROOMS);
      assert.strictEqual(clientsByRoomId.size, MAX_GAME_ROOMS);
      for (const count of clientsByRoomId.values()) {
        assert.ok(count <= 2, `Expected at most 2 clients per room, got ${count}`);
      }
      assert.ok(rooms.every((room) => room.locked), "All 4 rooms should be locked when full");

      await assert.rejects(
        () => colyseus.sdk.joinOrCreate("game"),
        /Maximum number of "game" rooms \(4\) reached/
      );
      rooms = await getGameRooms();
      assert.strictEqual(rooms.length, MAX_GAME_ROOMS);

      await assert.rejects(
        () => colyseus.sdk.joinOrCreate("game", { maxRooms: 99 }),
        /Maximum number of "game" rooms \(4\) reached/
      );
      rooms = await getGameRooms();
      assert.strictEqual(rooms.length, MAX_GAME_ROOMS);

      await assert.rejects(
        () => matchMaker.createRoom("game", { roomName: "Room-5" }),
        /Maximum number of "game" rooms \(4\) reached/
      );
      rooms = await getGameRooms();
      assert.strictEqual(rooms.length, MAX_GAME_ROOMS);
    });
  });

  describe("persistence", () => {
    it("keeps rooms alive when clients leave because autoDispose is false", async () => {
      await precreateGameRooms();

      const client1 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client1);
      const client2 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client2);

      const joinedRoomIds = new Set([client1.roomId, client2.roomId]);
      for (const roomId of joinedRoomIds) {
        const localRoom = matchMaker.getLocalRoomById(roomId);
        assert.strictEqual(localRoom.autoDispose, false);
      }

      await client1.leave();
      await client2.leave();
      connectedClients = [];

      // Allow any async leave/dispose handling to settle
      await new Promise((resolve) => setTimeout(resolve, 100));

      const rooms = await getGameRooms();
      assert.strictEqual(rooms.length, MAX_GAME_ROOMS);
      assert.deepStrictEqual(getSortedRoomNames(rooms), EXPECTED_ROOM_NAMES);
      for (const roomId of joinedRoomIds) {
        const cachedRoom = rooms.find((room) => room.roomId === roomId);
        assert.ok(cachedRoom, `Expected room ${roomId} to remain active after clients left`);
        assert.strictEqual(cachedRoom.clients, 0);
        assert.strictEqual(cachedRoom.locked, false);
      }
    });
  });

  describe("state sync schema", () => {
    it("syncs roomName into state.roomName", async () => {
      await precreateGameRooms();

      const client = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client);
      await client.waitForInitialState();

      const localRoom = matchMaker.getLocalRoomById(client.roomId);
      assert.strictEqual(localRoom.state.roomName, localRoom.metadata.roomName);
      assert.strictEqual(client.state.roomName, localRoom.metadata.roomName);
      assert.strictEqual(client.state.phase, "waiting");
      assert.strictEqual(client.state.round, 1);
      assert.strictEqual(client.state.redW, 0);
      assert.strictEqual(client.state.greenW, 0);
      assert.strictEqual(client.state.winner, "");
      assert.strictEqual(client.state.cannonballs.size, 0);
    });

    it("assigns red then green, spawns at distinct coordinates, and flips phase to playing at 2/2", async () => {
      await precreateGameRooms();

      const client1 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client1);
      await client1.waitForInitialState();

      const localRoom = matchMaker.getLocalRoomById(client1.roomId);
      assert.strictEqual(localRoom.state.phase, "waiting");
      assert.strictEqual(client1.state.phase, "waiting");

      const ship1 = localRoom.state.players.get(client1.sessionId);
      assert.ok(ship1);
      assert.strictEqual(ship1.sessionId, client1.sessionId);
      assert.strictEqual(ship1.team, "red");
      assert.strictEqual(ship1.hp, 10);
      assert.strictEqual(ship1.fireLeftReady, true);
      assert.strictEqual(ship1.fireRightReady, true);
      assert.strictEqual(ship1.alive, true);

      const client2 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client2);
      await client2.waitForInitialState();
      assert.strictEqual(client2.roomId, client1.roomId);

      const ship2 = localRoom.state.players.get(client2.sessionId);
      assert.ok(ship2);
      assert.strictEqual(ship2.sessionId, client2.sessionId);
      assert.strictEqual(ship2.team, "green");
      assert.strictEqual(ship1.angle, 0);
      assert.strictEqual(ship2.angle, 180);
      assert.notStrictEqual(ship1.x, ship2.x);
      assert.strictEqual(localRoom.state.phase, "playing");

      // Wait for patch propagation to client1
      await localRoom.waitForNextPatch();
      assert.strictEqual(client1.state.phase, "playing");
      assert.strictEqual(client2.state.phase, "playing");
      assert.strictEqual(client1.state.players.get(client1.sessionId)?.team, "red");
      assert.strictEqual(client1.state.players.get(client2.sessionId)?.team, "green");
      assert.strictEqual(client2.state.players.get(client1.sessionId)?.team, "red");
      assert.strictEqual(client2.state.players.get(client2.sessionId)?.team, "green");
    });

    it("removes departing player ShipState, flips phase back to waiting, and reassigns the freed team on rejoin", async () => {
      await precreateGameRooms();

      const client1 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client1);
      const client2 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client2);
      await Promise.all([client1.waitForInitialState(), client2.waitForInitialState()]);

      const localRoom = matchMaker.getLocalRoomById(client1.roomId);
      assert.strictEqual(localRoom.state.phase, "playing");
      assert.strictEqual(localRoom.state.players.size, 2);

      // Remove red player (client1) while green player (client2) stays
      await client1.leave();
      connectedClients = connectedClients.filter((c) => c !== client1);
      await localRoom.waitForNextPatch();

      assert.strictEqual(localRoom.state.players.has(client1.sessionId), false);
      assert.strictEqual(localRoom.state.players.size, 1);
      assert.strictEqual(localRoom.state.players.get(client2.sessionId)?.team, "green");
      assert.strictEqual(localRoom.state.phase, "waiting");
      assert.strictEqual(client2.state.players.has(client1.sessionId), false);
      assert.strictEqual(client2.state.phase, "waiting");

      // A new player joining the same room should receive the freed "red" team
      const client3 = await colyseus.sdk.joinById(localRoom.roomId);
      connectedClients.push(client3);
      await client3.waitForInitialState();
      await localRoom.waitForNextPatch();

      assert.strictEqual(localRoom.state.players.get(client3.sessionId)?.team, "red");
      assert.strictEqual(localRoom.state.players.get(client2.sessionId)?.team, "green");
      assert.strictEqual(localRoom.state.phase, "playing");
      assert.strictEqual(client2.state.phase, "playing");
      assert.strictEqual(client3.state.phase, "playing");
    });
  });

  describe("server authority (degrees, validation, cooldown, combat & rounds)", () => {
    async function joinTwoPlayers() {
      await precreateGameRooms();
      const client1 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client1);
      const client2 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client2);
      await Promise.all([client1.waitForInitialState(), client2.waitForInitialState()]);
      const localRoom = matchMaker.getLocalRoomById(client1.roomId);
      return { localRoom, client1, client2 };
    }

    it("ignores/sanitizes malformed input and fire messages", async () => {
      const { localRoom, client1 } = await joinTwoPlayers();
      const ship1 = localRoom.state.players.get(client1.sessionId);

      // Malformed input payloads (non-objects / arrays) should be ignored
      client1.send("input", null);
      client1.send("input", "left");
      client1.send("input", 123);
      client1.send("input", ["left"]);
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.deepStrictEqual(localRoom.inputs.get(client1.sessionId), {
        left: false,
        right: false,
        up: false,
      });

      // Invalid field types inside an object should be sanitized to false
      client1.send("input", { left: "yes", right: 1, up: {} });
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.deepStrictEqual(localRoom.inputs.get(client1.sessionId), {
        left: false,
        right: false,
        up: false,
      });

      // Valid input still works and rotates/thrusts using GDevelop degrees
      client1.send("input", { right: true, up: true });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepStrictEqual(localRoom.inputs.get(client1.sessionId), {
        left: false,
        right: true,
        up: true,
      });

      const startX = ship1.x;
      const startY = ship1.y;
      const startAngle = ship1.angle;
      localRoom.stepSimulation(0.5);
      assert.ok(ship1.angle > startAngle, "right input should increase angle in degrees");
      assert.ok(ship1.angle >= 0 && ship1.angle < 360);
      assert.ok(ship1.x !== startX || ship1.y !== startY, "up input should move ship");
      assert.ok(ship1.x >= 0 && ship1.x <= ARENA_WIDTH);
      assert.ok(ship1.y >= 0 && ship1.y <= ARENA_HEIGHT);

      // Malformed fire payloads must not spawn cannonballs or consume cooldown
      client1.send("fire", null);
      client1.send("fire", "up");
      client1.send("fire", { side: "center" });
      client1.send("fire", { side: 42 });
      client1.send("fire", ["left"]);
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.strictEqual(localRoom.state.cannonballs.size, 0);
      assert.strictEqual(ship1.fireLeftReady, true);
      assert.strictEqual(ship1.fireRightReady, true);
    });

    it("spawns 3 cannonballs at speed 150 and enforces the 3000ms per-side cooldown", async () => {
      const { localRoom, client1 } = await joinTwoPlayers();
      const ship1 = localRoom.state.players.get(client1.sessionId);

      // First left broadside spawns 3 cannonballs at ship.angle (0 deg -> +x)
      client1.send("fire", { side: "left" });
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.strictEqual(localRoom.state.cannonballs.size, 3);
      assert.strictEqual(ship1.fireLeftReady, false);
      assert.strictEqual(ship1.fireRightReady, true);

      for (const ball of localRoom.state.cannonballs.values()) {
        assert.strictEqual(ball.ownerTeam, "red");
        assert.strictEqual(ball.ownerSessionId, client1.sessionId);
        const speed = Math.hypot(ball.vx, ball.vy);
        assert.ok(Math.abs(speed - CANNONBALL_SPEED) < 0.001);
        assert.ok(Math.abs(ball.vx - CANNONBALL_SPEED) < 0.001);
        assert.ok(Math.abs(ball.vy) < 0.001);
      }

      // Immediate second left shot must be rejected by cooldown
      client1.send("fire", { side: "left" });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.strictEqual(localRoom.state.cannonballs.size, 3);

      // Right side is independent and still ready (angle + 180 = 180 deg -> -x)
      client1.send("fire", { side: "right" });
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.strictEqual(localRoom.state.cannonballs.size, 6);
      assert.strictEqual(ship1.fireRightReady, false);

      // Cannonballs expire once life >= CANNONBALL_MAX_LIFE
      for (const ball of localRoom.state.cannonballs.values()) {
        ball.life = CANNONBALL_MAX_LIFE - 0.01;
      }
      localRoom.stepSimulation(0.05);
      assert.strictEqual(localRoom.state.cannonballs.size, 0);
    });

    it("handles enemy hit, prevents self-hit, and progresses round_over -> next round -> finished", async () => {
      const { localRoom, client1, client2 } = await joinTwoPlayers();
      const redShip = localRoom.state.players.get(client1.sessionId);
      const greenShip = localRoom.state.players.get(client2.sessionId);

      // Self-owned cannonball overlapping red ship must NOT hit red ship
      localRoom.state.cannonballs.set(
        "self_ball",
        new CannonballState({
          id: "self_ball",
          ownerTeam: "red",
          ownerSessionId: client1.sessionId,
          x: redShip.x,
          y: redShip.y,
          vx: 0,
          vy: 0,
          life: 0,
        })
      );
      localRoom.stepSimulation(0.016);
      assert.strictEqual(redShip.hp, 10);
      assert.strictEqual(localRoom.state.cannonballs.has("self_ball"), true);
      localRoom.state.cannonballs.delete("self_ball");

      // Enemy cannonball hitting green ship decrements hp by 1 and deletes the ball
      localRoom.state.cannonballs.set(
        "enemy_ball_1",
        new CannonballState({
          id: "enemy_ball_1",
          ownerTeam: "red",
          ownerSessionId: client1.sessionId,
          x: greenShip.x,
          y: greenShip.y,
          vx: 0,
          vy: 0,
          life: 0,
        })
      );
      localRoom.stepSimulation(0.016);
      assert.strictEqual(greenShip.hp, 9);
      assert.strictEqual(greenShip.alive, true);
      assert.strictEqual(localRoom.state.cannonballs.has("enemy_ball_1"), false);

      // Lethal hit destroys green ship, awards redW = 1, enters round_over
      greenShip.hp = 1;
      localRoom.state.cannonballs.set(
        "lethal_1",
        new CannonballState({
          id: "lethal_1",
          ownerTeam: "red",
          ownerSessionId: client1.sessionId,
          x: greenShip.x,
          y: greenShip.y,
          vx: 0,
          vy: 0,
          life: 0,
        })
      );
      localRoom.stepSimulation(0.016);
      assert.strictEqual(greenShip.hp, 0);
      assert.strictEqual(greenShip.alive, false);
      assert.strictEqual(localRoom.state.redW, 1);
      assert.strictEqual(localRoom.state.greenW, 0);
      assert.strictEqual(localRoom.state.phase, "round_over");
      assert.strictEqual(localRoom.state.cannonballs.size, 0);

      // Wait for round reset timer to start round 2
      await new Promise((resolve) => setTimeout(resolve, ROUND_OVER_DELAY_MS + 100));
      assert.strictEqual(localRoom.state.phase, "playing");
      assert.strictEqual(localRoom.state.round, 2);
      assert.strictEqual(greenShip.hp, 10);
      assert.strictEqual(greenShip.alive, true);
      assert.strictEqual(redShip.angle, 0);
      assert.strictEqual(greenShip.angle, 180);

      // Second lethal hit awards redW = 2, transitions to finished with winner = "red"
      greenShip.hp = 1;
      localRoom.state.cannonballs.set(
        "lethal_2",
        new CannonballState({
          id: "lethal_2",
          ownerTeam: "red",
          ownerSessionId: client1.sessionId,
          x: greenShip.x,
          y: greenShip.y,
          vx: 0,
          vy: 0,
          life: 0,
        })
      );
      localRoom.stepSimulation(0.016);
      assert.strictEqual(localRoom.state.redW, 2);
      assert.strictEqual(localRoom.state.phase, "finished");
      assert.strictEqual(localRoom.state.winner, "red");
    });
  });

  describe("0.18 game feel (fixed timestep, patch sync, callbacks & round resets)", () => {
    it("keeps state patches and Callbacks.get() synced consistently across live ticks and round resets", async () => {
      await precreateGameRooms();
      const client1 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client1);
      const client2 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client2);
      await Promise.all([client1.waitForInitialState(), client2.waitForInitialState()]);

      const localRoom = matchMaker.getLocalRoomById(client1.roomId);
      assert.strictEqual(localRoom.patchRate, PATCH_RATE_MS);
      assert.strictEqual(localRoom.autoBatchMessages, true);
      assert.ok(localRoom.rewind, "Expected built-in 0.18 Rewind buffer to be attached");

      // Attach the 0.18 client sync helper using Callbacks.get(room)
      const phases = [];
      let addedBalls = 0;
      let removedBalls = 0;
      const sync = createShipsOfWarSync(client1, {
        onPhaseChange: (phase) => phases.push(phase),
        onCannonballAdded: () => { addedBalls += 1; },
        onCannonballRemoved: () => { removedBalls += 1; },
      });

      try {
        // Verify shortest-arc GDevelop degree interpolation across 355 -> 5
        const midAngle = lerpAngleDeg(355, 5, 0.5);
        assert.ok(Math.abs(midAngle) < 0.001 || Math.abs(midAngle - 360) < 0.001);

        // Live movement & fire across multiple 20 Hz patches driven by 60 Hz fixed timestep
        const redShipServer = localRoom.state.players.get(client1.sessionId);
        const greenShipServer = localRoom.state.players.get(client2.sessionId);
        const initialX = redShipServer.x;
        const initialAngle = redShipServer.angle;

        sync.sendInput({ right: true, up: true });
        sync.sendFire("left");

        await localRoom.waitForNextPatch();
        await localRoom.waitForNextPatch();
        await localRoom.waitForNextPatch();

        assert.ok(redShipServer.angle !== initialAngle, "Ship should rotate on fixed timestep");
        assert.ok(redShipServer.x !== initialX || redShipServer.y !== 360, "Ship should move on fixed timestep");
        assert.strictEqual(addedBalls, 3, "Callbacks.onAdd should observe all 3 cannonballs");

        // Interpolated visual state should track server targets cleanly
        const redVisual = sync.ships.get(client1.sessionId);
        assert.ok(redVisual);
        assert.ok(Math.abs(redVisual.targetAngle - redShipServer.angle) < 0.5);
        sync.update(1 / 60);

        // Trigger a round reset and verify patches + Callbacks stay consistent
        greenShipServer.hp = 1;
        localRoom.state.cannonballs.set(
          "patch_lethal",
          new CannonballState({
            id: "patch_lethal",
            ownerTeam: "red",
            ownerSessionId: client1.sessionId,
            x: greenShipServer.x,
            y: greenShipServer.y,
            vx: 0,
            vy: 0,
            life: 0,
          })
        );
        localRoom.stepSimulation(1 / 60);
        await localRoom.waitForNextPatch();

        assert.ok(phases.includes("round_over"), `Expected round_over in ${JSON.stringify(phases)}`);
        assert.strictEqual(client1.state.cannonballs.size, 0);
        assert.ok(removedBalls >= 3, "Callbacks.onRemove should fire when cannonballs clear");

        // Wait for round reset timer and patch broadcast
        await new Promise((resolve) => setTimeout(resolve, ROUND_OVER_DELAY_MS + 150));
        await localRoom.waitForNextPatch();

        assert.strictEqual(client1.state.phase, "playing");
        assert.strictEqual(client1.state.round, 2);
        assert.strictEqual(client1.state.redW, 1);
        assert.strictEqual(client1.state.players.get(client1.sessionId)?.x, 200);
        assert.strictEqual(client1.state.players.get(client1.sessionId)?.y, 360);
        assert.strictEqual(client1.state.players.get(client1.sessionId)?.angle, 0);
        assert.strictEqual(client1.state.players.get(client2.sessionId)?.x, 1080);
        assert.strictEqual(client1.state.players.get(client2.sessionId)?.y, 360);
        assert.strictEqual(client1.state.players.get(client2.sessionId)?.angle, 180);
        assert.strictEqual(client1.state.players.get(client2.sessionId)?.hp, 10);
        assert.strictEqual(sync.ships.get(client1.sessionId)?.x, 200);
        assert.strictEqual(sync.ships.get(client1.sessionId)?.angle, 0);
      } finally {
        sync.dispose();
      }
    });
  });

  describe("reconnection & lobby room metadata", () => {
    it("preserves ShipState on unconsented drop and restores control via reconnectionToken", async () => {
      await precreateGameRooms();
      const client1 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client1);
      const client2 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client2);
      await Promise.all([client1.waitForInitialState(), client2.waitForInitialState()]);

      const localRoom = matchMaker.getLocalRoomById(client1.roomId);
      const redShip = localRoom.state.players.get(client1.sessionId);
      const originalSessionId = client1.sessionId;
      const reconnectionToken = client1.reconnectionToken;

      // Mutate ship HP and match score so we can verify full preservation across reconnect
      redShip.hp = 6;
      localRoom.state.redW = 1;

      // Disable SDK auto-reconnect so we explicitly test reconnecting with reconnectionToken
      if (client1.reconnection) {
        client1.reconnection.enabled = false;
      }

      // Trigger unconsented drop (client.leave(false) closes socket without CONSENTED code)
      await client1.leave(false);
      connectedClients = connectedClients.filter((c) => c !== client1);
      await new Promise((resolve) => setTimeout(resolve, 60));

      // Ship, team, HP, score, and phase stay intact during the 20s grace window
      assert.strictEqual(localRoom.state.players.has(originalSessionId), true);
      assert.strictEqual(localRoom.state.players.get(originalSessionId)?.team, "red");
      assert.strictEqual(localRoom.state.players.get(originalSessionId)?.hp, 6);
      assert.strictEqual(localRoom.state.redW, 1);
      assert.strictEqual(localRoom.state.phase, "playing");

      // Reconnect using the saved reconnectionToken
      const reconnected = await colyseus.sdk.reconnect(reconnectionToken);
      connectedClients.push(reconnected);
      await reconnected.waitForInitialState();

      assert.strictEqual(reconnected.sessionId, originalSessionId);
      assert.strictEqual(reconnected.state.players.get(originalSessionId)?.team, "red");
      assert.strictEqual(reconnected.state.players.get(originalSessionId)?.hp, 6);
      assert.strictEqual(reconnected.state.redW, 1);
      assert.strictEqual(reconnected.state.phase, "playing");

      // Confirm reconnected client controls the same ship
      const angleBefore = localRoom.state.players.get(originalSessionId).angle;
      reconnected.send("input", { right: true });
      await new Promise((resolve) => setTimeout(resolve, 60));
      localRoom.stepSimulation(0.2);
      assert.ok(localRoom.state.players.get(originalSessionId).angle > angleBefore);
    });

    it("immediately removes ShipState and flips phase back to waiting on consented leave", async () => {
      await precreateGameRooms();
      const client1 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client1);
      const client2 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client2);
      await Promise.all([client1.waitForInitialState(), client2.waitForInitialState()]);

      const localRoom = matchMaker.getLocalRoomById(client1.roomId);
      assert.strictEqual(localRoom.state.phase, "playing");
      assert.strictEqual(localRoom.state.players.size, 2);

      // Consented leave (default true) must clean up immediately without waiting 20s
      await client1.leave();
      connectedClients = connectedClients.filter((c) => c !== client1);
      await new Promise((resolve) => setTimeout(resolve, 40));

      assert.strictEqual(localRoom.state.players.has(client1.sessionId), false);
      assert.strictEqual(localRoom.state.players.size, 1);
      assert.strictEqual(localRoom.state.phase, "waiting");
    });

    it("keeps room metadata (roomName, phase, playerCount) updated for lobby listing", async () => {
      await precreateGameRooms();

      // Initial pre-created lobby rooms: 0/2 - waiting
      let rooms = await getGameRooms();
      assert.strictEqual(rooms.length, MAX_GAME_ROOMS);
      for (const room of rooms) {
        assert.ok(EXPECTED_ROOM_NAMES.includes(room.metadata?.roomName));
        assert.strictEqual(room.metadata?.phase, "waiting");
        assert.strictEqual(room.metadata?.playerCount, 0);
      }

      // 1/2 - waiting after first player joins
      const client1 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client1);
      await client1.waitForInitialState();
      await new Promise((resolve) => setTimeout(resolve, 30));

      rooms = await getGameRooms();
      let activeRoom = rooms.find((room) => room.roomId === client1.roomId);
      assert.ok(activeRoom);
      assert.ok(EXPECTED_ROOM_NAMES.includes(activeRoom.metadata?.roomName));
      assert.strictEqual(activeRoom.metadata?.phase, "waiting");
      assert.strictEqual(activeRoom.metadata?.playerCount, 1);

      // 2/2 - playing after second player joins
      const client2 = await colyseus.sdk.joinOrCreate("game");
      connectedClients.push(client2);
      await client2.waitForInitialState();
      await new Promise((resolve) => setTimeout(resolve, 30));

      rooms = await getGameRooms();
      activeRoom = rooms.find((room) => room.roomId === client1.roomId);
      assert.strictEqual(activeRoom.metadata?.phase, "playing");
      assert.strictEqual(activeRoom.metadata?.playerCount, 2);

      // 1/2 - waiting after one player leaves explicitly
      await client2.leave();
      connectedClients = connectedClients.filter((c) => c !== client2);
      await new Promise((resolve) => setTimeout(resolve, 40));

      rooms = await getGameRooms();
      activeRoom = rooms.find((room) => room.roomId === client1.roomId);
      assert.strictEqual(activeRoom.metadata?.phase, "waiting");
      assert.strictEqual(activeRoom.metadata?.playerCount, 1);
    });
  });

  describe("accounts, auth, live config & match persistence", () => {
    beforeEach(() => {
      gameData.reset();
    });

    it("issues guest JWT via /api/auth/guest, accepts valid tokens, and rejects invalid tokens", async () => {
      await precreateGameRooms();

      // Issue a signed guest token using the built-in auth endpoint
      const authRes = await colyseus.http.post("/api/auth/guest", {
        body: { displayName: "CaptainRed" },
      });
      assert.strictEqual(authRes.statusCode, 200);
      assert.ok(authRes.data?.token);
      assert.strictEqual(authRes.data?.player?.displayName, "CaptainRed");

      const { token, player } = authRes.data;

      // Protected /api/players/me endpoint rejects missing token and accepts valid Bearer token
      await assert.rejects(() => colyseus.http.get("/api/players/me"));
      const meRes = await colyseus.http.get("/api/players/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.strictEqual(meRes.statusCode, 200);
      assert.strictEqual(meRes.data?.player?.id, player.id);

      // Joining with an invalid token must be rejected
      await assert.rejects(
        () => colyseus.sdk.joinOrCreate("game", { token: "not-a-valid-jwt" }),
        /Invalid authentication token/
      );

      // Joining with a valid token succeeds and preserves identity
      const authedClient = await colyseus.sdk.joinOrCreate("game", { token });
      connectedClients.push(authedClient);
      await authedClient.waitForInitialState();

      const localRoom = matchMaker.getLocalRoomById(authedClient.roomId);
      const identity = localRoom.playerIdentities.get(authedClient.sessionId);
      assert.strictEqual(identity?.playerId, player.id);
      assert.strictEqual(identity?.displayName, "CaptainRed");
    });

    it("serves default live config and persists match outcomes into cloud saves & leaderboard", async () => {
      // Live config endpoint matches MyRoom defaults
      const configRes = await colyseus.http.get("/api/config");
      assert.strictEqual(configRes.statusCode, 200);
      assert.deepStrictEqual(configRes.data, {
        maxHp: 10,
        broadsideCooldownMs: 3000,
        roundWinsToFinish: 2,
      });

      await precreateGameRooms();

      const redAuth = await colyseus.http.post("/api/auth/guest", {
        body: { displayName: "RedCaptain" },
      });
      const greenAuth = await colyseus.http.post("/api/auth/guest", {
        body: { displayName: "GreenCaptain" },
      });

      const redClient = await colyseus.sdk.joinOrCreate("game", { token: redAuth.data.token });
      connectedClients.push(redClient);
      const greenClient = await colyseus.sdk.joinOrCreate("game", { token: greenAuth.data.token });
      connectedClients.push(greenClient);
      await Promise.all([redClient.waitForInitialState(), greenClient.waitForInitialState()]);

      const localRoom = matchMaker.getLocalRoomById(redClient.roomId);
      const greenShip = localRoom.state.players.get(greenClient.sessionId);

      // Fast-forward match to final hit for red win
      localRoom.state.redW = 1;
      greenShip.hp = 1;
      localRoom.state.cannonballs.set(
        "persist_lethal",
        new CannonballState({
          id: "persist_lethal",
          ownerTeam: "red",
          ownerSessionId: redClient.sessionId,
          x: greenShip.x,
          y: greenShip.y,
          vx: 0,
          vy: 0,
          life: 0,
        })
      );
      localRoom.stepSimulation(1 / 60);
      await new Promise((resolve) => setTimeout(resolve, 20));

      assert.strictEqual(localRoom.state.phase, "finished");
      assert.strictEqual(localRoom.state.winner, "red");
      assert.strictEqual(gameData.matches.length, 1);

      const redSave = await gameData.getPlayer(redAuth.data.player.id);
      const greenSave = await gameData.getPlayer(greenAuth.data.player.id);
      assert.strictEqual(redSave.wins, 1);
      assert.strictEqual(redSave.losses, 0);
      assert.strictEqual(redSave.matchesPlayed, 1);
      assert.strictEqual(greenSave.wins, 0);
      assert.strictEqual(greenSave.losses, 1);
      assert.strictEqual(greenSave.matchesPlayed, 1);

      const lbRes = await colyseus.http.get("/api/leaderboard");
      assert.strictEqual(lbRes.statusCode, 200);
      assert.strictEqual(lbRes.data.entries.length, 2);
      assert.strictEqual(lbRes.data.entries[0].id, redAuth.data.player.id);
      assert.strictEqual(lbRes.data.entries[0].wins, 1);
      assert.strictEqual(lbRes.data.entries[1].id, greenAuth.data.player.id);
    });

    it("throws a clear error from ensureJwtSecret() in production when JWT_SECRET is missing", () => {
      const prevNodeEnv = process.env.NODE_ENV;
      const prevJwtEnv = process.env.JWT_SECRET;
      const prevSecret = JWT.settings.secret;

      try {
        process.env.NODE_ENV = "production";
        delete process.env.JWT_SECRET;
        JWT.settings.secret = undefined;

        assert.throws(
          () => ensureJwtSecret(),
          /Missing JWT_SECRET environment variable in production/
        );
      } finally {
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;

        if (prevJwtEnv === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = prevJwtEnv;

        JWT.settings.secret = prevSecret;
      }
    });

    it("preserves authenticated playerIdentities across unconsented reconnect and records final match results", async () => {
      await precreateGameRooms();

      const p1Auth = await colyseus.http.post("/api/auth/guest", {
        body: { displayName: "ReconnectWinner" },
      });
      const p2Auth = await colyseus.http.post("/api/auth/guest", {
        body: { displayName: "Opponent" },
      });

      const p1Client = await colyseus.sdk.joinOrCreate("game", { token: p1Auth.data.token });
      connectedClients.push(p1Client);
      const p2Client = await colyseus.sdk.joinOrCreate("game", { token: p2Auth.data.token });
      connectedClients.push(p2Client);
      await Promise.all([p1Client.waitForInitialState(), p2Client.waitForInitialState()]);

      const localRoom = matchMaker.getLocalRoomById(p1Client.roomId);
      const p1SessionId = p1Client.sessionId;
      const p1Token = p1Client.reconnectionToken;

      // Drop Player 1 without consent
      if (p1Client.reconnection) {
        p1Client.reconnection.enabled = false;
      }
      await p1Client.leave(false);
      connectedClients = connectedClients.filter((c) => c !== p1Client);
      await new Promise((resolve) => setTimeout(resolve, 60));

      assert.strictEqual(localRoom.playerIdentities.size, 2);
      assert.strictEqual(localRoom.playerIdentities.get(p1SessionId)?.playerId, p1Auth.data.player.id);

      // Reconnect Player 1 and verify identity is neither cleared nor duplicated
      const p1Reconnected = await colyseus.sdk.reconnect(p1Token);
      connectedClients.push(p1Reconnected);
      await p1Reconnected.waitForInitialState();

      assert.strictEqual(p1Reconnected.sessionId, p1SessionId);
      assert.strictEqual(localRoom.playerIdentities.size, 2);
      assert.strictEqual(localRoom.playerIdentities.get(p1SessionId)?.playerId, p1Auth.data.player.id);

      // Play match to finish (red/Player 1 wins)
      const greenShip = localRoom.state.players.get(p2Client.sessionId);
      localRoom.state.redW = 1;
      greenShip.hp = 1;
      localRoom.state.cannonballs.set(
        "reconnect_lethal",
        new CannonballState({
          id: "reconnect_lethal",
          ownerTeam: "red",
          ownerSessionId: p1SessionId,
          x: greenShip.x,
          y: greenShip.y,
          vx: 0,
          vy: 0,
          life: 0,
        })
      );
      localRoom.stepSimulation(1 / 60);
      await new Promise((resolve) => setTimeout(resolve, 30));

      assert.strictEqual(localRoom.state.phase, "finished");
      assert.strictEqual(localRoom.state.winner, "red");

      const p1Me = await colyseus.http.get("/api/players/me", {
        headers: { Authorization: `Bearer ${p1Auth.data.token}` },
      });
      const p2Me = await colyseus.http.get("/api/players/me", {
        headers: { Authorization: `Bearer ${p2Auth.data.token}` },
      });
      assert.strictEqual(p1Me.data.player.wins, 1);
      assert.strictEqual(p1Me.data.player.losses, 0);
      assert.strictEqual(p1Me.data.player.matchesPlayed, 1);
      assert.strictEqual(p2Me.data.player.wins, 0);
      assert.strictEqual(p2Me.data.player.losses, 1);
      assert.strictEqual(p2Me.data.player.matchesPlayed, 1);

      const lbRes = await colyseus.http.get("/api/leaderboard");
      assert.strictEqual(lbRes.data.entries.length, 2);
      assert.strictEqual(lbRes.data.entries[0].id, p1Auth.data.player.id);
      assert.strictEqual(lbRes.data.entries[0].wins, 1);
      assert.strictEqual(lbRes.data.entries[1].id, p2Auth.data.player.id);
      assert.strictEqual(lbRes.data.entries[1].losses, 1);
    });
  });

  describe("file-backed game data persistence", () => {
    let tempDir;

    afterEach(async () => {
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true });
        tempDir = undefined;
      }
    });

    it("reloads players, wins/losses, leaderboard, and liveConfig across a simulated restart", async () => {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "ships-of-war-data-"));
      const filePath = path.join(tempDir, "game-data.json");

      // First server lifecycle
      const adapter1 = new FileGameDataAdapter({ filePath });
      await adapter1.boot();
      await adapter1.updateLiveConfig({ maxHp: 12, broadsideCooldownMs: 2500 });
      await adapter1.ensurePlayer({ id: "p_red", displayName: "RedAce", isGuest: true });
      await adapter1.ensurePlayer({ id: "p_green", displayName: "GreenAce", isGuest: true });
      await adapter1.recordMatchResult({
        roomName: "Room-1",
        winnerTeam: "red",
        redW: 2,
        greenW: 1,
        participants: [
          { playerId: "p_red", displayName: "RedAce", team: "red", isGuest: true },
          { playerId: "p_green", displayName: "GreenAce", team: "green", isGuest: true },
        ],
      });
      await adapter1.shutdown();

      // Simulated restart: fresh adapter instance pointing at the same file
      const adapter2 = new FileGameDataAdapter({ filePath });
      await adapter2.boot();

      const config = await adapter2.getLiveConfig();
      assert.deepStrictEqual(config, {
        maxHp: 12,
        broadsideCooldownMs: 2500,
        roundWinsToFinish: 2,
      });

      const redPlayer = await adapter2.getPlayer("p_red");
      const greenPlayer = await adapter2.getPlayer("p_green");
      assert.strictEqual(redPlayer.wins, 1);
      assert.strictEqual(redPlayer.losses, 0);
      assert.strictEqual(redPlayer.matchesPlayed, 1);
      assert.strictEqual(greenPlayer.wins, 0);
      assert.strictEqual(greenPlayer.losses, 1);
      assert.strictEqual(greenPlayer.matchesPlayed, 1);

      const leaderboard = await adapter2.getLeaderboard(10);
      assert.strictEqual(leaderboard.length, 2);
      assert.strictEqual(leaderboard[0].id, "p_red");
      assert.strictEqual(leaderboard[1].id, "p_green");
      assert.strictEqual(adapter2.matches.length, 1);

      await adapter2.shutdown();
    });
  });
});
