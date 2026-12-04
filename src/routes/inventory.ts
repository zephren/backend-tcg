import { Router, type Response } from "express";
import { z } from "zod";
import type { BaseCollectibleCard } from "@zephren/common-tcg";
import { requireAccountMiddleware } from "../middleware/auth";
import {
  InventoryService,
  InventoryServiceError,
} from "../services/inventoryService";

const openPackSchema = z.object({
  packId: z.string().trim().min(1, "packId is required."),
});

function handleInventoryError(error: unknown, res: Response): void {
  if (error instanceof InventoryServiceError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  const message =
    error instanceof Error ? error.message : "Internal server error";
  res.status(500).json({ error: message });
}

/**
 * Builds the Express router for booster pack listings, daily pack opening, and player inventory.
 */
export function createInventoryRouter<
  TFaction extends string = string,
  TRarity extends string = string,
  TCard extends BaseCollectibleCard<TFaction, TRarity, string> = BaseCollectibleCard<
    TFaction,
    TRarity,
    string
  >,
>(inventoryService: InventoryService<TFaction, TRarity, TCard>): Router {
  const router = Router();

  router.get("/packs", (req, res) => {
    try {
      const dailyStatus = req.account
        ? inventoryService.getDailyPackStatus(req.account.id)
        : null;
      res.status(200).json({
        packs: inventoryService.getBoosterPacks(),
        dailyStatus,
      });
    } catch (error) {
      handleInventoryError(error, res);
    }
  });

  router.post("/packs/open", requireAccountMiddleware, (req, res) => {
    const parsed = openPackSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid pack open request.",
      });
      return;
    }

    try {
      const result = inventoryService.openDailyPack(
        req.account!.id,
        parsed.data.packId,
      );
      res.status(201).json(result);
    } catch (error) {
      handleInventoryError(error, res);
    }
  });

  router.get("/inventory", requireAccountMiddleware, (req, res) => {
    try {
      const inventory = inventoryService.getInventory(req.account!.id);
      res.status(200).json(inventory);
    } catch (error) {
      handleInventoryError(error, res);
    }
  });

  return router;
}
