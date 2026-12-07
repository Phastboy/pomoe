import { readdir } from 'node:fs/promises'
import { createApp } from './app'
import { assertRuntimeConfig, loadConfig } from './config'
import { createDb } from './db'

const config = loadConfig()
assertRuntimeConfig(config)

const migrationsDir = 'db/migrations'
try {
  const files = await readdir(migrationsDir)
  if (!files.some(name => /^\d+_.*\.sql$/.test(name))) throw new Error('No SQL migrations found')

  const migration = Bun.spawn(
    ['dbmate', '--migrations-dir', migrationsDir, '--no-dump-schema', '--migration-lock', 'migrate'],
    { env: { ...Bun.env, DATABASE_URL: config.databaseUrl }, stdout: 'inherit', stderr: 'inherit' },
  )
  const code = await migration.exited
  if (code !== 0) throw new Error(`dbmate exited with code ${code}`)
} catch (error) {
  console.error('Pomoe database migration failed:', error instanceof Error ? error.message : 'Unknown error')
  process.exit(1)
}

const app = createApp(createDb(config.databaseUrl), config)

app.listen({ hostname: config.host, port: config.port })
console.log(`Venues & Stays operator workshop on ${config.publicUrl} (live sales disabled)`)
