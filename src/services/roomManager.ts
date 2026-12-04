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
  createdAt: number;
  lastActivityAt: number;
  seats: Record<RoomSeatId, RoomSeat<TFaction> | null>;
  gameState: EngineState | null;
  sessions: Record<RoomSeatId, Set<Session>>;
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
  roomTtlMs?: number;
  botActionDelayMs?: number;
  maxBotActionsPerTurn?: number;
}

export interface CreateRoomOptions<TFaction extends string = string> {
  isBot?: boolean;
  accountId?: number | null;
  /** Pre-resolved DeckDefinition (e.g. a validated custom deck). */
  resolvedDeck?: DeckDefinition<TFaction>;
  botOpponent?: {
    deckId: string;
    playerName?: string;
    resolvedDeck?: DeckDefinition<TFaction>;
  };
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

function getOtherSeatId(seatId: RoomSeatId): RoomSeatId {
  return seatId === "player1" ? "player2" : "player1";
}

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
 * In-memory authoritative 2-player match room manager.
 * Holds active rooms, seat tokens, authoritative EngineState, bot timers, and per-seat SSE sessions.
 */
export class RoomManager<
  TFaction extends string = string,
  TDeckCard = unknown,
> {
  private rooms = new Map<string, MatchRoom<TFaction>>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private readonly roomTtlMs: number;
  private readonly botActionDelayMs: number;
  private readonly maxBotActionsPerTurn: number;

  constructor(
    private readonly config: RoomManagerConfig<TFaction, TDeckCard>,
  ) {
    this.roomTtlMs = config.roomTtlMs ?? DEFAULT_ROOM_TTL_MS;
    this.botActionDelayMs = config.botActionDelayMs ?? DEFAULT_BOT_ACTION_DELAY_MS;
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
    p1: RoomSeat<TFaction>,
    p2: RoomSeat<TFaction>,
  ): EngineState {
    return this.config.match.createMatch({
      matchId: `${roomId}_${Date.now()}`,
      players: [
        {
          id: "player1",
          name: p1.name,
          deck: this.config.match.expandDeck(p1.deck),
        },
        {
          id: "player2",
          name: p2.name,
          deck: this.config.match.expandDeck(p2.deck),
        },
      ],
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
    const seat = room.seats[playerId];
    if (!seat) return null;

    let connected = false;
    for (const session of room.sessions[playerId]) {
      if (session.isConnected) {
        connected = true;
        break;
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
    // When both seats are controlled by bots, reveal both hands so the spectator can follow all plays
    const isBotVsBot = Boolean(
      room.seats.player1?.isBot && room.seats.player2?.isBot,
    );

    return {
      roomId: room.roomId,
      status: this.getRoomStatus(room),
      yourPlayerId: viewerPlayerId,
      players: {
        player1: this.buildPlayerInfo(room, "player1"),
        player2: this.buildPlayerInfo(room, "player2"),
      },
      gameState: room.gameState
        ? this.config.match.redactState(room.gameState, viewerPlayerId, {
            revealAllHands: isBotVsBot,
          })
        : null,
    };
  }

  private pushRoomStateToSeat(
    room: MatchRoom<TFaction>,
    playerId: RoomSeatId,
  ): void {
    const sessions = room.sessions[playerId];
    if (sessions.size === 0) return;

    const payload = this.buildRoomStateForPlayer(room, playerId);
    for (const session of sessions) {
      if (session.isConnected) {
        session.push(payload, "room_state");
      }
    }
  }

  private broadcastRoomState(room: MatchRoom<TFaction>): void {
    this.pushRoomStateToSeat(room, "player1");
    this.pushRoomStateToSeat(room, "player2");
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
      for (const pid of ["player1", "player2"] as const) {
        if (room.seats[pid]?.isBot && !baseSlice?.mulliganCompleted[pid]) {
          return pid;
        }
      }
      return null;
    }

    if (state.pendingChoice) {
      const pendingPid = state.pendingChoice.playerId as RoomSeatId;
      return room.seats[pendingPid]?.isBot ? pendingPid : null;
    }

    if (state.phase === "action") {
      const activeId = getActivePlayerId(state) as RoomSeatId;
      return room.seats[activeId]?.isBot ? activeId : null;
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
   * Creates a new room with the host seated as `player1`, and optionally seats
   * an immediate bot opponent as `player2` to begin the match right away.
   */
  createRoom(
    deckId: string,
    playerName?: string,
    options?: CreateRoomOptions<TFaction>,
  ): { ok: true; response: CreateRoomResponse } | { ok: false; error: string } {
    const deck = options?.resolvedDeck ?? this.resolveStarterDeckById(deckId);
    if (!deck) {
      return { ok: false, error: `Unknown starter deck: "${deckId}".` };
    }

    let botOpponentDeck: DeckDefinition<TFaction> | null = null;
    if (options?.botOpponent) {
      botOpponentDeck =
        options.botOpponent.resolvedDeck ??
        this.resolveStarterDeckById(options.botOpponent.deckId);
      if (!botOpponentDeck) {
        return {
          ok: false,
          error: `Unknown starter deck: "${options.botOpponent.deckId}".`,
        };
      }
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

    let guestSeat: RoomSeat<TFaction> | null = null;
    let initialGameState: EngineState | null = null;
    if (options?.botOpponent && botOpponentDeck) {
      guestSeat = {
        playerId: "player2",
        token: this.generateToken(),
        name: normalizePlayerName(options.botOpponent.playerName, "Bot 2"),
        deckId: botOpponentDeck.id,
        deck: botOpponentDeck,
        isBot: true,
        accountId: null,
      };
      initialGameState = this.startMatchForSeats(roomId, hostSeat, guestSeat);
    }

    const room: MatchRoom<TFaction> = {
      roomId,
      createdAt: now,
      lastActivityAt: now,
      seats: {
        player1: hostSeat,
        player2: guestSeat,
      },
      gameState: initialGameState,
      sessions: {
        player1: new Set(),
        player2: new Set(),
      },
      botTimer: null,
      botTurnActions: 0,
      lastBotTurnKey: "",
    };

    this.rooms.set(roomId, room);
    this.scheduleBotActionIfNeeded(room);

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

    return {
      roomId: room.roomId,
      status: this.getRoomStatus(room),
      hostName: room.seats.player1?.name ?? null,
      isFull: room.seats.player1 !== null && room.seats.player2 !== null,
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

    for (const playerId of ["player1", "player2"] as const) {
      const seat = room.seats[playerId];
      if (seat && tokensMatch(seat.token, token)) {
        return { ok: true, room, playerId };
      }
    }

    return { ok: false, code: "unauthorized", error: "Invalid player token." };
  }

  /**
   * Joins an open room as `player2` and initializes the match into the Mulligan phase.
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
    if (room.seats.player2 !== null || !room.seats.player1) {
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

    const playerToken = this.generateToken();
    const guestSeat: RoomSeat<TFaction> = {
      playerId: "player2",
      token: playerToken,
      name: normalizePlayerName(playerName, isBot ? "Bot 2" : "Player 2"),
      deckId: deck.id,
      deck,
      isBot,
      accountId: isBot ? null : accountId,
    };

    room.seats.player2 = guestSeat;
    room.lastActivityAt = Date.now();
    room.gameState = this.startMatchForSeats(
      room.roomId,
      room.seats.player1,
      guestSeat,
    );

    // Notify the waiting host immediately over SSE that the match started
    this.pushRoomStateToSeat(room, "player1");
    this.scheduleBotActionIfNeeded(room);

    return {
      ok: true,
      response: {
        roomId: room.roomId,
        playerId: "player2",
        playerToken,
        roomState: this.buildRoomStateForPlayer(room, "player2"),
      },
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
   * and notifies the opponent on connect/disconnect transitions.
   */
  registerSseSession(
    room: MatchRoom<TFaction>,
    playerId: RoomSeatId,
    session: Session,
  ): void {
    room.sessions[playerId].add(session);
    room.lastActivityAt = Date.now();

    // Send initial snapshot directly to the newly connected client
    const initialState = this.buildRoomStateForPlayer(room, playerId);
    if (session.isConnected) {
      session.push(initialState, "room_state");
    }

    // Update opponent's connection indicator
    const opponentId = getOtherSeatId(playerId);
    this.pushRoomStateToSeat(room, opponentId);

    session.on("disconnected", () => {
      room.sessions[playerId].delete(session);
      this.pushRoomStateToSeat(room, opponentId);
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
        error: "Match has not started yet; waiting for opponent.",
      };
    }

    if (room.seats[playerId]?.isBot && action.type !== "concede") {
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
   * Resets a finished match into a fresh Mulligan phase with the same players and decks.
   */
  rematchRoom(roomId: string, token: string | undefined): RoomActionResult {
    const auth = this.authenticateSeat(roomId, token);
    if (!auth.ok) return auth;

    const { room, playerId } = auth;
    const p1 = room.seats.player1;
    const p2 = room.seats.player2;
    if (!p1 || !p2 || !room.gameState) {
      return {
        ok: false,
        code: "not_ready",
        error: "Both players must be seated before starting a rematch.",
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
    room.gameState = this.startMatchForSeats(room.roomId, p1, p2);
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
        for (const pid of ["player1", "player2"] as const) {
          for (const session of room.sessions[pid]) {
            closeSseSession(session);
          }
          room.sessions[pid].clear();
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
      for (const pid of ["player1", "player2"] as const) {
        for (const session of room.sessions[pid]) {
          closeSseSession(session);
        }
        room.sessions[pid].clear();
      }
    }
  }

  getRoomCount(): number {
    return this.rooms.size;
  }
}
