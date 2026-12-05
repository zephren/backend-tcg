import { Router, type Request } from "express";
import { createSession } from "better-sse";
import { z } from "zod";
import type { BaseCollectibleCard } from "@zephren/common-tcg";
import type { DeckService } from "../services/deckService";
import { RoomManager, type CreateRoomOptions } from "../services/roomManager";

const createRoomSchema = z.object({
  deckId: z.string().min(1),
  playerName: z.string().max(24).optional(),
  isBot: z.boolean().optional(),
  maxPlayers: z.number().int().min(2).optional(),
  bots: z
    .array(
      z.object({
        deckId: z.string().min(1),
        playerName: z.string().max(24).optional(),
      }),
    )
    .optional(),
});

const joinRoomSchema = z.object({
  deckId: z.string().min(1),
  playerName: z.string().max(24).optional(),
  isBot: z.boolean().optional(),
});

/**
 * Lightweight envelope schema for gameplay actions; per-action payload shapes
 * and rules are validated by `@zephren/tcg-engine` inside the configured match adapter.
 */
const matchActionSchema = z.object({
  type: z.string().min(1),
  payload: z.unknown().optional(),
});

function readPlayerToken(req: Request): string | undefined {
  const token = req.header("x-player-token")?.trim();
  return token && token.length > 0 ? token : undefined;
}

/**
 * Builds the Express API router for match room creation, joining, SSE streaming,
 * gameplay action submission, and rematches.
 */
export function createRoomsRouter<
  TFaction extends string = string,
  TCard extends BaseCollectibleCard<TFaction, string, string> = BaseCollectibleCard<
    TFaction,
    string,
    string
  >,
  TDeckCard = unknown,
>(
  manager: RoomManager<TFaction, TDeckCard>,
  deckService?: DeckService<TFaction, TCard>,
): Router {
  const router = Router();

  router.post("/rooms", (req, res) => {
    const parsed = createRoomSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid room creation request." });
      return;
    }

    const requesterAccountId = req.account?.id ?? null;
    const isHostBot = Boolean(parsed.data.isBot);
    const resolvedPlayerName =
      parsed.data.playerName?.trim() ||
      (!isHostBot && req.account ? req.account.username : undefined);

    let resolvedDeck = undefined;
    if (deckService) {
      const deckResult = deckService.resolvePlayableDeck(
        requesterAccountId,
        parsed.data.deckId,
      );
      if (!deckResult.ok) {
        res.status(400).json({ error: deckResult.error });
        return;
      }
      resolvedDeck = deckResult.deck;
    }

    let resolvedBots: CreateRoomOptions<TFaction>["bots"] = parsed.data.bots;
    if (parsed.data.bots && deckService) {
      const nextBots: NonNullable<CreateRoomOptions<TFaction>["bots"]> = [];
      for (const bot of parsed.data.bots) {
        const botDeckResult = deckService.resolvePlayableDeck(
          requesterAccountId,
          bot.deckId,
        );
        if (!botDeckResult.ok) {
          res.status(400).json({ error: botDeckResult.error });
          return;
        }
        nextBots.push({
          ...bot,
          resolvedDeck: botDeckResult.deck,
        });
      }
      resolvedBots = nextBots;
    }

    const result = manager.createRoom(
      parsed.data.deckId,
      resolvedPlayerName,
      {
        isBot: isHostBot,
        accountId: !isHostBot && req.account ? req.account.id : null,
        maxPlayers: parsed.data.maxPlayers,
        resolvedDeck,
        bots: resolvedBots,
      },
    );
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }

    res.status(201).json(result.response);
  });

  router.get("/rooms/:roomId", (req, res) => {
    const summary = manager.getRoomSummary(req.params.roomId);
    if (!summary) {
      res.status(404).json({ error: "Room not found." });
      return;
    }
    res.status(200).json(summary);
  });

  router.post("/rooms/:roomId/join", (req, res) => {
    const parsed = joinRoomSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid join room request." });
      return;
    }

    const requesterAccountId = req.account?.id ?? null;
    const isGuestBot = parsed.data.isBot ?? false;
    const resolvedPlayerName =
      parsed.data.playerName?.trim() ||
      (!isGuestBot && req.account ? req.account.username : undefined);

    let resolvedDeck = undefined;
    if (deckService) {
      const deckResult = deckService.resolvePlayableDeck(
        requesterAccountId,
        parsed.data.deckId,
      );
      if (!deckResult.ok) {
        res.status(400).json({ error: deckResult.error });
        return;
      }
      resolvedDeck = deckResult.deck;
    }

    const result = manager.joinRoom(
      req.params.roomId,
      parsed.data.deckId,
      resolvedPlayerName,
      isGuestBot,
      !isGuestBot && req.account ? req.account.id : null,
      resolvedDeck,
    );
    if (!result.ok) {
      const status =
        result.code === "not_found"
          ? 404
          : result.code === "room_full"
            ? 409
            : 400;
      res.status(status).json({ error: result.error });
      return;
    }

    res.status(200).json(result.response);
  });

  router.post("/rooms/:roomId/start", (req, res) => {
    const result = manager.startRoom(req.params.roomId, readPlayerToken(req));
    if (!result.ok) {
      const status =
        result.code === "not_found"
          ? 404
          : result.code === "unauthorized"
            ? 401
            : result.code === "not_ready"
              ? 409
              : 400;
      res.status(status).json({ ok: false, error: result.error });
      return;
    }

    res.status(200).json({ ok: true, roomState: result.roomState });
  });

  router.get("/rooms/:roomId/state", (req, res) => {
    const result = manager.getRoomState(req.params.roomId, readPlayerToken(req));
    if (!result.ok) {
      res.status(result.code === "not_found" ? 404 : 401).json({
        error: result.error,
      });
      return;
    }

    res.status(200).json(result.roomState);
  });

  router.get("/rooms/:roomId/events", async (req, res) => {
    const auth = manager.authenticateSeat(
      req.params.roomId,
      readPlayerToken(req),
    );
    if (!auth.ok) {
      res.status(auth.code === "not_found" ? 404 : 401).json({
        error: auth.error,
      });
      return;
    }

    const session = await createSession(req, res);
    manager.registerSseSession(auth.room, auth.playerId, session);
  });

  router.post("/rooms/:roomId/actions", (req, res) => {
    const parsed = matchActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ ok: false, error: "Invalid match action payload." });
      return;
    }

    const result = manager.submitAction(
      req.params.roomId,
      readPlayerToken(req),
      parsed.data,
    );
    if (!result.ok) {
      const status =
        result.code === "not_found"
          ? 404
          : result.code === "unauthorized"
            ? 401
            : result.code === "not_ready"
              ? 409
              : 400;
      res.status(status).json({ ok: false, error: result.error });
      return;
    }

    res.status(200).json({ ok: true, roomState: result.roomState });
  });

  router.post("/rooms/:roomId/rematch", (req, res) => {
    const result = manager.rematchRoom(req.params.roomId, readPlayerToken(req));
    if (!result.ok) {
      const status =
        result.code === "not_found"
          ? 404
          : result.code === "unauthorized"
            ? 401
            : 409;
      res.status(status).json({ ok: false, error: result.error });
      return;
    }

    res.status(200).json({ ok: true, roomState: result.roomState });
  });

  return router;
}
