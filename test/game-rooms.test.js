import assert from "assert";
import { boot } from "@colyseus/testing";
import { matchMaker } from "colyseus";

import { createServer, MAX_GAME_ROOMS, precreateGameRooms } from "../src/app.config.js";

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
});
