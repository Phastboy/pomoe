import { SQL } from 'bun'
import { loadConfig } from '../src/config'
import { provisionOperator } from '../src/features/oidc/provisioning'

const [subject, email, staffName, workspace, ...extra] = Bun.argv.slice(2)
if (!subject || !email || !staffName || !workspace || extra.length)
  throw new Error('Usage: bun --no-env-file scripts/provision-operator.ts YOUR_ID_SUBJECT EMAIL STAFF_NAME WORKSPACE_NAME')
if (!Bun.env.DATABASE_URL?.trim()) throw new Error('Set DATABASE_URL to the target Pomoe database')
const config = loadConfig()
if (!config.oidc) throw new Error('Configure the target Pomoe Your ID client first')

const db = new SQL(config.databaseUrl, { max: 1 })
try {
  const operatorId = await provisionOperator(db, {
    issuer: config.oidc.issuer,
    subject,
    email,
    staffName,
    workspace,
  })
  console.log('Approved Pomoe workspace created:', operatorId)
} finally {
  await db.close()
}
