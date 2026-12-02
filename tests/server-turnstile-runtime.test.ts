import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("pinned Workers runtime sends real Siteverify fetch and refuses redirects without forwarding credentials", () => {
  // Host Miniflare in Node, matching the existing browser/runtime harnesses.
  const result = spawnSync(
    "node",
    [fileURLToPath(new URL("./support/server-turnstile-runtime.cjs", import.meta.url))],
    { encoding: "utf8", timeout: 15000 },
  )
  if (result.status !== 0) throw new Error(result.stderr || "Runtime regression failed")
  expect(JSON.parse(result.stdout.trim())).toMatchObject({
    status: "PASS",
    scenarios: 5,
    redirectForwarding: false,
    outboundNetwork: false,
  })
}, 20000)
