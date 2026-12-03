import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { roomLimits } from "../src/server/server-policy"

const raw = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text()
const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ""))
const bindings = [
  { name: "ROOMS", class_name: "RoomDurableObject" },
  { name: "DIRECTORY", class_name: "RoomDirectoryDurableObject" },
]
describe("standalone environments and deployment safeguards", () => {
  test("root and all named environments contain no account IDs, routes, KV, cron, assets, services or secrets", () => {
    for (const environment of [config, ...(Object.values(config.env) as object[])]) {
      for (const key of ["account_id", "kv_namespaces", "triggers", "assets", "services"])
        expect(environment).not.toHaveProperty(key)
      expect((environment as { routes?: unknown[] }).routes ?? []).toEqual([])
      expect(environment).toMatchObject({ workers_dev: false, preview_urls: false })
    }
    for (const environment of [
      config,
      config.env.local,
      config.env.staging,
      config.env.production,
    ]) {
      expect(environment.vars).not.toHaveProperty("ADMIN_API_TOKEN")
      expect(environment.vars.ADMIN_CONTROL_ENABLED).toBe("false")
    }
    expect(config.send_metrics).toBe(false)
    expect(config.observability.enabled).toBe(false)
  })
  test("root is disabled and has no bindings; each named environment has independent local DO bindings", () => {
    expect(config.name).toBe("party-rush-3d-select-environment")
    expect(config.vars.MULTIPLAYER_ENABLED).toBe("false")
    expect(config.durable_objects.bindings).toEqual([])
    for (const env of ["local", "staging", "production"]) {
      expect(config.env[env].name).toBe(`party-rush-3d-multiplayer-${env}`)
      expect(config.env[env].durable_objects.bindings).toEqual(bindings)
      expect(config.env[env].build.command).toBe(`node src/server/deployment-guard.cjs ${env}`)
    }
    expect(config.migrations).toEqual([
      { tag: "v1", new_sqlite_classes: ["RoomDurableObject", "RoomDirectoryDurableObject"] },
    ])
  })
  test("only local is enabled; Production uses capacity/runtime guards while Staging keeps its exact test quotas", () => {
    expect(config.env.local.vars.MULTIPLAYER_ENABLED).toBe("true")
    expect(config.env.local.vars.LOCAL_ORIGINS).toBe("http://localhost:4173,http://127.0.0.1:4173")
    for (const env of ["staging", "production"]) {
      expect(config.env[env].vars.MULTIPLAYER_ENABLED).toBe("false")
      expect(config.env[env].vars.LOCAL_ORIGINS).toBe("")
    }
    expect(roomLimits(config.env.staging.vars)).toMatchObject({
      roomsPerDay: 4,
      activeRooms: 1,
      maxPlayers: 2,
      roomLifetimeMs: 900000,
      roomGraceMs: 120000,
    })
    expect(roomLimits(config.env.production.vars)).toMatchObject({
      activeRooms: 5,
      maxPlayers: 8,
      roomLifetimeMs: 1800000,
      messagesPerConnection: 60000,
      roomsPerDay: 0,
      runtimeSecondsPerDay: 7200,
      creationIpBurst: 2,
    })
  })
  test("root and misspelled environments fail the local build guard without any deployment", () => {
    const guard = fileURLToPath(new URL("../src/server/deployment-guard.cjs", import.meta.url))
    for (const args of [[], ["typo"]])
      expect(spawnSync(process.execPath, [guard, ...args]).status).toBe(1)
    for (const env of ["local", "staging", "production"])
      expect(spawnSync(process.execPath, [guard, env]).status).toBe(0)
    expect(config.build.command).toBe("node src/server/deployment-guard.cjs")
  })
  test("unsafe or inconsistent resource limits fail closed", () => {
    for (const env of [
      { ROOMS_PER_DAY: "12" },
      { ACTIVE_ROOMS: "4" },
      { ENVIRONMENT: "staging", ACTIVE_ROOMS: "3" },
      { ENVIRONMENT: "production", ROOM_RUNTIME_PER_DAY_SEC: "0" },
      { ENVIRONMENT: "production", CREATE_IP_BURST: "0" },
      { ENVIRONMENT: "production", ROOM_RUNTIME_PER_DAY_SEC: "7201" },
      { ROOM_MAX_PLAYERS: "9" },
      { ROOM_GRACE_SEC: "121" },
      { ROOM_LIFETIME_SEC: "3600" },
      { ROOM_LIFETIME_SEC: "1800", MESSAGES_PER_CONNECTION: "17000" },
      { CONNECTIONS_PER_ROOM: "2", ROOM_MAX_PLAYERS: "8" },
    ])
      expect(() => roomLimits(env)).toThrow()
  })
})
