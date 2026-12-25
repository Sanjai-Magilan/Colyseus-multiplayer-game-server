/**
 * Game data adapter for "Ships of War" (Colyseus 0.18).
 *
 * `@colyseus/database` is not yet installed in this repository, so this module
 * provides structural `defineServer({ database: { boot(), shutdown() } })`
 * adapters covering:
 *   - Player identity & cloud saves (wins, losses, matchesPlayed)
 *   - Match history recording
 *   - Leaderboards
 *   - Live configs (maxHp, broadsideCooldownMs, roundWinsToFinish)
 *
 * - Tests (`NODE_ENV === "test"` or Mocha runs) use `InMemoryGameDataAdapter`.
 * - Non-test runs (dev/prod) use `FileGameDataAdapter` backed by atomic JSON
 *   writes (`data/game-data.json` or `GAME_DATA_FILE`) so data survives restarts.
 *
 * When `@colyseus/database` is installed, swap the adapter passed to
 * `defineServer({ database })` without changing MyRoom's gameplay or hooks.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_LIVE_CONFIG = Object.freeze({
  maxHp: 10,
  broadsideCooldownMs: 3000,
  roundWinsToFinish: 2,
});

export const DEFAULT_DATA_FILE = path.resolve(
  process.cwd(),
  process.env.GAME_DATA_FILE || "data/game-data.json"
);

function sanitizeLiveConfigPatch(patch = {}) {
  const next = {};
  if (Number.isInteger(patch.maxHp) && patch.maxHp > 0) {
    next.maxHp = patch.maxHp;
  }
  if (Number.isInteger(patch.broadsideCooldownMs) && patch.broadsideCooldownMs >= 0) {
    next.broadsideCooldownMs = patch.broadsideCooldownMs;
  }
  if (Number.isInteger(patch.roundWinsToFinish) && patch.roundWinsToFinish > 0) {
    next.roundWinsToFinish = patch.roundWinsToFinish;
  }
  return next;
}

function isTestRuntime() {
  return (
    process.env.NODE_ENV === "test" ||
    process.argv.some((arg) => arg.includes("mocha"))
  );
}

export class InMemoryGameDataAdapter {
  players = new Map();
  matches = [];
  liveConfig = { ...DEFAULT_LIVE_CONFIG };
  booted = false;

  /** Structural hook called by Colyseus 0.18 `Server.prepareServices()`. */
  async boot() {
    this.booted = true;
  }

  /** Structural hook called by Colyseus 0.18 on graceful shutdown. */
  async shutdown() {
    this.booted = false;
  }

  async getLiveConfig() {
    return { ...this.liveConfig };
  }

  async updateLiveConfig(patch) {
    this.liveConfig = {
      ...this.liveConfig,
      ...sanitizeLiveConfigPatch(patch),
    };
    return { ...this.liveConfig };
  }

  async ensurePlayer({ id, displayName = "Guest", isGuest = true }) {
    if (!id || typeof id !== "string") {
      throw new Error("Player id must be a non-empty string");
    }

    const existing = this.players.get(id);
    if (existing) {
      if (displayName && displayName !== existing.displayName) {
        existing.displayName = displayName;
        existing.updatedAt = new Date().toISOString();
      }
      return { ...existing };
    }

    const now = new Date().toISOString();
    const record = {
      id,
      displayName,
      isGuest: Boolean(isGuest),
      wins: 0,
      losses: 0,
      matchesPlayed: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.players.set(id, record);
    return { ...record };
  }

  async getPlayer(id) {
    const record = this.players.get(id);
    return record ? { ...record } : null;
  }

  async recordMatchResult({ roomName, winnerTeam, redW, greenW, participants = [] }) {
    const now = new Date().toISOString();
    const summary = {
      id: `match_${this.matches.length + 1}`,
      roomName,
      winnerTeam,
      redW,
      greenW,
      recordedAt: now,
      participants: participants.map((p) => ({
        playerId: p.playerId,
        displayName: p.displayName,
        team: p.team,
        won: p.team === winnerTeam,
      })),
    };

    this.matches.push(summary);

    for (const p of summary.participants) {
      if (!p.playerId) continue;
      await this.ensurePlayer({
        id: p.playerId,
        displayName: p.displayName || "Guest",
        isGuest: p.isGuest !== false,
      });
      const record = this.players.get(p.playerId);
      record.matchesPlayed += 1;
      if (p.won) {
        record.wins += 1;
      } else {
        record.losses += 1;
      }
      record.updatedAt = now;
    }

    return summary;
  }

  async getLeaderboard(limit = 10) {
    return Array.from(this.players.values())
      .sort((a, b) => {
        if (b.wins !== a.wins) return b.wins - a.wins;
        if (a.losses !== b.losses) return a.losses - b.losses;
        if (b.matchesPlayed !== a.matchesPlayed) return b.matchesPlayed - a.matchesPlayed;
        return a.id.localeCompare(b.id);
      })
      .slice(0, Math.max(0, limit))
      .map((p) => ({ ...p }));
  }

  reset() {
    this.players.clear();
    this.matches = [];
    this.liveConfig = { ...DEFAULT_LIVE_CONFIG };
  }
}

/**
 * File-backed adapter using atomic write-to-temp + rename so server restarts
 * preserve players, match history, leaderboards, and liveConfig.
 */
export class FileGameDataAdapter extends InMemoryGameDataAdapter {
  filePath;
  writeQueue = Promise.resolve();
  writeSeq = 0;

  constructor({ filePath = DEFAULT_DATA_FILE } = {}) {
    super();
    this.filePath = path.resolve(filePath);
  }

  async boot() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);

      this.players.clear();
      if (parsed && typeof parsed.players === "object" && parsed.players !== null) {
        const entries = Array.isArray(parsed.players)
          ? parsed.players
          : Object.values(parsed.players);
        for (const record of entries) {
          if (record && typeof record.id === "string") {
            this.players.set(record.id, { ...record });
          }
        }
      }

      this.matches = Array.isArray(parsed?.matches) ? parsed.matches : [];
      this.liveConfig = {
        ...DEFAULT_LIVE_CONFIG,
        ...sanitizeLiveConfigPatch(parsed?.liveConfig),
      };
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
      this.players.clear();
      this.matches = [];
      this.liveConfig = { ...DEFAULT_LIVE_CONFIG };
    }
    this.booted = true;
  }

  async shutdown() {
    await this.writeQueue;
    this.booted = false;
  }

  persist() {
    const snapshot = JSON.stringify(
      {
        players: Array.from(this.players.values()),
        matches: this.matches,
        liveConfig: this.liveConfig,
      },
      null,
      2
    );

    const run = async () => {
      await mkdir(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${++this.writeSeq}.tmp`;
      await writeFile(tmpPath, snapshot, "utf8");
      await rename(tmpPath, this.filePath);
    };

    // Keep the queue alive even if one write fails.
    this.writeQueue = this.writeQueue.then(run, run);
    return this.writeQueue;
  }

  async updateLiveConfig(patch) {
    const updated = await super.updateLiveConfig(patch);
    await this.persist();
    return updated;
  }

  async ensurePlayer(input) {
    const existed = this.players.has(input?.id);
    const prevName = existed ? this.players.get(input.id).displayName : undefined;
    const record = await super.ensurePlayer(input);
    if (!existed || record.displayName !== prevName) {
      await this.persist();
    }
    return record;
  }

  async recordMatchResult(result) {
    const summary = await super.recordMatchResult(result);
    await this.persist();
    return summary;
  }

  reset() {
    super.reset();
    void this.persist();
  }
}

export function createGameDataAdapter({ filePath = DEFAULT_DATA_FILE, useMemory = isTestRuntime() } = {}) {
  if (useMemory) {
    return new InMemoryGameDataAdapter();
  }
  return new FileGameDataAdapter({ filePath });
}

export const gameData = createGameDataAdapter();
