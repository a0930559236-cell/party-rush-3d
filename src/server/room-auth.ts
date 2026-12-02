/** Public creation contract and private, room-scoped capability hashes. */
import { z } from "zod"
import { type MatchSettings, matchSettingsSchema } from "../shared/party-match"

export const PUBLIC_REQUEST_MS = 300_000
export const PUBLIC_PENDING_MS = 20_000
export const PUBLIC_RECEIPT_MS = 86_700_000
export const PUBLIC_VERIFICATIONS_PER_DAY = 32
const hash = z.string().regex(/^[a-f0-9]{64}$/)
export const environmentSchema = z.enum(["local", "staging", "production"])
export const publicCreationSchema = z
  .object({
    requestId: z.uuid(),
    issuedAtMs: z.number().int().nonnegative(),
    hostCredential: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
    turnstileToken: z.string().min(1).max(2048),
    matchSettings: matchSettingsSchema.optional(),
  })
  .strict()
export type PublicCreation = z.infer<typeof publicCreationSchema>
export const publicClaimSchema = z
  .object({
    requestId: z.uuid(),
    issuedAtMs: z.number().int().nonnegative(),
    environment: environmentSchema,
    origin: z.string().max(300),
    hostname: z.string().max(253),
    credentialHash: hash,
    turnstileHash: hash,
    binding: hash,
    matchSettings: matchSettingsSchema.optional(),
    sourceHash: hash.optional(),
  })
  .strict()
export type PublicClaim = z.infer<typeof publicClaimSchema>
export const publicReferenceSchema = z.object({ requestId: z.uuid(), claimId: z.uuid() }).strict()
export type PublicReference = z.infer<typeof publicReferenceSchema>
export type PublicAttempt = PublicClaim & {
  readonly claimId: string
  readonly createdAtMs: number
  readonly status: "verifying" | "initializing" | "complete" | "failed"
  readonly code?: string
  readonly token?: string
}
export const roomOwnerSchema = z
  .object({
    environment: environmentSchema,
    roomInstanceId: z.uuid(),
    expiresAtMs: z.number().int().nonnegative(),
    credentialHash: hash,
  })
  .strict()
export type RoomOwner = z.infer<typeof roomOwnerSchema>

export async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** The future browser client must generate a fresh 32-byte capability for each creation. */
export function createHostCredential(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
}

export function hostProof(credential: string): Promise<string> {
  return digest(JSON.stringify(["party-host-proof-v1", credential]))
}

/** cData is computed BEFORE obtaining Turnstile's token; it never contains that token. */
export function publicBinding(
  request: Pick<PublicCreation, "requestId" | "issuedAtMs"> & {
    matchSettings?: MatchSettings | undefined
  },
  environment: string,
  origin: string,
  credentialHash: string,
): Promise<string> {
  return digest(
    JSON.stringify([
      "party-public-create-v1",
      environment,
      origin,
      request.requestId,
      request.issuedAtMs,
      credentialHash,
      request.matchSettings ?? null,
    ]),
  )
}

export async function bindRoomOwner(
  credentialHash: string,
  environment: RoomOwner["environment"],
  roomInstanceId: string,
  expiresAtMs: number,
): Promise<RoomOwner> {
  return {
    environment,
    roomInstanceId,
    expiresAtMs,
    credentialHash: await digest(
      JSON.stringify([
        "party-room-owner-v1",
        environment,
        roomInstanceId,
        expiresAtMs,
        credentialHash,
      ]),
    ),
  }
}

/** Foundation for Phase 3A-2; never grants a role from a supplied player ID or isHost. */
export async function verifyHostCredential(
  credential: string,
  owner: RoomOwner,
  environment: string,
  roomInstanceId: string,
  nowMs: number,
): Promise<boolean> {
  if (
    !publicCreationSchema.shape.hostCredential.safeParse(credential).success ||
    owner.environment !== environment ||
    owner.roomInstanceId !== roomInstanceId ||
    nowMs >= owner.expiresAtMs
  )
    return false
  const supplied = await bindRoomOwner(
    await hostProof(credential),
    owner.environment,
    owner.roomInstanceId,
    owner.expiresAtMs,
  )
  return equalDigest(owner.credentialHash, supplied.credentialHash)
}

/** Compare secret-derived hashes with native verification rather than an early-return string comparison. */
export async function equalDigest(expected: string, supplied: string): Promise<boolean> {
  const algorithm = { name: "HMAC", hash: "SHA-256" }
  const challenge = new TextEncoder().encode("party-room-owner-verification-v1")
  const expectedKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(expected),
    algorithm,
    false,
    ["verify"],
  )
  const suppliedKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(supplied),
    algorithm,
    false,
    ["sign"],
  )
  return crypto.subtle.verify(
    "HMAC",
    expectedKey,
    await crypto.subtle.sign("HMAC", suppliedKey, challenge),
    challenge,
  )
}
