import { expect, test } from 'bun:test'
import { SQL } from 'bun'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const testUrl = Bun.env.VENUES_TEST_DATABASE_URL
const root = fileURLToPath(new URL('../../', import.meta.url))
const entrypoint = join(root, 'src/index.ts')

async function reserveAddress() {
  const listener = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const { port, url } = listener
  await listener.stop(true)
  return { port, url }
}

function start(databaseUrl: string, address: Awaited<ReturnType<typeof reserveAddress>>, cwd = root) {
  return Bun.spawn([process.execPath, '--no-env-file', entrypoint], {
    cwd,
    env: {
      ...Bun.env,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(address.port),
      DATABASE_URL: databaseUrl,
      PUBLIC_URL: address.url.href,
      SERVICE_TOKEN: 'startup-test-service-token-0123456789abcdefgh',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

async function waitForHealth(url: URL, child: ReturnType<typeof start>) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && child.exitCode === null) {
    const response = await fetch(new URL('/health', url)).catch(() => undefined)
    if (response?.ok) return response
    await Bun.sleep(35)
  }
  throw new Error('Pomoe did not start after migrations')
}

test.skipIf(!testUrl)('startup applies and serializes migrations before serving, then fails closed on bad SQL', async () => {
  const admin = new SQL(testUrl!)
  const name = 'pomoe_startup_' + crypto.randomUUID().replaceAll('-', '')
  const databaseUrl = new URL(testUrl!)
  databaseUrl.pathname = '/' + name
  const scratch = await mkdtemp(join(tmpdir(), 'pomoe-startup-test-'))
  const children: ReturnType<typeof start>[] = []
  let created = false
  try {
    await admin`CREATE DATABASE ${admin(name)}`
    created = true
    const first = await reserveAddress()
    const second = await reserveAddress()
    const a = start(databaseUrl.href, first)
    const b = start(databaseUrl.href, second)
    children.push(a, b)
    await Promise.all([waitForHealth(first.url, a), waitForHealth(second.url, b)])
    const migrated = new SQL(databaseUrl.href)
    try {
      const [result] = await migrated<{ applied: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '20261207000000') AS applied`
      expect(result?.applied).toBe(true)
    } finally {
      await migrated.close()
    }

    const migrationDir = join(scratch, 'db', 'migrations')
    await mkdir(migrationDir, { recursive: true })
    await writeFile(join(migrationDir, '20990101000000_broken.sql'), '-- migrate:up\nINVALID SQL;\n')
    const failedAddress = await reserveAddress()
    const failed = start(databaseUrl.href, failedAddress, scratch)
    children.push(failed)
    expect(await failed.exited).toBe(1)
    expect(await new Response(failed.stderr).text()).toContain('Pomoe database migration failed')
    expect(await fetch(new URL('/health', failedAddress.url)).catch(() => undefined)).toBeUndefined()
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill()
    await Promise.all(children.map(child => child.exited))
    if (created) await admin`DROP DATABASE ${admin(name)}`
    await admin.close()
    await rm(scratch, { recursive: true, force: true })
  }
}, 15_000)
