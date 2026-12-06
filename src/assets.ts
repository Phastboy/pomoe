import { Elysia } from 'elysia'

const contentTypes: Record<string, string> = {
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
}

function publicFile(path: string) {
  return new URL('../public/' + path, import.meta.url)
}

async function serve(path: string, cacheControl: string) {
  const file = Bun.file(publicFile(path))
  if (!(await file.exists())) return new Response('Not found', { status: 404 })
  const extension = path.split('.').pop()?.toLowerCase() ?? ''
  return new Response(file, {
    headers: {
      'content-type': contentTypes[extension] ?? 'application/octet-stream',
      'cache-control': cacheControl,
      'x-content-type-options': 'nosniff',
    },
  })
}

/**
 * The operator service ships its own tiny asset surface. No build step, no CDN
 * and no guest-facing JavaScript: the dashboard and sandbox work without scripts.
 */
export function staticAssets() {
  return new Elysia({ name: 'static-assets' })
    .get('/style.css', () => serve('style.css', 'public, max-age=300'))
    .get('/haven-theme.css', () => serve('haven-theme.css', 'public, max-age=300'))
    .get('/media/:file', ({ params }) => {
      if (!/^[a-z0-9][a-z0-9._-]{0,80}$/i.test(params.file))
        return new Response('Not found', { status: 404 })
      return serve('media/' + params.file, 'public, max-age=3600')
    })
}
