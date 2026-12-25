import { schema, t } from "@colyseus/schema";

export const ShipState = schema({
  sessionId: t.string().default(""),
  team: t.string().default("red"),
  x: t.number().default(0),
  y: t.number().default(0),
  angle: t.number().default(0),
  hp: t.number().default(10),
  fireLeftReady: t.boolean().default(true),
  fireRightReady: t.boolean().default(true),
  alive: t.boolean().default(true),
}, "ShipState");

export const CannonballState = schema({
  id: t.string().default(""),
  ownerTeam: t.string().default(""),
  ownerSessionId: t.string().default(""),
  x: t.number().default(0),
  y: t.number().default(0),
  vx: t.number().default(0),
  vy: t.number().default(0),
  life: t.number().default(0),
}, "CannonballState");

export const MyRoomState = schema({
  roomName: t.string().default(""),
  phase: t.string().default("waiting"),
  round: t.number().default(1),
  redW: t.number().default(0),
  greenW: t.number().default(0),
  winner: t.string().default(""),
  players: t.map(ShipState),
  cannonballs: t.map(CannonballState),
}, "MyRoomState");
