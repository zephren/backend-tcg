import type { CorsOptions } from "cors";
import type {
  ClientEngineState,
  EngineState,
  PlayerId,
} from "@zephren/tcg-engine";
import type {
  BaseCollectibleCard,
  BoosterPackConfig,
  CardHoloMaskMode,
  DeckDefinition,
  DeckValidationRules,
  MatchAction,
} from "@zephren/common-tcg";

/**
 * Player seat setup passed into `TcgMatchAdapter.createMatch`.
 */
export interface TcgMatchPlayerSetup<TDeckCard = unknown> {
  id: PlayerId;
  name: string;
  deck: TDeckCard[];
}

/**
 * Result returned by `TcgMatchAdapter.applyAction`.
 */
export type TcgMatchActionResult =
  | { ok: true; state: EngineState }
  | { ok: false; error?: string };

/**
 * Game-specific match engine adapter consumed by `RoomManager`.
 */
export interface TcgMatchAdapter<
  TFaction extends string = string,
  TDeckCard = unknown,
> {
  /** Expands a DeckDefinition into the engine's deck card list. */
  expandDeck: (deck: DeckDefinition<TFaction>) => TDeckCard[];
  /** Creates a fresh authoritative EngineState for the seated players. */
  createMatch: (params: {
    matchId: string;
    players: TcgMatchPlayerSetup<TDeckCard>[];
  }) => EngineState;
  /** Applies a player action to the authoritative EngineState. */
  applyAction: (
    state: EngineState,
    playerId: PlayerId,
    action: MatchAction,
  ) => TcgMatchActionResult;
  /** Redacts hidden information (opponent hands, decks, etc.) for a specific viewer. */
  redactState: (
    state: EngineState,
    viewerPlayerId: PlayerId,
    options?: { revealAllHands?: boolean },
  ) => ClientEngineState;
  /** Selects the next action for a bot-controlled seat. */
  chooseBotAction: (state: EngineState, playerId: PlayerId) => MatchAction;
  /**
   * Optional game-specific fallback action used if `chooseBotAction` fails validation
   * (for example, to resolve custom `pendingChoice` prompts safely).
   * Return null/undefined to fall back to the default mulligan-keep / `end_turn` behavior.
   */
  getBotFallbackAction?: (
    state: EngineState,
    playerId: PlayerId,
  ) => MatchAction | null | undefined;
}

/**
 * Full configuration passed to `@zephren/backend-tcg` factories and services.
 * Supplies the game's static card/pack/deck catalog alongside its match engine adapter.
 */
export interface TcgBackendConfig<
  TFaction extends string = string,
  TRarity extends string = string,
  TCard extends BaseCollectibleCard<TFaction, TRarity, string> = BaseCollectibleCard<
    TFaction,
    TRarity,
    string
  >,
  TDeckCard = unknown,
> {
  cards: readonly TCard[];
  cardsById: ReadonlyMap<string, TCard>;
  rarities: readonly TRarity[];
  boosterPacks: readonly BoosterPackConfig<TFaction, TRarity, string>[];
  starterDecks: readonly DeckDefinition<TFaction>[];
  deckRules: DeckValidationRules<TFaction, TCard>;
  defaultHoloMaskWeights?: Partial<Record<CardHoloMaskMode, number>>;
  match: TcgMatchAdapter<TFaction, TDeckCard>;

  /** HTTP-only session cookie name (default: `"tcg_session"`). */
  sessionCookieName?: string;
  /** Session lifetime in milliseconds (default: 30 days). */
  sessionTtlMs?: number;
  /** Env var that enables unlimited local packs when set to `true`/`1` outside production (default: `"TCG_UNLIMITED_PACKS"`). */
  unlimitedPacksEnvVar?: string;
  /** Env var overriding the SQLite file path (default: `"TCG_DB_PATH"`). */
  dbPathEnvVar?: string;
  /** Fallback relative SQLite path when env var is unset (default: `"packages/data/tcg.db"`). */
  defaultDbPath?: string;
  /** Minimum players required to start a match room (default: 2). */
  minPlayers?: number;
  /** Maximum players allowed in a match room (default: 2). */
  maxPlayers?: number;
  /** Idle room eviction timeout in milliseconds (default: 2 hours). */
  roomTtlMs?: number;
  /** Delay between automated bot actions in milliseconds (default: 1500ms). */
  botActionDelayMs?: number;
  /** Safety cap on bot actions per turn before forcing `end_turn` (default: 20). */
  maxBotActionsPerTurn?: number;
  /** Optional custom Express CORS configuration. */
  corsOptions?: CorsOptions;
}
