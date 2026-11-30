/** A default/unknown environment must fail locally before Wrangler can upload anything. */
const selected = process.argv[2]
if (!["local", "staging", "production"].includes(selected)) {
  console.error("Select an approved named environment; the root Worker is intentionally blocked.")
  process.exit(1)
}
