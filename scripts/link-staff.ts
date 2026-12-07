import { SQL } from 'bun'
import { loadConfig } from '../src/config'
import { postgresOidcStore } from '../src/features/oidc/repository'

const [staffId, sub, email, ...extra] = Bun.argv.slice(2)
if (!staffId || !sub?.trim() || !email?.trim() || extra.length)
  throw new Error('Usage: bun --no-env-file scripts/link-staff.ts POMOE_STAFF_ID YOUR_ID_SUBJECT VERIFIED_EMAIL')
if (!Bun.env.DATABASE_URL?.trim()) throw new Error('Set DATABASE_URL to the target Pomoe database')
const config = loadConfig()
if (!config.oidc) throw new Error('Configure the target Pomoe Your ID client first')

const db = new SQL(config.databaseUrl, { max: 1 })
try {
  const result = await postgresOidcStore(db).link({
    iss: config.oidc.issuer, sub: sub.trim(), staffId, email: email.trim().toLowerCase(),
  })
  if (result === 'conflict') throw new Error('This staff account or Your ID subject already has a different link')
  console.log('Your ID linked to existing Pomoe staff')
} finally {
  await db.close()
}
