import crypto from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  rollBoosterPack,
  type BaseCollectibleCard,
  type BoosterPackConfig,
  type CardHoloMaskMode,
  type CardVariant,
  type DailyPackOpeningRecord,
  type DailyPackStatus,
  type HoloShaderId,
  type InventoryCardEntry,
  type InventoryResponse,
  type InventorySummary,
  type OpenPackResponse,
  type PulledPackCard,
} from "@zephren/common-tcg";

export const DEFAULT_UNLIMITED_PACKS_ENV_VAR = "TCG_UNLIMITED_PACKS";

interface InventoryRow {
  account_id: number;
  card_id: string;
  holo_shader: string;
  holo_mask: string;
  variant: string;
  quantity: number;
  first_acquired_at: string;
  updated_at: string;
}

interface PackOpeningRow {
  id: number;
  account_id: number;
  pack_id: string;
  utc_day: string;
  cards_json: string;
  opened_at: string;
}

/**
 * Game catalog and runtime options for `InventoryService`.
 */
export interface InventoryServiceConfig<
  TFaction extends string = string,
  TRarity extends string = string,
  TCard extends BaseCollectibleCard<TFaction, TRarity, string> = BaseCollectibleCard<
    TFaction,
    TRarity,
    string
  >,
> {
  cards: readonly TCard[];
  rarities: readonly TRarity[];
  boosterPacks: readonly BoosterPackConfig<TFaction, TRarity, string>[];
  defaultHoloMaskWeights?: Partial<Record<CardHoloMaskMode, number>>;
  unlimitedPacksEnvVar?: string;
}

/**
 * Optional runtime overrides for `InventoryService` (useful in tests).
 */
export interface InventoryServiceOptions {
  nowProvider?: () => Date;
  rng?: () => number;
  ignoreDailyLimit?: boolean;
}

/**
 * Domain error raised by `InventoryService` with an associated HTTP status code.
 */
export class InventoryServiceError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "InventoryServiceError";
    this.status = status;
  }
}

/**
 * Cryptographically uniform float in [0, 1) for server-authoritative pack rolls.
 */
function cryptoRandomFloat(): number {
  return crypto.randomBytes(4).readUInt32BE(0) / 0x100000000;
}

/**
 * Formats a Date as a UTC calendar day key (YYYY-MM-DD).
 */
export function getUtcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Computes the next 00:00:00.000Z boundary following the provided Date.
 */
export function getNextUtcResetIso(date: Date): string {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1),
  ).toISOString();
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.toUpperCase().includes("UNIQUE CONSTRAINT FAILED")
  );
}

function toFinishKey(
  cardId: string,
  holoShader: HoloShaderId,
  holoMask: CardHoloMaskMode,
  variant: CardVariant,
): string {
  return `${cardId}::${holoShader}::${holoMask}::${variant}`;
}

function parseOpeningCards<TRarity extends string>(
  cardsJson: string,
): PulledPackCard<TRarity>[] {
  try {
    const parsed = JSON.parse(cardsJson);
    return Array.isArray(parsed) ? (parsed as PulledPackCard<TRarity>[]) : [];
  } catch {
    return [];
  }
}

/**
 * Enables unlimited booster pack opening locally when the configured env var
 * (default `TCG_UNLIMITED_PACKS`) is `true` or `1`, automatically disabled in production.
 */
export function isUnlimitedPacksEnabled(
  env: NodeJS.ProcessEnv = process.env,
  envVar: string = DEFAULT_UNLIMITED_PACKS_ENV_VAR,
): boolean {
  if (env.NODE_ENV === "production" || env.ENVIRONMENT === "production") {
    return false;
  }
  const raw = env[envVar]?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

/**
 * Manages player card inventories and daily UTC booster pack openings.
 */
export class InventoryService<
  TFaction extends string = string,
  TRarity extends string = string,
  TCard extends BaseCollectibleCard<TFaction, TRarity, string> = BaseCollectibleCard<
    TFaction,
    TRarity,
    string
  >,
> {
  private readonly packsById: ReadonlyMap<
    string,
    BoosterPackConfig<TFaction, TRarity, string>
  >;
  private readonly nowProvider: () => Date;
  private readonly rng: () => number;
  private readonly ignoreDailyLimit: boolean;

  constructor(
    private readonly db: Database,
    private readonly config: InventoryServiceConfig<TFaction, TRarity, TCard>,
    options?: InventoryServiceOptions,
  ) {
    this.packsById = new Map(config.boosterPacks.map((pack) => [pack.id, pack]));
    this.nowProvider = options?.nowProvider ?? (() => new Date());
    this.rng = options?.rng ?? cryptoRandomFloat;
    this.ignoreDailyLimit =
      options?.ignoreDailyLimit ??
      isUnlimitedPacksEnabled(
        process.env,
        config.unlimitedPacksEnvVar ?? DEFAULT_UNLIMITED_PACKS_ENV_VAR,
      );
  }

  /** Returns all configured booster packs for public listing. */
  getBoosterPacks(): readonly BoosterPackConfig<TFaction, TRarity, string>[] {
    return this.config.boosterPacks;
  }

  /**
   * Returns all owned (cardId, holoShader, holoMask, variant) stacks and summary totals for an account.
   */
  getInventory(accountId: number): InventoryResponse {
    const rows = this.db
      .query<InventoryRow, [number]>(
        `SELECT account_id, card_id, holo_shader, holo_mask, variant, quantity, first_acquired_at, updated_at
         FROM account_inventory
         WHERE account_id = ? AND quantity > 0
         ORDER BY card_id ASC, holo_shader ASC, holo_mask ASC, variant ASC`,
      )
      .all(accountId);

    const uniqueCardIds = new Set<string>();
    let totalCards = 0;
    let totalHoloCards = 0;
    let totalFullArtCards = 0;

    const entries: InventoryCardEntry[] = rows.map((row) => {
      const holoShader = row.holo_shader as HoloShaderId;
      const holoMask = (row.holo_mask || "full-face") as CardHoloMaskMode;
      const variant = row.variant as CardVariant;
      uniqueCardIds.add(row.card_id);
      totalCards += row.quantity;
      if (holoShader !== "none") {
        totalHoloCards += row.quantity;
      }
      if (variant === "full-art") {
        totalFullArtCards += row.quantity;
      }

      return {
        cardId: row.card_id,
        holoShader,
        holoMask,
        variant,
        quantity: row.quantity,
        firstAcquiredAt: row.first_acquired_at,
        updatedAt: row.updated_at,
      };
    });

    const summary: InventorySummary = {
      totalCards,
      uniqueCards: uniqueCardIds.size,
      totalHoloCards,
      totalFullArtCards,
      uniqueFinishes: entries.length,
    };

    return { entries, summary };
  }

  /**
   * Returns whether the account can open today's UTC daily booster pack and any prior pull today.
   */
  getDailyPackStatus(accountId: number): DailyPackStatus<TRarity> {
    const now = this.nowProvider();
    const utcDay = getUtcDayKey(now);
    const nextResetAt = getNextUtcResetIso(now);

    const row = this.db
      .query<PackOpeningRow, [number, string]>(
        `SELECT id, account_id, pack_id, utc_day, cards_json, opened_at
         FROM pack_openings
         WHERE account_id = ? AND utc_day = ?`,
      )
      .get(accountId, utcDay);

    const lastOpenedToday: DailyPackOpeningRecord<TRarity> | null = row
      ? {
          packId: row.pack_id,
          openedAt: row.opened_at,
          cards: parseOpeningCards<TRarity>(row.cards_json),
        }
      : null;

    return {
      canOpenToday: this.ignoreDailyLimit ? true : !row,
      utcDay,
      nextResetAt,
      lastOpenedToday,
    };
  }

  /**
   * Atomically opens one daily booster pack for the signed-in account and grants cards to inventory.
   */
  openDailyPack(accountId: number, packId: string): OpenPackResponse<TRarity> {
    const pack = this.packsById.get(packId);
    if (!pack) {
      throw new InventoryServiceError("Unknown booster pack.", 404);
    }

    const now = this.nowProvider();
    const utcDay = getUtcDayKey(now);
    const nextResetAt = getNextUtcResetIso(now);
    const openedAt = now.toISOString();

    const runOpenTransaction = this.db.transaction(
      (): OpenPackResponse<TRarity> => {
        if (!this.ignoreDailyLimit) {
          const existingOpening = this.db
            .query<
              { id: number },
              [number, string]
            >("SELECT id FROM pack_openings WHERE account_id = ? AND utc_day = ?")
            .get(accountId, utcDay);

          if (existingOpening) {
            throw new InventoryServiceError(
              "You have already opened your daily booster pack today. Come back after 00:00 UTC.",
              409,
            );
          }
        }

        // Snapshot existing owned cards and finishes so duplicate pulls inside one pack
        // only mark the first pulled copy as new.
        const ownedRows = this.db
          .query<
            {
              card_id: string;
              holo_shader: string;
              holo_mask: string;
              variant: string;
            },
            [number]
          >(
            `SELECT card_id, holo_shader, holo_mask, variant
             FROM account_inventory
             WHERE account_id = ? AND quantity > 0`,
          )
          .all(accountId);

        const ownedCardIds = new Set<string>(ownedRows.map((r) => r.card_id));
        const ownedFinishKeys = new Set<string>(
          ownedRows.map((r) =>
            toFinishKey(
              r.card_id,
              r.holo_shader as HoloShaderId,
              (r.holo_mask || "full-face") as CardHoloMaskMode,
              r.variant as CardVariant,
            ),
          ),
        );

        const rolledCards = rollBoosterPack(pack, this.config.cards, {
          rarities: this.config.rarities,
          rng: this.rng,
          defaultHoloMaskWeights: this.config.defaultHoloMaskWeights,
        });

        const pulledCards: PulledPackCard<TRarity>[] = rolledCards.map(
          (rolled) => {
            const finishKey = toFinishKey(
              rolled.cardId,
              rolled.holoShader,
              rolled.holoMask,
              rolled.variant,
            );
            const isNewCard = !ownedCardIds.has(rolled.cardId);
            const isNewFinish = !ownedFinishKeys.has(finishKey);

            ownedCardIds.add(rolled.cardId);
            ownedFinishKeys.add(finishKey);

            return {
              ...rolled,
              isNewCard,
              isNewFinish,
            };
          },
        );

        if (this.ignoreDailyLimit) {
          this.db
            .query(
              `INSERT INTO pack_openings (account_id, pack_id, utc_day, cards_json, opened_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(account_id, utc_day) DO UPDATE SET
                 pack_id = excluded.pack_id,
                 cards_json = excluded.cards_json,
                 opened_at = excluded.opened_at`,
            )
            .run(
              accountId,
              pack.id,
              utcDay,
              JSON.stringify(pulledCards),
              openedAt,
            );
        } else {
          try {
            this.db
              .query(
                `INSERT INTO pack_openings (account_id, pack_id, utc_day, cards_json, opened_at)
                 VALUES (?, ?, ?, ?, ?)`,
              )
              .run(
                accountId,
                pack.id,
                utcDay,
                JSON.stringify(pulledCards),
                openedAt,
              );
          } catch (error) {
            if (isUniqueConstraintError(error)) {
              throw new InventoryServiceError(
                "You have already opened your daily booster pack today. Come back after 00:00 UTC.",
                409,
              );
            }
            throw error;
          }
        }

        const upsertStmt = this.db.query(
          `INSERT INTO account_inventory (account_id, card_id, holo_shader, holo_mask, variant, quantity, first_acquired_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)
           ON CONFLICT(account_id, card_id, holo_shader, holo_mask, variant) DO UPDATE SET
             quantity = quantity + 1,
             updated_at = excluded.updated_at`,
        );

        for (const pulled of pulledCards) {
          upsertStmt.run(
            accountId,
            pulled.cardId,
            pulled.holoShader,
            pulled.holoMask,
            pulled.variant,
            openedAt,
            openedAt,
          );
        }

        const dailyStatus: DailyPackStatus<TRarity> = {
          canOpenToday: this.ignoreDailyLimit,
          utcDay,
          nextResetAt,
          lastOpenedToday: {
            packId: pack.id,
            openedAt,
            cards: pulledCards,
          },
        };

        return {
          packId: pack.id,
          openedAt,
          utcDay,
          nextResetAt,
          cards: pulledCards,
          dailyStatus,
        };
      },
    );

    return runOpenTransaction();
  }
}
