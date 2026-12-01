/**
 * Adapter between the server's room messages and the game's own surfaces.
 * Isolating it keeps `Game` free of transport vocabulary.
 */

import type { PartyContext } from "../shared/party-protocol"
import type { RaceResult, RemoteRunnerState, RoomPhase, RoomSnapshot } from "../shared/room"
import type { PlayerId } from "../shared/types"
import type { PartyAuthority, PartyEvents, PartySync } from "./party-link"

export type PartyPorts = {
  identify(you: PlayerId, snapshot: RoomSnapshot, seed: number, sync?: PartySync): void
  roster(snapshot: RoomSnapshot): void
  phase(
    phase: RoomPhase,
    phaseEndsAtMs: number | null,
    serverNowMs: number,
    context?: PartyContext,
  ): void
  authority?(authority: PartyAuthority): void
  status?(text: string, connected: boolean): void
  states(players: readonly RemoteRunnerState[]): void
  results(results: readonly RaceResult[]): void
  failure(message: string): void
  closed(reason: string): void
}

export const partyEvents = (ports: PartyPorts): PartyEvents => ({
  onWelcome: (you, snapshot, seed, sync) => ports.identify(you, snapshot, seed, sync),
  onRoster: (snapshot) => ports.roster(snapshot),
  onPhase: (phase, endsAtMs, serverNowMs, context) =>
    ports.phase(phase, endsAtMs, serverNowMs, context),
  onAuthority: (authority) => ports.authority?.(authority),
  onStatus: (text, connected) => ports.status?.(text, connected),
  onStates: (players) => ports.states(players),
  onResults: (results) => ports.results(results),
  onFailure: (message) => ports.failure(message),
  onClosed: (reason) => ports.closed(reason),
})
