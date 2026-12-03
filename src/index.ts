import { createApp } from './app'
import { assertRuntimeConfig, loadConfig } from './config'
import { createDb } from './db'

const config = loadConfig()
assertRuntimeConfig(config)
const app = createApp(createDb(config.databaseUrl), config)

app.listen({ hostname: config.host, port: config.port })
console.log(`Venues & Stays operator workshop on ${config.publicUrl} (live sales disabled)`)
