import type { Server } from "node:http";
import type { Database } from "bun:sqlite";
import type { Express } from "express";
import type { BaseCollectibleCard } from "@zephren/common-tcg";
import { createTcgApp } from "./app";
import { openTcgDatabase, resolveDefaultDbPath } from "./db";
import { AccountService } from "./services/accountService";
import { DeckService } from "./services/deckService";
import { InventoryService } from "./services/inventoryService";
import { RoomManager } from "./services/roomManager";
import type { TcgBackendConfig } from "./types";

export interface StartTcgServerOptions {
  port?: number;
  dbPath?: string;
  /** Optional display label printed once the HTTP server is listening. */
  startupMessage?: string;
  /** Whether to register SIGINT/SIGTERM graceful shutdown handlers (default: true). */
  registerSignalHandlers?: boolean;
}

export interface RunningTcgServer<
  TFaction extends string = string,
  TRarity extends string = string,
  TCard extends BaseCollectibleCard<TFaction, TRarity, string> = BaseCollectibleCard<
    TFaction,
    TRarity,
    string
  >,
  TDeckCard = unknown,
> {
  app: Express;
  server: Server;
  db: Database;
  accountService: AccountService;
  inventoryService: InventoryService<TFaction, TRarity, TCard>;
  deckService: DeckService<TFaction, TCard>;
  roomManager: RoomManager<TFaction, TDeckCard>;
  shutdown: () => void;
}

/**
 * Boots a full authoritative TCG backend server:
 * opens SQLite, prunes expired sessions, starts room TTL cleanup, binds Express,
 * and wires graceful SIGINT/SIGTERM shutdown.
 */
export function startTcgServer<
  TFaction extends string = string,
  TRarity extends string = string,
  TCard extends BaseCollectibleCard<TFaction, TRarity, string> = BaseCollectibleCard<
    TFaction,
    TRarity,
    string
  >,
  TDeckCard = unknown,
>(
  config: TcgBackendConfig<TFaction, TRarity, TCard, TDeckCard>,
  options?: StartTcgServerOptions,
): RunningTcgServer<TFaction, TRarity, TCard, TDeckCard> {
  const port = options?.port ?? Number(process.env.PORT);
  const resolvedDbPath =
    options?.dbPath ??
    resolveDefaultDbPath(config.dbPathEnvVar, config.defaultDbPath);

  const db = openTcgDatabase(resolvedDbPath);
  const accountService = new AccountService(db, {
    sessionTtlMs: config.sessionTtlMs,
  });
  const inventoryService = new InventoryService(db, config);
  const deckService = new DeckService(
    db,
    inventoryService as unknown as InventoryService<TFaction, string, TCard>,
    config,
  );
  const roomManager = new RoomManager({
    starterDecks: config.starterDecks,
    match: config.match,
    minPlayers: config.minPlayers,
    maxPlayers: config.maxPlayers,
    roomTtlMs: config.roomTtlMs,
    botActionDelayMs: config.botActionDelayMs,
    maxBotActionsPerTurn: config.maxBotActionsPerTurn,
  });

  // Remove expired session rows on startup
  accountService.cleanupExpiredSessions();

  const app = createTcgApp(config, {
    db,
    roomManager,
    accountService,
    inventoryService,
    deckService,
  });

  roomManager.startCleanupTimer();

  const server = app.listen(port, () => {
    console.log(
      options?.startupMessage ??
        `TCG Multiplayer Backend listening on port ${port}`,
    );
  });

  const shutdown = (signal = "shutdown"): void => {
    console.log(`Received ${signal}. Shutting down TCG backend...`);
    roomManager.closeAllSessions();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => {
      db.close();
      process.exit(1);
    }, 5000).unref();
  };

  if (options?.registerSignalHandlers !== false) {
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  }

  return {
    app,
    server,
    db,
    accountService,
    inventoryService,
    deckService,
    roomManager,
    shutdown: () => shutdown("manual"),
  };
}
