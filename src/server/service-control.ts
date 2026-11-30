/** Private server control contract. No changes to the game's public wire protocol. */
import { z } from "zod"

export const controlSchema = z.object({
  version: z.number().int().nonnegative(),
  allowCreate: z.boolean(),
  allowStart: z.boolean(),
  terminateEpoch: z.number().int().nonnegative(),
})
export type ServiceControl = z.infer<typeof controlSchema>
export const INITIAL_CONTROL: ServiceControl = {
  version: 0,
  allowCreate: true,
  allowStart: true,
  terminateEpoch: 0,
}
export const controlCommandSchema = z
  .object({
    requestId: z.string().regex(/^[A-Za-z0-9_-]{16,80}$/),
    expectedVersion: z.number().int().nonnegative(),
    allowCreate: z.boolean().optional(),
    allowStart: z.boolean().optional(),
    terminateExisting: z.boolean().optional(),
  })
  .strict()
  .refine(
    (command) =>
      command.allowCreate !== undefined ||
      command.allowStart !== undefined ||
      command.terminateExisting === true,
  )
export type ControlCommand = z.infer<typeof controlCommandSchema>
