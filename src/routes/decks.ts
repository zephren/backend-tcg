import { Router, type Response } from "express";
import { z } from "zod";
import type { BaseCollectibleCard } from "@zephren/common-tcg";
import { requireAccountMiddleware } from "../middleware/auth";
import { DeckService, DeckServiceError } from "../services/deckService";

const holoShaderSchema = z.enum([
  "none",
  "silver",
  "etched",
  "cosmos",
  "prismatic",
]);

const cardVariantSchema = z.enum(["standard", "full-art"]);
const holoMaskSchema = z.enum(["art-only", "border-only", "full-face"]);

const deckCardSlotSchema = z.object({
  cardId: z.string().trim().min(1),
  holoShader: holoShaderSchema,
  holoMask: holoMaskSchema.default("full-face"),
  variant: cardVariantSchema.default("standard"),
});

const createDeckSchema = z.object({
  name: z.string().trim().min(1, "Deck name is required.").max(60),
  description: z.string().max(300).optional(),
  cards: z.array(deckCardSlotSchema).max(120).optional(),
});

const updateDeckSchema = z.object({
  name: z.string().trim().min(1, "Deck name cannot be empty.").max(60).optional(),
  description: z.string().max(300).optional(),
  cards: z.array(deckCardSlotSchema).max(120).optional(),
});

const cloneStarterSchema = z.object({
  starterDeckId: z.string().trim().min(1, "starterDeckId is required."),
});

function handleDeckError(error: unknown, res: Response): void {
  if (error instanceof DeckServiceError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  const message =
    error instanceof Error ? error.message : "Internal server error";
  res.status(500).json({ error: message });
}

/**
 * Builds the Express router for account-scoped custom deck CRUD and cloning.
 */
export function createDecksRouter<
  TFaction extends string = string,
  TCard extends BaseCollectibleCard<TFaction, string, string> = BaseCollectibleCard<
    TFaction,
    string,
    string
  >,
>(deckService: DeckService<TFaction, TCard>): Router {
  const router = Router();

  router.get("/decks", requireAccountMiddleware, (req, res) => {
    try {
      const decks = deckService.listDecks(req.account!.id);
      res.status(200).json({ decks });
    } catch (error) {
      handleDeckError(error, res);
    }
  });

  router.get("/decks/:deckId", requireAccountMiddleware, (req, res) => {
    try {
      const deckId = String(req.params.deckId);
      const deck = deckService.getDeck(req.account!.id, deckId);
      if (!deck) {
        res.status(404).json({ error: "Deck not found." });
        return;
      }
      res.status(200).json({ deck });
    } catch (error) {
      handleDeckError(error, res);
    }
  });

  router.post("/decks", requireAccountMiddleware, (req, res) => {
    const parsed = createDeckSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid deck payload.",
      });
      return;
    }

    try {
      const deck = deckService.createDeck(req.account!.id, parsed.data);
      res.status(201).json({ deck });
    } catch (error) {
      handleDeckError(error, res);
    }
  });

  router.post("/decks/clone-starter", requireAccountMiddleware, (req, res) => {
    const parsed = cloneStarterSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid clone request.",
      });
      return;
    }

    try {
      const deck = deckService.cloneStarterDeck(
        req.account!.id,
        parsed.data.starterDeckId,
      );
      res.status(201).json({ deck });
    } catch (error) {
      handleDeckError(error, res);
    }
  });

  router.post(
    "/decks/:deckId/duplicate",
    requireAccountMiddleware,
    (req, res) => {
      try {
        const deckId = String(req.params.deckId);
        const deck = deckService.duplicateDeck(req.account!.id, deckId);
        res.status(201).json({ deck });
      } catch (error) {
        handleDeckError(error, res);
      }
    },
  );

  router.patch("/decks/:deckId", requireAccountMiddleware, (req, res) => {
    const parsed = updateDeckSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid deck update payload.",
      });
      return;
    }

    try {
      const deckId = String(req.params.deckId);
      const deck = deckService.updateDeck(req.account!.id, deckId, parsed.data);
      res.status(200).json({ deck });
    } catch (error) {
      handleDeckError(error, res);
    }
  });

  router.delete("/decks/:deckId", requireAccountMiddleware, (req, res) => {
    try {
      const deckId = String(req.params.deckId);
      deckService.deleteDeck(req.account!.id, deckId);
      res.status(200).json({ ok: true });
    } catch (error) {
      handleDeckError(error, res);
    }
  });

  return router;
}
