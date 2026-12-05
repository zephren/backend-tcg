import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createEventSource, type EventSourceClient } from "eventsource-client";
import { getActivePlayerId } from "@zephren/tcg-engine";
import type {
  CreateRoomResponse,
  InventoryResponse,
  JoinRoomResponse,
  OpenPackResponse,
  RoomStateEvent,
} from "@zephren/common-tcg";
import {
  AccountService,
  DeckService,
  InventoryService,
  RoomManager,
  createTcgApp,
  openTcgDatabase,
} from "../src";
import {
  TEST_STARTER_ALPHA,
  TEST_STARTER_BETA,
  createTestBackendConfig,
} from "./fixtures";

function extractCookieHeader(res: Response): string {
  const setCookie = res.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0] ?? "";
}

interface SseRecorder {
  client: EventSourceClient;
  events: RoomStateEvent[];
  waitForEvent: (
    predicate: (event: RoomStateEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<RoomStateEvent>;
}

function openSseRecorder(
  baseUrl: string,
  roomId: string,
  token: string,
): SseRecorder {
  const events: RoomStateEvent[] = [];
  const waiters: Array<{
    predicate: (event: RoomStateEvent) => boolean;
    resolve: (event: RoomStateEvent) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const client = createEventSource({
    url: `${baseUrl}/api/rooms/${roomId}/events`,
    headers: { "X-Player-Token": token },
    onMessage: (message) => {
      if (message.event !== "room_state") return;
      const parsed = JSON.parse(message.data) as RoomStateEvent;
      events.push(parsed);

      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i]!;
        if (waiter.predicate(parsed)) {
          clearTimeout(waiter.timer);
          waiters.splice(i, 1);
          waiter.resolve(parsed);
        }
      }
    },
  });

  const waitForEvent = (
    predicate: (event: RoomStateEvent) => boolean,
    timeoutMs = 3000,
  ): Promise<RoomStateEvent> => {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for SSE room_state after ${timeoutMs}ms`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  };

  return { client, events, waitForEvent };
}

describe("@zephren/backend-tcg", () => {
  const activeServers: Array<{
    server: Server;
    manager: { closeAllSessions: () => void };
    recorders: SseRecorder[];
    closeDb: () => void;
  }> = [];

  async function startServer(opts?: {
    ignoreDailyLimit?: boolean;
    roomTtlMs?: number;
    botActionDelayMs?: number;
    minPlayers?: number;
    maxPlayers?: number;
  }) {
    const config = createTestBackendConfig({
      roomTtlMs: opts?.roomTtlMs,
      botActionDelayMs: opts?.botActionDelayMs ?? 15,
      minPlayers: opts?.minPlayers,
      maxPlayers: opts?.maxPlayers,
    });
    const db = openTcgDatabase(":memory:");
    const accountService = new AccountService(db);
    const inventoryService = new InventoryService(db, config, {
      ignoreDailyLimit: opts?.ignoreDailyLimit ?? false,
    });
    const deckService = new DeckService(db, inventoryService, config);
    const manager = new RoomManager({
      starterDecks: config.starterDecks,
      match: config.match,
      minPlayers: config.minPlayers,
      maxPlayers: config.maxPlayers,
      roomTtlMs: config.roomTtlMs,
      botActionDelayMs: config.botActionDelayMs,
    });
    const app = createTcgApp(config, {
      db,
      roomManager: manager,
      accountService,
      inventoryService,
      deckService,
    });

    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    const entry = {
      server,
      manager,
      recorders: [] as SseRecorder[],
      closeDb: () => db.close(),
    };
    activeServers.push(entry);

    return {
      baseUrl: `http://127.0.0.1:${addr.port}`,
      manager,
      trackRecorder: (r: SseRecorder) => {
        entry.recorders.push(r);
        return r;
      },
    };
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      const entry = activeServers.pop()!;
      for (const recorder of entry.recorders) {
        recorder.client.close();
      }
      entry.manager.closeAllSessions();
      await new Promise<void>((resolve) => entry.server.close(() => resolve()));
      entry.closeDb();
    }
  });

  test("registers an account, opens a daily pack, builds/validates a deck, and enforces daily pack limit", async () => {
    const { baseUrl } = await startServer();

    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "player_one", password: "password123" }),
    });
    expect(regRes.status).toBe(201);
    const cookie = extractCookieHeader(regRes);
    expect(cookie).toContain("tcg_session=");

    const openRes = await fetch(`${baseUrl}/api/packs/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ packId: "alpha-pack" }),
    });
    expect(openRes.status).toBe(201);
    const opened = (await openRes.json()) as OpenPackResponse;
    expect(opened.cards).toHaveLength(3);
    expect(opened.dailyStatus.canOpenToday).toBe(false);

    // Second pack same UTC day is rejected with 409
    const secondPackRes = await fetch(`${baseUrl}/api/packs/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ packId: "alpha-pack" }),
    });
    expect(secondPackRes.status).toBe(409);

    // Inventory contains the 3 pulled cards
    const invRes = await fetch(`${baseUrl}/api/inventory`, {
      headers: { Cookie: cookie },
    });
    expect(invRes.status).toBe(200);
    const inventory = (await invRes.json()) as InventoryResponse;
    expect(inventory.summary.totalCards).toBe(3);

    // Clone starter deck populates only owned copies
    const cloneRes = await fetch(`${baseUrl}/api/decks/clone-starter`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ starterDeckId: TEST_STARTER_ALPHA.id }),
    });
    expect(cloneRes.status).toBe(201);
    const { deck } = (await cloneRes.json()) as {
      deck: { id: string; cards: unknown[]; validation: { valid: boolean } };
    };
    expect(deck.cards.length).toBeGreaterThan(0);
    expect(deck.validation.valid).toBe(false);
  });

  test("runs a 2-player match over HTTP + SSE with redaction, bot turn automation, and rematch", async () => {
    const { baseUrl, trackRecorder } = await startServer();

    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deckId: TEST_STARTER_ALPHA.id,
        playerName: "Alice",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateRoomResponse;

    const hostSse = trackRecorder(
      openSseRecorder(baseUrl, created.roomId, created.playerToken),
    );
    await hostSse.waitForEvent((e) => e.status === "waiting");

    const joinRes = await fetch(`${baseUrl}/api/rooms/${created.roomId}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deckId: TEST_STARTER_BETA.id,
        isBot: true,
      }),
    });
    expect(joinRes.status).toBe(200);
    const joined = (await joinRes.json()) as JoinRoomResponse;
    expect(joined.roomState.players.find((p) => p.playerId === "player2")?.isBot).toBe(true);
    expect(joined.roomState.status).toBe("waiting");
    expect(joined.roomState.gameState).toBeNull();

    // Host explicitly starts the match
    const startRes = await fetch(`${baseUrl}/api/rooms/${created.roomId}/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Player-Token": created.playerToken,
      },
      body: JSON.stringify({}),
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as {
      ok: boolean;
      roomState: RoomStateEvent;
    };
    expect(started.roomState.status).toBe("playing");
    expect(started.roomState.gameState?.zones["player2:hand"]?.entityIds).toBeUndefined();

    // Host submits mulligan -> Turn 1 Action Phase
    const mRes = await fetch(`${baseUrl}/api/rooms/${created.roomId}/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Player-Token": created.playerToken,
      },
      body: JSON.stringify({ type: "submit_mulligan", payload: { replaceIds: [] } }),
    });
    expect(mRes.status).toBe(200);

    await hostSse.waitForEvent(
      (e) =>
        e.gameState?.phase === "action" &&
        getActivePlayerId(e.gameState) === "player1",
    );

    // Host ends Turn 1 -> Bot automatically plays Turn 2 and returns to Turn 3
    const endRes = await fetch(`${baseUrl}/api/rooms/${created.roomId}/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Player-Token": created.playerToken,
      },
      body: JSON.stringify({ type: "end_turn", payload: {} }),
    });
    expect(endRes.status).toBe(200);

    const turn3 = await hostSse.waitForEvent(
      (e) =>
        e.gameState?.phase === "action" &&
        e.gameState.turnNumber === 3 &&
        getActivePlayerId(e.gameState) === "player1",
    );
    expect(turn3.gameState?.turnNumber).toBe(3);

    // Concede + Rematch
    const concedeRes = await fetch(
      `${baseUrl}/api/rooms/${created.roomId}/actions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Player-Token": created.playerToken,
        },
        body: JSON.stringify({ type: "concede", payload: {} }),
      },
    );
    expect(concedeRes.status).toBe(200);

    const rematchRes = await fetch(
      `${baseUrl}/api/rooms/${created.roomId}/rematch`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Player-Token": created.playerToken,
        },
        body: JSON.stringify({}),
      },
    );
    expect(rematchRes.status).toBe(200);
  });

  test("supports 3-player rooms with bots, host-only start, and multi-player elimination", async () => {
    const { baseUrl, trackRecorder } = await startServer({
      minPlayers: 2,
      maxPlayers: 4,
    });

    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deckId: TEST_STARTER_ALPHA.id,
        playerName: "Alice",
        maxPlayers: 3,
        bots: [{ deckId: TEST_STARTER_BETA.id, playerName: "Bot Two" }],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateRoomResponse;
    expect(created.roomState.maxPlayers).toBe(3);
    expect(created.roomState.players).toHaveLength(2);
    expect(created.roomState.status).toBe("waiting");

    const hostSse = trackRecorder(
      openSseRecorder(baseUrl, created.roomId, created.playerToken),
    );
    await hostSse.waitForEvent((e) => e.status === "waiting");

    // Player 3 joins
    const joinRes = await fetch(`${baseUrl}/api/rooms/${created.roomId}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deckId: TEST_STARTER_ALPHA.id,
        playerName: "Charlie",
      }),
    });
    expect(joinRes.status).toBe(200);
    const joined = (await joinRes.json()) as JoinRoomResponse;
    expect(joined.playerId).toBe("player3");
    expect(joined.roomState.players).toHaveLength(3);

    // Non-host cannot start
    const badStartRes = await fetch(
      `${baseUrl}/api/rooms/${created.roomId}/start`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Player-Token": joined.playerToken,
        },
        body: JSON.stringify({}),
      },
    );
    expect(badStartRes.status).toBe(401);

    // Host starts the 3-player match
    const startRes = await fetch(`${baseUrl}/api/rooms/${created.roomId}/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Player-Token": created.playerToken,
      },
      body: JSON.stringify({}),
    });
    expect(startRes.status).toBe(200);

    // Both human players complete mulligan (Bot Two submits automatically)
    for (const token of [created.playerToken, joined.playerToken]) {
      const mRes = await fetch(`${baseUrl}/api/rooms/${created.roomId}/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Player-Token": token,
        },
        body: JSON.stringify({
          type: "submit_mulligan",
          payload: { replaceIds: [] },
        }),
      });
      expect(mRes.status).toBe(200);
    }

    await hostSse.waitForEvent(
      (e) =>
        e.gameState?.phase === "action" &&
        getActivePlayerId(e.gameState) === "player1",
    );

    // Player 3 concedes -> eliminated, match continues
    const c3 = await fetch(`${baseUrl}/api/rooms/${created.roomId}/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Player-Token": joined.playerToken,
      },
      body: JSON.stringify({ type: "concede", payload: {} }),
    });
    expect(c3.status).toBe(200);
    const c3Body = (await c3.json()) as { ok: boolean; roomState: RoomStateEvent };
    expect(c3Body.roomState.status).toBe("playing");
    expect(c3Body.roomState.gameState?.winners).toBeNull();

    // Player 1 concedes -> Bot Two (player2) wins
    const c1 = await fetch(`${baseUrl}/api/rooms/${created.roomId}/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Player-Token": created.playerToken,
      },
      body: JSON.stringify({ type: "concede", payload: {} }),
    });
    expect(c1.status).toBe(200);
    const c1Body = (await c1.json()) as { ok: boolean; roomState: RoomStateEvent };
    expect(c1Body.roomState.status).toBe("finished");
    expect(c1Body.roomState.gameState?.winners).toEqual(["player2"]);
  });

  test("evicts idle rooms past TTL", () => {
    const config = createTestBackendConfig({ roomTtlMs: 1000 });
    const manager = new RoomManager({
      starterDecks: config.starterDecks,
      match: config.match,
      roomTtlMs: 1000,
    });
    const created = manager.createRoom(TEST_STARTER_ALPHA.id);
    expect(created.ok).toBe(true);
    expect(manager.getRoomCount()).toBe(1);
    expect(manager.cleanupExpiredRooms(Date.now() + 2000)).toBe(1);
    expect(manager.getRoomCount()).toBe(0);
  });
});
