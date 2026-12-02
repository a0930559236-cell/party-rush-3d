/** Read-only account totals, using the existing Wrangler OAuth session.
 * Does not fetch Secret values, log account identifiers, deploy or add cloud resources.
 * Run from the project root: node scripts/inspect-cloud-usage.cjs
 */
const fs = require("node:fs")
const path = require("node:path")
const Module = require("node:module")

process.env.CI = "true"
process.env.WRANGLER_SEND_METRICS = "false"
process.env.WRANGLER_WRITE_LOGS = "false"

async function main() {
  const file = require.resolve("wrangler")
  const version = JSON.parse(
    fs.readFileSync(path.resolve(path.dirname(file), "../package.json"), "utf8"),
  ).version
  if (version !== "4.114.0") throw Error("Unsupported Wrangler version")
  // This pinned internal client keeps authentication inside Wrangler. No credential file is read here.
  const client = new Module(file, module)
  client.filename = file
  client.paths = Module._nodeModulePaths(path.dirname(file))
  client._compile(
    fs.readFileSync(file, "utf8") +
      "\nmodule.exports.readonlyUsage={readConfig,requireAuth,fetchGraphqlResult};",
    file,
  )
  const { readConfig, requireAuth, fetchGraphqlResult } = client.exports.readonlyUsage
  const config = readConfig({ config: "wrangler.jsonc", env: "staging" })
  const account = await requireAuth(config)
  const now = new Date()
  const start = `${now.toISOString().slice(0, 10)}T00:00:00Z`
  const query = `query($account:String!,$start:Time!){viewer{accounts(filter:{accountTag:$account}){
    workersInvocationsAdaptive(limit:2,filter:{datetime_geq:$start}){sum{requests}}
    durableObjectsInvocationsAdaptiveGroups(limit:2,filter:{datetime_geq:$start}){sum{requests}}
    invocationTypes:durableObjectsInvocationsAdaptiveGroups(limit:100,filter:{datetime_geq:$start}){
      dimensions{type} sum{requests}
    }
    durableObjectsPeriodicGroups(limit:2,filter:{datetime_geq:$start}){
      sum{activeTime duration cpuTime rowsRead rowsWritten inboundWebsocketMsgCount
        exceededCpuErrors exceededMemoryErrors fatalInternalErrors}
    }
  }}}`
  const result = await fetchGraphqlResult(config, {
    method: "POST",
    body: JSON.stringify({ query, variables: { account, start } }),
  })
  if (result.errors?.length) throw Error("Analytics unavailable")
  const data = result.data?.viewer?.accounts?.[0]
  if (!data) throw Error("Missing analytics")
  const sum = (key, field) => {
    const rows = data[key]
    if (!Array.isArray(rows) || rows.length === 0) return null
    if (rows.length !== 1) throw Error("Partial aggregate")
    const values = rows.map((row) => row.sum?.[field])
    return values.every((v) => typeof v === "number" && Number.isFinite(v))
      ? values.reduce((a, b) => a + b, 0)
      : null
  }
  const rawRequests = sum("durableObjectsInvocationsAdaptiveGroups", "requests")
  const incoming = sum("durableObjectsPeriodicGroups", "inboundWebsocketMsgCount")
  const activeMicroseconds = sum("durableObjectsPeriodicGroups", "activeTime")
  const types = data.invocationTypes
  if (!Array.isArray(types) || types.length >= 100) throw Error("Partial request types")
  const byType = {}
  for (const row of types) {
    const type = row.dimensions?.type
    const count = row.sum?.requests
    if (typeof type !== "string" || typeof count !== "number" || !Number.isFinite(count))
      throw Error("Invalid request type")
    byType[type] = count
  }
  // Hibernatable WS events appear in invocation type=hibernation, rather than
  // the periodic WS counter. Keep raw counts too: different datasets can lag.
  const knownTypes = Object.keys(byType).every((type) =>
    ["http", "alarm", "hibernation"].includes(type),
  )
  const conservativeRequests =
    rawRequests === null || incoming === null ? null : rawRequests + Math.ceil(incoming / 20)
  const percent = (used, limit) => (used === null ? null : (used / limit) * 100)
  const signals = {
    workersRequestsPercent: percent(sum("workersInvocationsAdaptive", "requests"), 100000),
    doRawRequestsConservativePercent: percent(conservativeRequests, 100000),
    doDurationPercent: percent(sum("durableObjectsPeriodicGroups", "duration"), 13000),
    sqliteReadPercent: percent(sum("durableObjectsPeriodicGroups", "rowsRead"), 5000000),
    sqliteWritePercent: percent(sum("durableObjectsPeriodicGroups", "rowsWritten"), 100000),
  }
  console.log(
    JSON.stringify(
      {
        checkedAt: now.toISOString(),
        utcDayStart: start,
        scope: "account aggregate; includes other projects; read-only",
        assumedPlan: "Free, must be confirmed separately; no billing change",
        quotaSignals: signals,
        counterThresholdReviewNeeded: Object.values(signals).some((p) => p === null || p >= 80),
        deploymentReadiness: "UNCONFIRMED: requires plan, storage and real client acceptance",
        workersRequests: sum("workersInvocationsAdaptive", "requests"),
        durableObjects: {
          rawInvocationRequests: rawRequests,
          conservativeRequestEstimate: conservativeRequests,
          rawInvocationsByType: byType,
          periodicInboundWebsocketMessages: incoming,
          // Different adaptive datasets may be sampled/delayed; NOT an invoice or remaining quota.
          estimatedRequests20to1:
            knownTypes && incoming !== null
              ? (byType.http ?? 0) +
                (byType.alarm ?? 0) +
                Math.ceil(((byType.hibernation ?? 0) + incoming) / 20)
              : null,
          activeMicroseconds,
          estimatedGBSecondsAt128MB:
            activeMicroseconds === null ? null : (activeMicroseconds / 1e6) * 0.128,
          reportedGBSeconds: sum("durableObjectsPeriodicGroups", "duration"),
          cpuMicroseconds: sum("durableObjectsPeriodicGroups", "cpuTime"),
          exceededCpuErrors: sum("durableObjectsPeriodicGroups", "exceededCpuErrors"),
          exceededMemoryErrors: sum("durableObjectsPeriodicGroups", "exceededMemoryErrors"),
          fatalInternalErrors: sum("durableObjectsPeriodicGroups", "fatalInternalErrors"),
          rowsRead: sum("durableObjectsPeriodicGroups", "rowsRead"),
          rowsWritten: sum("durableObjectsPeriodicGroups", "rowsWritten"),
          storageBytes: "UNCONFIRMED: check account Durable Objects storage dashboard",
        },
        caveats: [
          "Analytics can lag or be sampled; estimates cannot prove remaining quota or zero fees.",
          "Hibernation events are approximated at 20:1, not an invoice; raw type counts are retained.",
          "No billing/subscription verification; confirm Workers Free separately in Dashboard.",
          "No automatic account-wide enforcement or DailyInfo reservation is installed.",
        ],
      },
      null,
      2,
    ),
  )
}
main().catch(() => {
  console.error(
    "UNCONFIRMED: read-only usage lookup failed; check OAuth permissions and Dashboard.",
  )
  process.exitCode = 1
})
