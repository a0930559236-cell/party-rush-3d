import { describe, expect, test } from "bun:test"

const raw = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text()
const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ""))

describe("standalone local Worker configuration", () => {
  test("no inherited author account, custom domain, KV, cron, assets or other Worker bindings", () => {
    for (const key of ["account_id", "routes", "kv_namespaces", "triggers", "assets", "services"]) {
      expect(config).not.toHaveProperty(key)
    }
    expect(config.vars).toEqual({
      MULTIPLAYER_ENABLED: "false",
      ENVIRONMENT: "production",
      LOCAL_ORIGINS: "",
    })
    expect(config.name).toBe("party-rush-3d-multiplayer")
    expect(config.workers_dev).toBe(false)
    expect(config.preview_urls).toBe(false)
    expect(config.observability.enabled).toBe(false)
  })
  test("both private DO classes are local to this Worker and use SQLite migrations", () => {
    const bindings = [
      { name: "ROOMS", class_name: "RoomDurableObject" },
      { name: "DIRECTORY", class_name: "RoomDirectoryDurableObject" },
    ]
    expect(config.durable_objects.bindings).toEqual(bindings)
    expect(config.env.local.durable_objects.bindings).toEqual(bindings)
    expect(config.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["RoomDurableObject", "RoomDirectoryDurableObject"] },
    ])
  })
  test("only the explicit local environment enables loopback origins", () => {
    expect(config.env.local.vars).toEqual({
      MULTIPLAYER_ENABLED: "true",
      ENVIRONMENT: "local",
      LOCAL_ORIGINS: "http://localhost:4173,http://127.0.0.1:4173",
    })
  })
})
