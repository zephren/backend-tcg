# `@zephren/backend-tcg`

Reusable authoritative Express + SQLite + SSE multiplayer backend for TCG games built on `@zephren/tcg-engine` and `@zephren/common-tcg`.

## Features

- **Accounts & Sessions** (`AccountService`, `/api/auth/*`): Argon2id password hashing, HTTP-only session cookies, username updates, password rotation, and session cleanup.
- **Inventory & Daily Booster Packs** (`InventoryService`, `/api/packs*`, `/api/inventory`): UTC daily pack gating, atomic pack-opening transactions, finish-keyed inventory stacks (`cardId::holoShader::holoMask::variant`), and local unlimited-pack override.
- **Custom Decks** (`DeckService`, `/api/decks*`): Account-owned deck CRUD, duplication, starter-deck cloning against owned inventory, and match-ready deck resolution.
- **Authoritative 2-Player SSE Rooms** (`RoomManager`, `/api/rooms*`): Token-authenticated seats, `better-sse` live state snapshots, per-seat redaction, automated bot turns, rematches, and idle room TTL cleanup.

## Usage

```ts
import { startTcgServer, type TcgBackendConfig } from "@zephren/backend-tcg";

const config: TcgBackendConfig<MyFaction, MyRarity, MyCard, MyDeckCard> = {
  cards: CARDS,
  cardsById: CARDS_BY_ID,
  rarities: ALL_RARITIES,
  boosterPacks: BOOSTER_PACKS,
  starterDecks: STARTER_DECKS,
  deckRules: GAME_DECK_RULES,
  match: {
    expandDeck,
    createMatch,
    applyAction,
    redactState,
    chooseBotAction,
    getBotFallbackAction,
  },
};

startTcgServer(config, {
  startupMessage: "My TCG Backend running",
});
```
