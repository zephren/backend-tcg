import {
  createBasePlugin,
  createEngine,
  type DeckCardInput,
  type EngineState,
  type PlayerId,
} from "@zephren/tcg-engine";
import type {
  BaseCollectibleCard,
  BoosterPackConfig,
  DeckDefinition,
  DeckValidationRules,
  MatchAction,
} from "@zephren/common-tcg";
import type { TcgBackendConfig } from "../src/types";

export type TestFaction = "alpha" | "beta" | "neutral";
export type TestRarity = "common" | "rare";

export interface TestCard
  extends BaseCollectibleCard<TestFaction, TestRarity, "unit"> {
  id: string;
  name: string;
  faction: TestFaction;
  rarity: TestRarity;
  type: "unit";
  cost: number;
}

export const TEST_RARITIES: readonly TestRarity[] = ["common", "rare"];

export const TEST_CARDS: readonly TestCard[] = [
  { id: "alpha_1", name: "Alpha Footman", faction: "alpha", rarity: "common", type: "unit", cost: 1, tags: [], image: "" },
  { id: "alpha_2", name: "Alpha Archer", faction: "alpha", rarity: "common", type: "unit", cost: 2, tags: [], image: "" },
  { id: "alpha_3", name: "Alpha Captain", faction: "alpha", rarity: "rare", type: "unit", cost: 3, tags: [], image: "" },
  { id: "beta_1", name: "Beta Scout", faction: "beta", rarity: "common", type: "unit", cost: 1, tags: [], image: "" },
  { id: "beta_2", name: "Beta Lancer", faction: "beta", rarity: "common", type: "unit", cost: 2, tags: [], image: "" },
  { id: "beta_3", name: "Beta Champion", faction: "beta", rarity: "rare", type: "unit", cost: 3, tags: [], image: "" },
  { id: "neutral_1", name: "Wandering Merc", faction: "neutral", rarity: "common", type: "unit", cost: 2, tags: [], image: "" },
];

export const TEST_CARDS_BY_ID: ReadonlyMap<string, TestCard> = new Map(
  TEST_CARDS.map((card) => [card.id, card]),
);

export const TEST_BOOSTER_PACKS: readonly BoosterPackConfig<
  TestFaction,
  TestRarity,
  "faction" | "special"
>[] = [
  {
    id: "alpha-pack",
    name: "Alpha Pack",
    subtitle: "Alpha cards",
    description: "Contains Alpha and Neutral cards.",
    category: "faction",
    allowedFactions: ["alpha", "neutral"],
    slots: [
      { rarityWeights: { common: 100 } },
      { rarityWeights: { common: 100 } },
      { rarityWeights: { rare: 100 } },
    ],
    holoChanceByRarity: { common: 0.1, rare: 0.5 },
    holoShaderWeights: {
      silver: 36,
      etched: 26,
      cosmos: 17,
      prismatic: 10,
      "bronze-foil": 6,
      "silver-foil": 3,
      "gold-foil": 2,
    },
    fullArtChanceByRarity: { common: 0.05, rare: 0.25 },
  },
];

export const TEST_STARTER_ALPHA: DeckDefinition<TestFaction> = {
  id: "starter-alpha",
  name: "Starter Alpha",
  description: "Basic alpha starter deck",
  factions: ["alpha"],
  cards: [
    { cardId: "alpha_1", quantity: 3 },
    { cardId: "alpha_2", quantity: 3 },
    { cardId: "alpha_3", quantity: 2 },
    { cardId: "neutral_1", quantity: 2 },
  ],
};

export const TEST_STARTER_BETA: DeckDefinition<TestFaction> = {
  id: "starter-beta",
  name: "Starter Beta",
  description: "Basic beta starter deck",
  factions: ["beta"],
  cards: [
    { cardId: "beta_1", quantity: 3 },
    { cardId: "beta_2", quantity: 3 },
    { cardId: "beta_3", quantity: 2 },
    { cardId: "neutral_1", quantity: 2 },
  ],
};

export const TEST_DECK_RULES: DeckValidationRules<TestFaction, TestCard> = {
  deckSize: 10,
  maxCopiesPerCard: 3,
  maxFactions: 1,
  neutralFaction: "neutral",
};

const testEngine = createEngine({
  cards: TEST_CARDS.map((card) => ({
    id: card.id,
    name: card.name,
  })),
  plugins: [createBasePlugin()],
});

function expandDeck(deck: DeckDefinition<TestFaction>): DeckCardInput[] {
  const result: DeckCardInput[] = [];
  for (const entry of deck.cards) {
    for (let i = 0; i < entry.quantity; i += 1) {
      result.push({ cardId: entry.cardId });
    }
  }
  return result;
}

function chooseBotAction(state: EngineState, _playerId: PlayerId): MatchAction {
  if (state.phase === "mulligan") {
    return { type: "submit_mulligan", payload: { replaceIds: [] } };
  }
  return { type: "end_turn", payload: {} };
}

export function createTestBackendConfig(
  overrides?: Partial<
    TcgBackendConfig<TestFaction, TestRarity, TestCard, DeckCardInput>
  >,
): TcgBackendConfig<TestFaction, TestRarity, TestCard, DeckCardInput> {
  return {
    cards: TEST_CARDS,
    cardsById: TEST_CARDS_BY_ID,
    rarities: TEST_RARITIES,
    boosterPacks: TEST_BOOSTER_PACKS,
    starterDecks: [TEST_STARTER_ALPHA, TEST_STARTER_BETA],
    deckRules: TEST_DECK_RULES,
    match: {
      expandDeck,
      createMatch: ({ matchId, players }) =>
        testEngine.createMatch({
          matchId,
          players: players.map((p) => ({
            id: p.id,
            name: p.name,
            deck: p.deck,
          })),
        }),
      applyAction: (state, playerId, action) =>
        testEngine.dispatch(state, playerId, action),
      redactState: (state, viewerPlayerId, options) =>
        testEngine.redact(state, viewerPlayerId, options),
      chooseBotAction,
    },
    botActionDelayMs: 15,
    ...overrides,
  };
}
