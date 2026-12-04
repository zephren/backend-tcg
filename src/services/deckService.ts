import crypto from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  cloneStarterDeckWithInventory,
  deckSlotsToDeckDefinition,
  deriveDeckFactions,
  validateCustomDeck,
  type BaseCollectibleCard,
  type CardHoloMaskMode,
  type CardVariant,
  type CreateDeckRequest,
  type CustomDeck,
  type DeckCardSlot,
  type DeckDefinition,
  type DeckValidationRules,
  type HoloShaderId,
  type InventoryCardEntry,
  type UpdateDeckRequest,
} from "@zephren/common-tcg";
import type { InventoryService } from "./inventoryService";

interface DeckRow {
  id: string;
  account_id: number;
  name: string;
  description: string;
  cards_json: string;
  created_at: string;
  updated_at: string;
}

const VALID_SHADERS: ReadonlySet<string> = new Set<HoloShaderId>([
  "none",
  "silver",
  "etched",
  "cosmos",
  "prismatic",
]);

const VALID_VARIANTS: ReadonlySet<string> = new Set<CardVariant>([
  "standard",
  "full-art",
]);

const VALID_MASKS: ReadonlySet<string> = new Set<CardHoloMaskMode>([
  "art-only",
  "border-only",
  "full-face",
]);

const MAX_DECK_NAME_LENGTH = 60;
const MAX_DECK_DESCRIPTION_LENGTH = 300;
const MAX_STORED_CARDS_PER_DECK = 120;

/**
 * Game rules & catalog required by `DeckService`.
 */
export interface DeckServiceConfig<
  TFaction extends string = string,
  TCard extends BaseCollectibleCard<TFaction, string, string> = BaseCollectibleCard<
    TFaction,
    string,
    string
  >,
> {
  cardsById: ReadonlyMap<string, TCard>;
  starterDecks: readonly DeckDefinition<TFaction>[];
  deckRules: DeckValidationRules<TFaction, TCard>;
}

/**
 * Optional runtime overrides for `DeckService`.
 */
export interface DeckServiceOptions {
  nowProvider?: () => Date;
}

/**
 * Domain error raised by `DeckService` with an associated HTTP status code.
 */
export class DeckServiceError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "DeckServiceError";
    this.status = status;
  }
}

export type ResolvePlayableDeckResult<TFaction extends string = string> =
  | { ok: true; deck: DeckDefinition<TFaction> }
  | { ok: false; error: string };

function parseDeckCards(cardsJson: string): DeckCardSlot[] {
  try {
    const parsed = JSON.parse(cardsJson);
    if (!Array.isArray(parsed)) return [];
    const slots: DeckCardSlot[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof item.cardId === "string" &&
        typeof item.holoShader === "string" &&
        VALID_SHADERS.has(item.holoShader)
      ) {
        const variant: CardVariant =
          typeof item.variant === "string" && VALID_VARIANTS.has(item.variant)
            ? (item.variant as CardVariant)
            : "standard";
        const holoMask: CardHoloMaskMode =
          typeof item.holoMask === "string" && VALID_MASKS.has(item.holoMask)
            ? (item.holoMask as CardHoloMaskMode)
            : "full-face";
        slots.push({
          cardId: item.cardId,
          holoShader: item.holoShader as HoloShaderId,
          holoMask,
          variant,
        });
      }
    }
    return slots;
  } catch {
    return [];
  }
}

function normalizeDeckName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) {
    throw new DeckServiceError("Deck name is required.", 400);
  }
  return trimmed.slice(0, MAX_DECK_NAME_LENGTH);
}

function normalizeDeckDescription(rawDescription: string | undefined): string {
  return (rawDescription ?? "").trim().slice(0, MAX_DECK_DESCRIPTION_LENGTH);
}

function normalizeDeckCards(cards: DeckCardSlot[] | undefined): DeckCardSlot[] {
  if (!cards) return [];
  if (cards.length > MAX_STORED_CARDS_PER_DECK) {
    throw new DeckServiceError(
      `Deck cannot store more than ${MAX_STORED_CARDS_PER_DECK} cards.`,
      400,
    );
  }
  return cards.map((slot) => {
    if (!VALID_SHADERS.has(slot.holoShader)) {
      throw new DeckServiceError(
        `Invalid holo finish "${slot.holoShader}".`,
        400,
      );
    }
    const variant = slot.variant ?? "standard";
    if (!VALID_VARIANTS.has(variant)) {
      throw new DeckServiceError(`Invalid art variant "${variant}".`, 400);
    }
    const holoMask = slot.holoMask ?? "full-face";
    if (!VALID_MASKS.has(holoMask)) {
      throw new DeckServiceError(`Invalid holo mask "${holoMask}".`, 400);
    }
    return {
      cardId: slot.cardId,
      holoShader: slot.holoShader,
      holoMask,
      variant,
    };
  });
}

/**
 * Manages persisted account-owned custom decks and validates them against
 * both constructed rules and the player's current inventory.
 */
export class DeckService<
  TFaction extends string = string,
  TCard extends BaseCollectibleCard<TFaction, string, string> = BaseCollectibleCard<
    TFaction,
    string,
    string
  >,
> {
  private readonly nowProvider: () => Date;

  constructor(
    private readonly db: Database,
    private readonly inventoryService: InventoryService<TFaction, string, TCard>,
    private readonly config: DeckServiceConfig<TFaction, TCard>,
    options?: DeckServiceOptions,
  ) {
    this.nowProvider = options?.nowProvider ?? (() => new Date());
  }

  private hydrateDeck(
    row: DeckRow,
    inventoryEntries: InventoryCardEntry[],
  ): CustomDeck<TFaction> {
    const cards = parseDeckCards(row.cards_json);
    return {
      id: row.id,
      accountId: row.account_id,
      name: row.name,
      description: row.description,
      factions: deriveDeckFactions(
        cards,
        this.config.cardsById,
        this.config.deckRules.neutralFaction,
      ),
      cards,
      validation: validateCustomDeck(
        cards,
        this.config.cardsById,
        this.config.deckRules,
        inventoryEntries,
      ),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Lists all custom decks belonging to an account, ordered by most recently updated.
   */
  listDecks(accountId: number): CustomDeck<TFaction>[] {
    const rows = this.db
      .query<DeckRow, [number]>(
        `SELECT id, account_id, name, description, cards_json, created_at, updated_at
         FROM account_decks
         WHERE account_id = ?
         ORDER BY updated_at DESC, id ASC`,
      )
      .all(accountId);

    const { entries } = this.inventoryService.getInventory(accountId);
    return rows.map((row) => this.hydrateDeck(row, entries));
  }

  /**
   * Returns a single custom deck owned by the account, or null if not found.
   */
  getDeck(accountId: number, deckId: string): CustomDeck<TFaction> | null {
    const row = this.db
      .query<DeckRow, [string, number]>(
        `SELECT id, account_id, name, description, cards_json, created_at, updated_at
         FROM account_decks
         WHERE id = ? AND account_id = ?`,
      )
      .get(deckId, accountId);

    if (!row) return null;
    const { entries } = this.inventoryService.getInventory(accountId);
    return this.hydrateDeck(row, entries);
  }

  /**
   * Creates a new custom deck (may be an incomplete draft).
   */
  createDeck(
    accountId: number,
    input: CreateDeckRequest,
  ): CustomDeck<TFaction> {
    const name = normalizeDeckName(input.name);
    const description = normalizeDeckDescription(input.description);
    const cards = normalizeDeckCards(input.cards);
    const nowIso = this.nowProvider().toISOString();
    const id = `deck_${crypto.randomBytes(6).toString("hex")}`;

    this.db
      .query(
        `INSERT INTO account_decks (id, account_id, name, description, cards_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        accountId,
        name,
        description,
        JSON.stringify(cards),
        nowIso,
        nowIso,
      );

    const { entries } = this.inventoryService.getInventory(accountId);
    return this.hydrateDeck(
      {
        id,
        account_id: accountId,
        name,
        description,
        cards_json: JSON.stringify(cards),
        created_at: nowIso,
        updated_at: nowIso,
      },
      entries,
    );
  }

  /**
   * Updates an existing custom deck's metadata and/or individual card list.
   */
  updateDeck(
    accountId: number,
    deckId: string,
    input: UpdateDeckRequest,
  ): CustomDeck<TFaction> {
    const existing = this.db
      .query<DeckRow, [string, number]>(
        `SELECT id, account_id, name, description, cards_json, created_at, updated_at
         FROM account_decks
         WHERE id = ? AND account_id = ?`,
      )
      .get(deckId, accountId);

    if (!existing) {
      throw new DeckServiceError("Deck not found.", 404);
    }

    const nextName =
      input.name !== undefined
        ? normalizeDeckName(input.name)
        : existing.name;
    const nextDescription =
      input.description !== undefined
        ? normalizeDeckDescription(input.description)
        : existing.description;
    const nextCardsJson =
      input.cards !== undefined
        ? JSON.stringify(normalizeDeckCards(input.cards))
        : existing.cards_json;
    const nowIso = this.nowProvider().toISOString();

    this.db
      .query(
        `UPDATE account_decks
         SET name = ?, description = ?, cards_json = ?, updated_at = ?
         WHERE id = ? AND account_id = ?`,
      )
      .run(
        nextName,
        nextDescription,
        nextCardsJson,
        nowIso,
        deckId,
        accountId,
      );

    const { entries } = this.inventoryService.getInventory(accountId);
    return this.hydrateDeck(
      {
        ...existing,
        name: nextName,
        description: nextDescription,
        cards_json: nextCardsJson,
        updated_at: nowIso,
      },
      entries,
    );
  }

  /**
   * Duplicates an existing custom deck belonging to the account.
   */
  duplicateDeck(accountId: number, deckId: string): CustomDeck<TFaction> {
    const existing = this.getDeck(accountId, deckId);
    if (!existing) {
      throw new DeckServiceError("Deck not found.", 404);
    }

    const baseCopyName = `${existing.name} (Copy)`.slice(
      0,
      MAX_DECK_NAME_LENGTH,
    );
    return this.createDeck(accountId, {
      name: baseCopyName,
      description: existing.description,
      cards: existing.cards,
    });
  }

  /**
   * Clones a starter deck into a new custom deck using only card copies the player owns.
   */
  cloneStarterDeck(
    accountId: number,
    starterDeckId: string,
  ): CustomDeck<TFaction> {
    const starter = this.config.starterDecks.find(
      (deck) => deck.id === starterDeckId,
    );
    if (!starter) {
      throw new DeckServiceError("Starter deck not found.", 404);
    }

    const { entries } = this.inventoryService.getInventory(accountId);
    const ownedSlots = cloneStarterDeckWithInventory(starter, entries);
    return this.createDeck(accountId, {
      name: `${starter.name} (Custom)`.slice(0, MAX_DECK_NAME_LENGTH),
      description: starter.description,
      cards: ownedSlots,
    });
  }

  /**
   * Permanently deletes a custom deck owned by the account.
   */
  deleteDeck(accountId: number, deckId: string): void {
    const result = this.db
      .query("DELETE FROM account_decks WHERE id = ? AND account_id = ?")
      .run(deckId, accountId);

    if (result.changes === 0) {
      throw new DeckServiceError("Deck not found.", 404);
    }
  }

  /**
   * Resolves a deckId for starting or joining a match:
   * - Starter decks are always playable by any player or bot.
   * - Custom decks require a signed-in owner and must pass full rules + inventory validation.
   */
  resolvePlayableDeck(
    accountId: number | null,
    deckId: string,
  ): ResolvePlayableDeckResult<TFaction> {
    const starter = this.config.starterDecks.find((deck) => deck.id === deckId);
    if (starter) {
      return { ok: true, deck: starter };
    }

    if (accountId === null) {
      return {
        ok: false,
        error: `Unknown deck "${deckId}". Sign in to use custom decks.`,
      };
    }

    const customDeck = this.getDeck(accountId, deckId);
    if (!customDeck) {
      return {
        ok: false,
        error: `Deck "${deckId}" was not found for your account.`,
      };
    }

    if (!customDeck.validation.valid) {
      return {
        ok: false,
        error:
          customDeck.validation.errors[0] ??
          "Custom deck is not valid for match play.",
      };
    }

    return {
      ok: true,
      deck: deckSlotsToDeckDefinition(
        customDeck.id,
        customDeck.name,
        customDeck.description,
        customDeck.cards,
        this.config.cardsById,
        this.config.deckRules.neutralFaction,
      ),
    };
  }
}
