import { Elysia } from 'elysia'
import type { SQL } from 'bun'
import type { Config } from './config'
import { staticAssets } from './assets'
import { authRoutes } from './features/auth'
import { bookingApi, simulatedProvider } from './features/booking'
import { eventInventory } from './features/events/inventory'
import { events } from './features/events'
import { dashboard } from './features/dashboard'
import { inquiryRouting } from './features/inquiries'
import { oidcRoutes } from './features/oidc'

/**
 * Composition root. The guest-facing surface is a versioned JSON API; the
 * operator surface is a server-rendered dashboard with its own session.
 */
export function createApp(db: SQL, config: Config, searchPlaces?: Parameters<typeof dashboard>[2]) {
  return new Elysia({ name: 'venues-and-stays' })
    .use(staticAssets())
    .use(bookingApi(db, config))
    .use(simulatedProvider(db))
    .use(authRoutes(db, config))
    .use(oidcRoutes(db, config))
    .use(inquiryRouting(db, config))
    .use(dashboard(db, config, searchPlaces))
    .use(events(db, config))
    .use(eventInventory(db, config))
}
