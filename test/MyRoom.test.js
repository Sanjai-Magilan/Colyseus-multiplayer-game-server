import assert from "assert";
import { boot } from "@colyseus/testing";

import appConfig from "../src/app.config.js";

describe("testing your Colyseus app", () => {
  let colyseus;

  before(async () => colyseus = await boot(appConfig));
  after(async () => colyseus.shutdown());

  beforeEach(async () => {
    await colyseus.cleanup();
  });

  it("connecting into a room", async () => {
    // `room` is the server-side Room instance reference.
    const room = await colyseus.createRoom("my_room", {});

    // `client1` is the client-side `Room` instance reference (same as JavaScript SDK)
    const client1 = await colyseus.connectTo(room);

    // make your assertions
    assert.strictEqual(client1.sessionId, room.clients[0].sessionId);

    assert.deepStrictEqual(client1.state.toJSON(), {
      roomName: room.roomId,
      phase: "waiting",
      round: 1,
      redW: 0,
      greenW: 0,
      winner: "",
      players: {
        [client1.sessionId]: {
          sessionId: client1.sessionId,
          team: "red",
          x: 200,
          y: 360,
          angle: 0,
          hp: 10,
          fireLeftReady: true,
          fireRightReady: true,
          alive: true,
        },
      },
      cannonballs: {},
    });
  });
});
