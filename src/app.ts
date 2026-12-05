import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import type { Database } from "bun:sqlite";
import type { BaseCollectibleCard } from "@zephren/common-tcg";
import { openTcgDatabase } from "./db";
import { createAttachAccountMiddleware } from "./middleware/auth";
import { createAuthRouter } from "./routes/auth";
import { createDecksRouter } from "./routes/decks";
import { createInventoryRouter } from "./routes/inventory";
import { createRoomsRouter } from "./routes/rooms";
import {
  AccountService,
  DEFAULT_SESSION_COOKIE_NAME,
  DEFAULT_SESSION_TTL_MS,
} from "./services/accountService";
import { DeckService } from "./services/deckService";
import { InventoryService } from "./services/inventoryService";
import { RoomManager } from "./services/roomManager";
import type { TcgBackendConfig } from "./types";

/**
 * Optional service/database overrides passed to `createTcgApp` (useful in tests or custom wiring).
 */
export interface CreateTcgAppOverrides<
  TFaction extends string = string,
  TRarity extends string = string,
  TCard extends BaseCollectibleCard<TFaction, TRarity, string> = BaseCollectibleCard<
    TFaction,
    TRarity,
    string
  >,
  TDeckCard = unknown,
> {
  db?: Database;
  roomManager?: RoomManager<TFaction, TDeckCard>;
  accountService?: AccountService;
  inventoryService?: InventoryService<TFaction, TRarity, TCard>;
  deckService?: DeckService<TFaction, TCard>;
}

/**
 * Creates the Express application for an authoritative TCG multiplayer server.
 */
export function createTcgApp<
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
  overrides?: CreateTcgAppOverrides<TFaction, TRarity, TCard, TDeckCard>,
): Express {
  const app = express();

  const activeDb =
    overrides?.db ??
    overrides?.accountService?.getDatabase() ??
    openTcgDatabase(":memory:");

  const activeAccountService =
    overrides?.accountService ??
    new AccountService(activeDb, { sessionTtlMs: config.sessionTtlMs });

  const activeInventoryService =
    overrides?.inventoryService ??
    new InventoryService(activeAccountService.getDatabase(), config);

  const activeDeckService =
    overrides?.deckService ??
    new DeckService(
      activeAccountService.getDatabase(),
      activeInventoryService as unknown as InventoryService<
        TFaction,
        string,
        TCard
      >,
      config,
    );

  const activeRoomManager =
    overrides?.roomManager ??
    new RoomManager({
      starterDecks: config.starterDecks,
      match: config.match,
      minPlayers: config.minPlayers,
      maxPlayers: config.maxPlayers,
      roomTtlMs: config.roomTtlMs,
      botActionDelayMs: config.botActionDelayMs,
      maxBotActionsPerTurn: config.maxBotActionsPerTurn,
    });

  const sessionCookieName =
    config.sessionCookieName ?? DEFAULT_SESSION_COOKIE_NAME;
  const sessionTtlMs = config.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;

  app.use(
    cors(
      config.corsOptions ?? {
        origin: true,
        credentials: true,
        methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
        allowedHeaders: [
          "Accept",
          "Content-Type",
          "X-Player-Token",
          "Last-Event-ID",
        ],
      },
    ),
  );

  app.use(cookieParser());
  app.use(express.json({ limit: "256kb" }));

  app.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      rooms: activeRoomManager.getRoomCount(),
      timestamp: new Date().toISOString(),
    });
  });

  app.use(
    "/api",
    createAttachAccountMiddleware(activeAccountService, sessionCookieName),
  );
  app.use(
    "/api",
    createAuthRouter(activeAccountService, { sessionCookieName, sessionTtlMs }),
  );
  app.use("/api", createInventoryRouter(activeInventoryService));
  app.use("/api", createDecksRouter(activeDeckService));
  app.use("/api", createRoomsRouter(activeRoomManager, activeDeckService));

  app.use((req, res) => {
    res.status(404).json({
      error: `Route not found: ${req.method} ${req.path}`,
    });
  });

  app.use(
    (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      const message =
        err instanceof Error ? err.message : "Internal server error";
      res.status(500).json({ error: message });
    },
  );

  return app;
}
