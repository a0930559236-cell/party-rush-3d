/** Shared reservation and initialization compensation for authenticated creation paths. */
import type { GateEnv } from "./app"
import { type CreationCommand, leaseSchema, type RoomLease } from "./room-directory"
import { jsonError } from "./server-policy"

export async function createManagedRoom(env: GateEnv, command: CreationCommand): Promise<Response> {
  const directory = env.DIRECTORY.getByName("party-rush-room-directory-v1")
  const reserved = await directory.fetch(
    new Request("https://directory/reserve", { method: "POST", body: JSON.stringify(command) }),
  )
  if (!reserved.ok) return reserved
  const lease = leaseSchema.parse(await reserved.json())
  return initializeReservedRoom(env, lease)
}

export async function initializeReservedRoom(env: GateEnv, lease: RoomLease): Promise<Response> {
  const directory = env.DIRECTORY.getByName("party-rush-room-directory-v1")
  try {
    const initialized = await env.ROOMS.getByName(lease.code).fetch(
      new Request("https://room/initialize", { method: "POST", body: JSON.stringify(lease) }),
    )
    if (!initialized.ok) throw new Error("initialization rejected")
    const confirmed = await directory.fetch(
      new Request("https://directory/confirm", {
        method: "POST",
        body: JSON.stringify(lease),
      }),
    )
    if (!confirmed.ok) throw new Error("confirmation rejected")
  } catch {
    try {
      const cancelled = await directory.fetch(
        new Request("https://directory/cancel", {
          method: "POST",
          body: JSON.stringify(lease),
        }),
      )
      if (cancelled.ok)
        return jsonError(
          503,
          "room_unavailable",
          "Room initialization failed; reservation cancelled",
        )
    } catch {
      // Report incomplete compensation; no token or internal exception is returned.
    }
    return jsonError(
      503,
      "reservation_cleanup_failed",
      "Room initialization and reservation cleanup did not complete",
    )
  }
  return Response.json({
    code: lease.code,
    ...(lease.owner === undefined
      ? {}
      : {
          roomInstanceId: lease.owner.roomInstanceId,
          environment: lease.owner.environment,
          expiresAtMs: lease.owner.expiresAtMs,
        }),
  })
}
