import crypto from "node:crypto";
import type { Session } from "better-sse";
import {
  BASE_STATE_SLICE,
  getActivePlayerId,
  type BasePluginState,
  type EngineState,
} from "@zephren/tcg-engine";
import type {
  CreateRoomResponse,
  DeckDefinition,
  JoinRoomResponse,
  MatchAction,
  RoomPlayerInfo,
  RoomSeatId,
  RoomStateEvent,
  RoomStatus,
  RoomSummary,
} from "@zephren/common-tcg";
import type { TcgMatchAdapter } from "../types";

export const DEFAULT_ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_BOT_ACTION_DELAY_MS = 1500;
export const DEFAULT_MAX_BOT_ACTIONS_PER_TURN = 20;
export const DEFAULT_MIN_PLAYERS = 2;
export const DEFAULT_MAX_PLAYERS = 2;
const ROOM_ID_BYTES = 4;
const TOKEN_BYTES = 32;

interface RoomSeat<TFaction extends string = string> {
  playerId: RoomSeatId;
  token: string;
  name: string;
  deckId: string;
  deck: DeckDefinition<TFaction>;
  isBot: boolean;
  accountId: number | null;
}

interface MatchRoom<TFaction extends string = string> {
  roomId: string;
  hostPlayerId: RoomSeatId;
  minPlayers: number;
  maxPlayers: number;
  nextSeatNumber: number;
  createdAt: number;
  lastActivityAt: number;
  seats: Map<RoomSeatId, RoomSeat<TFaction>>;
  gameState: EngineState | null;
  sessions: Map<RoomSeatId, Set<Session>>;
  botTimer: ReturnType<typeof setTimeout> | null;
  botTurnActions: number;
  lastBotTurnKey: string;
}

/**
 * Game adapter & starter deck catalog required by `RoomManager`.
 */
export interface RoomManagerConfig<
  TFaction extends string = string,
  TDeckCard = unknown,
> {
  starterDecks: readonly DeckDefinition<TFaction>[];
  match: TcgMatchAdapter<TFaction, TDeckCard>;
  /** Minimum players required to start a match (default: 2). */
  minPlayers?: number;
  /** Maximum players allowed in a room (default: 2). */
  maxPlayers?: number;
  roomTtlMs?: number;
  botActionDelayMs?: number;
  maxBotActionsPerTurn?: number;
}

export interface CreateRoomBotOption<TFaction extends string = string> {
  deckId: string;
  playerName?: string;
  resolvedDeck?: DeckDefinition<TFaction>;
}

export interface CreateRoomOptions<TFaction extends string = string> {
  isBot?: boolean;
  accountId?: number | null;
  /** Desired maximum players for this room (must be within configured minPlayers..maxPlayers). */
  maxPlayers?: number;
  /** Pre-resolved DeckDefinition (e.g. a validated custom deck). */
  resolvedDeck?: DeckDefinition<TFaction>;
  /** Optional server-controlled bots seated immediately in subsequent seats. */
  bots?: CreateRoomBotOption<TFaction>[];
}

export type JoinRoomResult =
  | { ok: true; response: JoinRoomResponse }
  | {
      ok: false;
      code: "not_found" | "room_full" | "invalid_deck";
      error: string;
    };

export type RoomActionResult =
  | { ok: true; roomState: RoomStateEvent }
  | {
      ok: false;
      code: "not_found" | "unauthorized" | "invalid_action" | "not_ready";
      error: string;
    };

function normalizePlayerName(
  rawName: string | undefined,
  fallback: string,
): string {
  const trimmed = rawName?.trim();
  return trimmed && trimmed.length > 0 ? trimmed.slice(0, 24) : fallback;
}

function tokensMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function closeSseSession(session: Session): void {
  try {
    const res = (
      session as unknown as {
        connection?: { res?: { writableEnded?: boolean; end: () => void } };
      }
    ).connection?.res;
    if (res && !res.writableEnded) {
      res.end();
    }
    const controller = (
      session as unknown as {
        connection?: {
          controller?: { signal?: { aborted?: boolean }; abort: () => void };
        };
      }
    ).connection?.controller;
    if (controller && !controller.signal?.aborted) {
      controller.abort();
    }
  } catch {
    // Ignore already-closed connections during teardown
  }
}

/**
 * In-memory authoritative N-player match room manager.
 * Holds active rooms, seat tokens, authoritative EngineState, bot timers, and per-seat SSE sessions.
 */
export class RoomManager<
  TFaction extends string = string,
  TDeckCard = unknown,
> {
  private rooms = new Map<string, MatchRoom<TFaction>>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private readonly minPlayers: number;
  private readonly maxPlayers: number;
  private readonly roomTtlMs: number;
  private readonly botActionDelayMs: number;
  private readonly maxBotActionsPerTurn: number;

  constructor(
    private readonly config: RoomManagerConfig<TFaction, TDeckCard>,
  ) {
    this.minPlayers = Math.max(2, config.minPlayers ?? DEFAULT_MIN_PLAYERS);
    this.maxPlayers = Math.max(
      this.minPlayers,
      config.maxPlayers ?? DEFAULT_MAX_PLAYERS,
    );
    this.roomTtlMs = config.roomTtlMs ?? DEFAULT_ROOM_TTL_MS;
    this.botActionDelayMs =
      config.botActionDelayMs ?? DEFAULT_BOT_ACTION_DELAY_MS;
    this.maxBotActionsPerTurn =
      config.maxBotActionsPerTurn ?? DEFAULT_MAX_BOT_ACTIONS_PER_TURN;
  }

  private resolveStarterDeckById(
    deckId: string,
  ): DeckDefinition<TFaction> | null {
    return (
      this.config.starterDecks.find((deck) => deck.id === deckId) ?? null
    );
  }

  private startMatchForSeats(
    roomId: string,
    seats: RoomSeat<TFaction>[],
  ): EngineState {
    return this.config.match.createMatch({
      matchId: `${roomId}_${Date.now()}`,
      players: seats.map((seat) => ({
        id: seat.playerId,
        name: seat.name,
        deck: this.config.match.expandDeck(seat.deck),
      })),
    });
  }

  private generateRoomId(): string {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = crypto.randomBytes(ROOM_ID_BYTES).toString("hex");
      if (!this.rooms.has(candidate)) {
        return candidate;
      }
    }
    return crypto.randomBytes(8).toString("hex");
  }

  private generateToken(): string {
    return crypto.randomBytes(TOKEN_BYTES).toString("hex");
  }

  private getRoomStatus(room: MatchRoom<TFaction>): RoomStatus {
    if (!room.gameState) return "waiting";
    return room.gameState.phase === "game_over" ? "finished" : "playing";
  }

  private buildPlayerInfo(
    room: MatchRoom<TFaction>,
    playerId: RoomSeatId,
  ): RoomPlayerInfo | null {
    const seat = room.seats.get(playerId);
    if (!seat) return null;

    let connected = false;
    const seatSessions = room.sessions.get(playerId);
    if (seatSessions) {
      for (const session of seatSessions) {
        if (session.isConnected) {
          connected = true;
          break;
        }
      }
    }

    return {
      playerId,
      name: seat.name,
      deckId: seat.deckId,
      connected: seat.isBot ? true : connected,
      isBot: seat.isBot,
      accountId: seat.accountId,
    };
  }

  private buildRoomStateForPlayer(
    room: MatchRoom<TFaction>,
    viewerPlayerId: RoomSeatId,
  ): RoomStateEvent {
    // When every seated player is controlled by a bot, reveal all hands so spectators can follow plays
    const allSeats = Array.from(room.seats.values());
    const isAllBots =
      allSeats.length > 0 && allSeats.every((seat) => seat.isBot);

    const players: RoomPlayerInfo[] = [];
    for (const playerId of room.seats.keys()) {
      const info = this.buildPlayerInfo(room, playerId);
      if (info) players.push(info);
    }

    return {
      roomId: room.roomId,
      status: this.getRoomStatus(room),
      yourPlayerId: viewerPlayerId,
      hostPlayerId: room.hostPlayerId,
      minPlayers: room.minPlayers,
      maxPlayers: room.maxPlayers,
      players,
      gameState: room.gameState
        ? this.config.match.redactState(room.gameState, viewerPlayerId, {
            revealAllHands: isAllBots,
          })
        : null,
    };
  }

  private pushRoomStateToSeat(
    room: MatchRoom<TFaction>,
    playerId: RoomSeatId,
  ): void {
    const sessions = room.sessions.get(playerId);
    if (!sessions || sessions.size === 0) return;

    const payload = this.buildRoomStateForPlayer(room, playerId);
    for (const session of sessions) {
      if (session.isConnected) {
        session.push(payload, "room_state");
      }
    }
  }

  private broadcastRoomState(
    room: MatchRoom<TFaction>,
    excludePlayerId?: RoomSeatId,
  ): void {
    for (const playerId of room.seats.keys()) {
      if (playerId === excludePlayerId) continue;
      this.pushRoomStateToSeat(room, playerId);
    }
  }

  private clearBotTimer(room: MatchRoom<TFaction>): void {
    if (room.botTimer !== null) {
      clearTimeout(room.botTimer);
      room.botTimer = null;
    }
  }

  private getNextBotSeatToAct(room: MatchRoom<TFaction>): RoomSeatId | null {
    const state = room.gameState;
    if (!state || state.phase === "game_over") return null;

    if (state.phase === "mulligan") {
      const baseSlice = state.plugins[BASE_STATE_SLICE.id] as
        | BasePluginState
        | undefined;
      for (const seat of room.seats.values()) {
        if (
          seat.isBot &&
          !baseSlice?.eliminatedPlayerIds?.includes(seat.playerId) &&
          !baseSlice?.mulliganCompleted[seat.playerId]
        ) {
          return seat.playerId;
        }
      }
      return null;
    }

    if (state.pendingChoice) {
      const pendingPid = state.pendingChoice.playerId as RoomSeatId;
      return room.seats.get(pendingPid)?.isBot ? pendingPid : null;
    }

    if (state.phase === "action") {
      const activeId = getActivePlayerId(state) as RoomSeatId;
      return room.seats.get(activeId)?.isBot ? activeId : null;
    }

    return null;
  }

  private scheduleBotActionIfNeeded(room: MatchRoom<TFaction>): void {
    const nextBot = this.getNextBotSeatToAct(room);
    if (!nextBot) {
      this.clearBotTimer(room);
      return;
    }

    if (room.botTimer !== null) return;

    room.botTimer = setTimeout(() => {
      this.runBotStep(room.roomId);
    }, this.botActionDelayMs);
    room.botTimer.unref?.();
  }

  private runBotStep(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    room.botTimer = null;

    const botPlayerId = this.getNextBotSeatToAct(room);
    if (!botPlayerId || !room.gameState) return;

    const turnKey = `${room.gameState.turnNumber}:${botPlayerId}`;
    if (room.lastBotTurnKey !== turnKey) {
      room.lastBotTurnKey = turnKey;
      room.botTurnActions = 0;
    }

    let action: MatchAction;
    if (
      room.gameState.phase === "action" &&
      !room.gameState.pendingChoice &&
      room.botTurnActions >= this.maxBotActionsPerTurn
    ) {
      action = { type: "end_turn", payload: {} };
    } else {
      action = this.config.match.chooseBotAction(room.gameState, botPlayerId);
    }

    let result = this.config.match.applyAction(
      room.gameState,
      botPlayerId,
      action,
    );
    if (!result.ok) {
      // Safe fallback if a bot move ever fails validation
      const customFallback = this.config.match.getBotFallbackAction?.(
        room.gameState,
        botPlayerId,
      );
      const fallback: MatchAction =
        customFallback ??
        (room.gameState.phase === "mulligan"
          ? { type: "submit_mulligan", payload: { replaceIds: [] } }
          : { type: "end_turn", payload: {} });
      action = fallback;
      result = this.config.match.applyAction(
        room.gameState,
        botPlayerId,
        fallback,
      );
    }

    if (!result.ok) return;

    room.gameState = result.state;
    room.lastActivityAt = Date.now();
    if (
      action.type !== "submit_mulligan" &&
      action.type !== "resolve_choice" &&
      action.type !== "end_turn"
    ) {
      room.botTurnActions += 1;
    }

    this.broadcastRoomState(room);
    this.scheduleBotActionIfNeeded(room);
  }

  /**
   * Creates a new waiting room with the host seated as `player1`, and optionally
   * seats one or more bots in subsequent seats. The host must call `startRoom` to begin play.
   */
  createRoom(
    deckId: string,
    playerName?: string,
    options?: CreateRoomOptions<TFaction>,
  ): { ok: true; response: CreateRoomResponse } | { ok: false; error: string } {
    const roomMaxPlayers = options?.maxPlayers ?? this.maxPlayers;
    if (
      !Number.isInteger(roomMaxPlayers) ||
      roomMaxPlayers < this.minPlayers ||
      roomMaxPlayers > this.maxPlayers
    ) {
      return {
        ok: false,
        error: `Room maxPlayers must be an integer between ${this.minPlayers} and ${this.maxPlayers}.`,
      };
    }

    const deck = options?.resolvedDeck ?? this.resolveStarterDeckById(deckId);
    if (!deck) {
      return { ok: false, error: `Unknown starter deck: "${deckId}".` };
    }

    const requestedBots = options?.bots ?? [];
    if (1 + requestedBots.length > roomMaxPlayers) {
      return {
        ok: false,
        error: `Too many bot seats (${requestedBots.length}) for a ${roomMaxPlayers}-player room.`,
      };
    }

    const resolvedBots: Array<{
      deck: DeckDefinition<TFaction>;
      playerName?: string;
    }> = [];
    for (const bot of requestedBots) {
      const botDeck = bot.resolvedDeck ?? this.resolveStarterDeckById(bot.deckId);
      if (!botDeck) {
        return {
          ok: false,
          error: `Unknown starter deck: "${bot.deckId}".`,
        };
      }
      resolvedBots.push({ deck: botDeck, playerName: bot.playerName });
    }

    const isHostBot = Boolean(options?.isBot);
    const now = Date.now();
    const roomId = this.generateRoomId();
    const playerToken = this.generateToken();
    const hostSeat: RoomSeat<TFaction> = {
      playerId: "player1",
      token: playerToken,
      name: normalizePlayerName(playerName, isHostBot ? "Bot 1" : "Player 1"),
      deckId: deck.id,
      deck,
      isBot: isHostBot,
      accountId: isHostBot ? null : (options?.accountId ?? null),
    };

    const seats = new Map<RoomSeatId, RoomSeat<TFaction>>();
    const sessions = new Map<RoomSeatId, Set<Session>>();
    seats.set("player1", hostSeat);
    sessions.set("player1", new Set());

    let nextSeatNumber = 2;
    for (const bot of resolvedBots) {
      const seatId: RoomSeatId = `player${nextSeatNumber}`;
      seats.set(seatId, {
        playerId: seatId,
        token: this.generateToken(),
        name: normalizePlayerName(bot.playerName, `Bot ${nextSeatNumber}`),
        deckId: bot.deck.id,
        deck: bot.deck,
        isBot: true,
        accountId: null,
      });
      sessions.set(seatId, new Set());
      nextSeatNumber += 1;
    }

    const room: MatchRoom<TFaction> = {
      roomId,
      hostPlayerId: "player1",
      minPlayers: this.minPlayers,
      maxPlayers: roomMaxPlayers,
      nextSeatNumber,
      createdAt: now,
      lastActivityAt: now,
      seats,
      gameState: null,
      sessions,
      botTimer: null,
      botTurnActions: 0,
      lastBotTurnKey: "",
    };

    this.rooms.set(roomId, room);

    return {
      ok: true,
      response: {
        roomId,
        playerId: "player1",
        playerToken,
        roomState: this.buildRoomStateForPlayer(room, "player1"),
      },
    };
  }

  /**
   * Returns public unauthenticated summary metadata for a room.
   */
  getRoomSummary(roomId: string): RoomSummary | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;

    const status = this.getRoomStatus(room);
    return {
      roomId: room.roomId,
      status,
      hostName: room.seats.get(room.hostPlayerId)?.name ?? null,
      playerCount: room.seats.size,
      minPlayers: room.minPlayers,
      maxPlayers: room.maxPlayers,
      isFull: status !== "waiting" || room.seats.size >= room.maxPlayers,
    };
  }

  /**
   * Checks whether a room exists and authenticates a player token against its seats.
   */
  authenticateSeat(
    roomId: string,
    token: string | undefined,
  ):
    | { ok: true; room: MatchRoom<TFaction>; playerId: RoomSeatId }
    | { ok: false; code: "not_found" | "unauthorized"; error: string } {
    const room = this.rooms.get(roomId);
    if (!room) {
      return { ok: false, code: "not_found", error: "Room not found." };
    }
    if (!token) {
      return {
        ok: false,
        code: "unauthorized",
        error: "Missing player token.",
      };
    }

    for (const [playerId, seat] of room.seats.entries()) {
      if (tokensMatch(seat.token, token)) {
        return { ok: true, room, playerId };
      }
    }

    return { ok: false, code: "unauthorized", error: "Invalid player token." };
  }

  /**
   * Joins an open waiting room in the next available seat.
   * Does not start the match automatically; the host calls `startRoom` once enough players have joined.
   */
  joinRoom(
    roomId: string,
    deckId: string,
    playerName?: string,
    isBot = false,
    accountId: number | null = null,
    resolvedDeck?: DeckDefinition<TFaction>,
  ): JoinRoomResult {
    const room = this.rooms.get(roomId);
    if (!room) {
      return { ok: false, code: "not_found", error: "Room not found." };
    }
    if (room.gameState !== null || room.seats.size >= room.maxPlayers) {
      return { ok: false, code: "room_full", error: "Room is already full." };
    }

    const deck = resolvedDeck ?? this.resolveStarterDeckById(deckId);
    if (!deck) {
      return {
        ok: false,
        code: "invalid_deck",
        error: `Unknown starter deck: "${deckId}".`,
      };
    }

    const seatNumber = room.nextSeatNumber;
    room.nextSeatNumber += 1;
    const seatId: RoomSeatId = `player${seatNumber}`;
    const playerToken = this.generateToken();
    const guestSeat: RoomSeat<TFaction> = {
      playerId: seatId,
      token: playerToken,
      name: normalizePlayerName(
        playerName,
        isBot ? `Bot ${seatNumber}` : `Player ${seatNumber}`,
      ),
      deckId: deck.id,
      deck,
      isBot,
      accountId: isBot ? null : accountId,
    };

    room.seats.set(seatId, guestSeat);
    room.sessions.set(seatId, new Set());
    room.lastActivityAt = Date.now();

    // Notify all already-seated players that a new player joined the waiting room
    this.broadcastRoomState(room, seatId);

    return {
      ok: true,
      response: {
        roomId: room.roomId,
        playerId: seatId,
        playerToken,
        roomState: this.buildRoomStateForPlayer(room, seatId),
      },
    };
  }

  /**
   * Starts a waiting room once at least `minPlayers` are seated. Only the host seat may start.
   */
  startRoom(roomId: string, token: string | undefined): RoomActionResult {
    const auth = this.authenticateSeat(roomId, token);
    if (!auth.ok) return auth;

    const { room, playerId } = auth;
    if (playerId !== room.hostPlayerId) {
      return {
        ok: false,
        code: "unauthorized",
        error: "Only the room host can start the match.",
      };
    }
    if (room.gameState !== null) {
      return {
        ok: false,
        code: "invalid_action",
        error: "Match has already started.",
      };
    }
    if (room.seats.size < room.minPlayers) {
      return {
        ok: false,
        code: "not_ready",
        error: `At least ${room.minPlayers} players are required to start the match.`,
      };
    }

    this.clearBotTimer(room);
    room.botTurnActions = 0;
    room.lastBotTurnKey = "";
    room.gameState = this.startMatchForSeats(
      room.roomId,
      Array.from(room.seats.values()),
    );
    room.lastActivityAt = Date.now();

    this.broadcastRoomState(room);
    this.scheduleBotActionIfNeeded(room);

    return {
      ok: true,
      roomState: this.buildRoomStateForPlayer(room, playerId),
    };
  }

  /**
   * Returns the current redacted `RoomStateEvent` for an authenticated seat.
   */
  getRoomState(
    roomId: string,
    token: string | undefined,
  ):
    | { ok: true; roomState: RoomStateEvent }
    | { ok: false; code: "not_found" | "unauthorized"; error: string } {
    const auth = this.authenticateSeat(roomId, token);
    if (!auth.ok) return auth;

    auth.room.lastActivityAt = Date.now();
    return {
      ok: true,
      roomState: this.buildRoomStateForPlayer(auth.room, auth.playerId),
    };
  }

  /**
   * Registers an SSE session for a verified seat, pushes the current state,
   * and notifies all other seated players on connect/disconnect transitions.
   */
  registerSseSession(
    room: MatchRoom<TFaction>,
    playerId: RoomSeatId,
    session: Session,
  ): void {
    let seatSessions = room.sessions.get(playerId);
    if (!seatSessions) {
      seatSessions = new Set();
      room.sessions.set(playerId, seatSessions);
    }
    seatSessions.add(session);
    room.lastActivityAt = Date.now();

    // Send initial snapshot directly to the newly connected client
    const initialState = this.buildRoomStateForPlayer(room, playerId);
    if (session.isConnected) {
      session.push(initialState, "room_state");
    }

    // Update other players' connection indicators
    this.broadcastRoomState(room, playerId);

    session.on("disconnected", () => {
      room.sessions.get(playerId)?.delete(session);
      this.broadcastRoomState(room, playerId);
    });
  }

  /**
   * Executes a gameplay action on behalf of the authenticated seat and broadcasts updated snapshots.
   */
  submitAction(
    roomId: string,
    token: string | undefined,
    action: MatchAction,
  ): RoomActionResult {
    const auth = this.authenticateSeat(roomId, token);
    if (!auth.ok) return auth;

    const { room, playerId } = auth;
    if (!room.gameState) {
      return {
        ok: false,
        code: "not_ready",
        error: "Match has not started yet.",
      };
    }

    if (room.seats.get(playerId)?.isBot && action.type !== "concede") {
      return {
        ok: false,
        code: "invalid_action",
        error: "This seat is controlled by a bot.",
      };
    }

    const result = this.config.match.applyAction(
      room.gameState,
      playerId,
      action,
    );
    if (!result.ok) {
      return {
        ok: false,
        code: "invalid_action",
        error: result.error ?? "Action could not be completed.",
      };
    }

    room.gameState = result.state;
    room.lastActivityAt = Date.now();
    this.broadcastRoomState(room);

    if (room.gameState.phase === "game_over") {
      this.clearBotTimer(room);
    } else {
      this.scheduleBotActionIfNeeded(room);
    }

    return {
      ok: true,
      roomState: this.buildRoomStateForPlayer(room, playerId),
    };
  }

  /**
   * Resets a finished match into a fresh Mulligan phase with the same seated players and decks.
   */
  rematchRoom(roomId: string, token: string | undefined): RoomActionResult {
    const auth = this.authenticateSeat(roomId, token);
    if (!auth.ok) return auth;

    const { room, playerId } = auth;
    if (room.seats.size < room.minPlayers || !room.gameState) {
      return {
        ok: false,
        code: "not_ready",
        error: `At least ${room.minPlayers} players must be seated before starting a rematch.`,
      };
    }
    if (room.gameState.phase !== "game_over") {
      return {
        ok: false,
        code: "invalid_action",
        error: "Rematch is only available after the match ends.",
      };
    }

    this.clearBotTimer(room);
    room.botTurnActions = 0;
    room.lastBotTurnKey = "";
    room.gameState = this.startMatchForSeats(
      room.roomId,
      Array.from(room.seats.values()),
    );
    room.lastActivityAt = Date.now();
    this.broadcastRoomState(room);
    this.scheduleBotActionIfNeeded(room);

    return {
      ok: true,
      roomState: this.buildRoomStateForPlayer(room, playerId),
    };
  }

  /**
   * Evicts rooms idle past the configured TTL and terminates any lingering SSE streams.
   */
  cleanupExpiredRooms(now = Date.now()): number {
    let removed = 0;
    for (const [roomId, room] of this.rooms.entries()) {
      if (now - room.lastActivityAt > this.roomTtlMs) {
        this.clearBotTimer(room);
        for (const seatSessions of room.sessions.values()) {
          for (const session of seatSessions) {
            closeSseSession(session);
          }
          seatSessions.clear();
        }
        this.rooms.delete(roomId);
        removed += 1;
      }
    }
    return removed;
  }

  startCleanupTimer(): void {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => {
      this.cleanupExpiredRooms();
    }, CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  stopCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  closeAllSessions(): void {
    this.stopCleanupTimer();
    for (const room of this.rooms.values()) {
      this.clearBotTimer(room);
      for (const seatSessions of room.sessions.values()) {
        for (const session of seatSessions) {
          closeSseSession(session);
        }
        seatSessions.clear();
      }
    }
  }

  getRoomCount(): number {
    return this.rooms.size;
  }
}
