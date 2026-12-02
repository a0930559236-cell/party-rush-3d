/**
 * Room code generation: four decimal digits, kept as a string to preserve leading zeros.
 */

import type { RoomCode } from "./types"
import { asRoomCode } from "./types"

export const ROOM_CODE_PATTERN = /^[0-9]{4}$/

const ROOM_CODE_ALPHABET = "0123456789" as const

export function generateRoomCode(random: () => number): RoomCode {
  let code = ""
  for (let i = 0; i < 4; i++) {
    const index = Math.min(
      Math.floor(random() * ROOM_CODE_ALPHABET.length),
      ROOM_CODE_ALPHABET.length - 1,
    )
    code += ROOM_CODE_ALPHABET.charAt(index)
  }
  return asRoomCode(code)
}
