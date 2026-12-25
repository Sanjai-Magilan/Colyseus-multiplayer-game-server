/**
 * Game data adapter for "Ships of War" (Colyseus 0.18).
 *
 * `@colyseus/database` is not yet installed in this repository, so this module
 * provides an in-memory adapter matching Colyseus 0.18's structural
 * `defineServer({ database: { boot(), shutdown() } })` contract and covering:
 *   - Player identity & cloud saves (wins, losses, matchesPlayed)
 *   - Match history recording
 *   - Leaderboards
 *   - Live configs (maxHp, broadsideCooldownMs, roundWinsToFinish)
 *
 * When `@colyseus/database` is installed, swap the internal Map stores here
 * (or pass the `@colyseus/database` instance to `defineServer({ database })`)
 * without changing MyRoom's gameplay or persistence hooks.
 */

export const DEFAULT_LIVE_CONFIG = Object.freeze({
  maxHp: 10,
  broadsideCooldownMs: 3000,
  roundWinsToFinish: 2,
});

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

export const gameData = new InMemoryGameDataAdapter();
