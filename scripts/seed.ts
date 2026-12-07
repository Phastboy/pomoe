/**
 * Deterministic local sandbox fixtures.
 *
 * The pilot has one approved Lagos operator with a venue and a stay, plus a
 * second approved London operator used for isolation and DST cases. Additional
 * staff, a revoked membership, a draft listing and an unapproved operator cover
 * the negative acceptance checks. Re-running the seed is safe.
 */
import { SQL } from 'bun'

const databaseUrl = Bun.env.DATABASE_URL
if (!databaseUrl) throw new Error('DATABASE_URL is required')
const password = Bun.env.SEED_PASSWORD || 'haven-demo-password'
const db = new SQL(databaseUrl, { max: 1 })

const operatorA = '0a000000-0000-4000-8000-000000000001'
const operatorB = '0b000000-0000-4000-8000-000000000001'
const operatorC = '0c000000-0000-4000-8000-000000000001'

const propertyA = '0a100000-0000-4000-8000-000000000001'
const propertyB = '0b100000-0000-4000-8000-000000000001'
const propertyC = '0c100000-0000-4000-8000-000000000001'

const venueA = '0a200000-0000-4000-8000-000000000001'
const stayA = '0a200000-0000-4000-8000-000000000002'
const draftA = '0a200000-0000-4000-8000-000000000003'
const venueB = '0b200000-0000-4000-8000-000000000001'
const stayB = '0b200000-0000-4000-8000-000000000002'
const venueC = '0c200000-0000-4000-8000-000000000001'
const eventA = '0a600000-0000-4000-8000-000000000001'
const draftEventA = '0a600000-0000-4000-8000-000000000002'
const eventC = '0c600000-0000-4000-8000-000000000001'

const rateVenueA = '0a300000-0000-4000-8000-000000000001'
const rateStayA = '0a300000-0000-4000-8000-000000000002'
const rateDraftA = '0a300000-0000-4000-8000-000000000003'
const rateVenueB = '0b300000-0000-4000-8000-000000000001'
const rateStayB = '0b300000-0000-4000-8000-000000000002'
const rateVenueC = '0c300000-0000-4000-8000-000000000001'

const ownerA = '0a400000-0000-4000-8000-000000000001'
const managerA = '0a400000-0000-4000-8000-000000000002'
const frontDeskA = '0a400000-0000-4000-8000-000000000003'
const revokedA = '0a400000-0000-4000-8000-000000000004'
const ownerB = '0b400000-0000-4000-8000-000000000001'
const ownerC = '0c400000-0000-4000-8000-000000000001'

const hash = await Bun.password.hash(password, { algorithm: 'argon2id' })

await db.begin(async tx => {
  const operators = [
    [operatorA, 'Lagos Terrace Collection', true],
    [operatorB, 'Kensington Mews', true],
    [operatorC, 'Unapproved Arena', false],
  ] as const
  for (const [id, name, approved] of operators) {
    await tx`INSERT INTO operator (id, display_name, approved) VALUES (${id}, ${name}, ${approved})
      ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, approved = EXCLUDED.approved`
  }

  const properties = [
    [propertyA, operatorA, 'Lagos Terrace', 'Lagos', 'Africa/Lagos', 'Victoria Island, Lagos',
      '12 Adetokunbo Ademola Street, Victoria Island, Lagos',
      'Enter through the courtyard gate and ask for the pilot host. Bring photo identification.'],
    [propertyB, operatorB, 'Kensington Mews', 'London', 'Europe/London', 'Kensington, London',
      '8 Mews Lane, Kensington, London W8',
      'Ring the brass bell beside the green door. The flat is on the first floor.'],
    [propertyC, operatorC, 'Unapproved Arena', 'Abuja', 'Africa/Lagos', 'Central Business District, Abuja',
      '1 Pilot Way, Abuja', 'This operator is not approved for the pilot.'],
  ] as const
  for (const [id, operator, name, city, tz, publicLocation, address, instructions] of properties) {
    await tx`INSERT INTO property (id, operator_id, name, city, time_zone, public_location, arrival_address, arrival_instructions)
      VALUES (${id}, ${operator}, ${name}, ${city}, ${tz}, ${publicLocation}, ${address}, ${instructions})
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, city = EXCLUDED.city,
        time_zone = EXCLUDED.time_zone, public_location = EXCLUDED.public_location,
        arrival_address = EXCLUDED.arrival_address, arrival_instructions = EXCLUDED.arrival_instructions`
  }

  const resources = [
    [venueA, operatorA, propertyA, 'venue', 'The Amber Room',
      'An exclusive, amber-lit hall for receptions, launches and private dinners. Whole-hour slots, one booking at a time, with a private entrance and cloakroom.',
      120, ['/media/amber-room.svg'], 'Step-free entrance, accessible cloakroom and an induction loop on request.',
      'published', 'Victoria Island, Lagos', 6.4281, 3.4219, 'exact'],
    [stayA, operatorA, propertyA, 'stay', 'Palm Suite',
      'A quiet garden suite with a king bed, linen sofa and a private terrace. Nightly rate includes breakfast and a late checkout on request.',
      4, ['/media/palm-suite.svg'], 'Ground-floor suite with a step-free shower and widened doorway.',
      'published', 'Victoria Island area, Lagos', 6.4300, 3.4250, 'approximate'],
    [draftA, operatorA, propertyA, 'stay', 'Courtyard Loft',
      'A compact loft overlooking the courtyard. Held in draft while the owner finishes the photography and house rules.',
      2, ['/media/palm-suite.svg'], 'Stairs only; not suitable for step-free access.',
      'draft', 'Victoria Island area, Lagos', 6.4305, 3.4255, 'approximate'],
    [venueB, operatorB, propertyB, 'venue', 'Mews Studio',
      'A skylit studio for workshops and small meetings, two minutes from Kensington High Street. Whole-hour slots.',
      40, ['/media/mews-studio.svg'], 'Lift access and an accessible WC on the ground floor.',
      'published', 'Kensington, London', 51.5008, -0.1924, 'exact'],
    [stayB, operatorB, propertyB, 'stay', 'Kensington Garden Flat',
      'A bright one-bedroom flat opening onto a private garden. Nightly rate with a two-night minimum over weekends.',
      3, ['/media/kensington-flat.svg'], 'Two steps to the front door; the flat itself is on one level.',
      'published', 'Kensington area, London', 51.5010, -0.1930, 'approximate'],
    [venueC, operatorC, propertyC, 'venue', 'Unapproved Hall',
      'A hall belonging to an operator that has not been approved for the pilot. It must never reach Haven.',
      200, ['/media/amber-room.svg'], '', 'published', 'Central Business District, Abuja', 9.0579, 7.4951, 'exact'],
  ] as const
  for (const [id, operator, property, kind, title, description, capacity, photos, accessibility, state,
    discoveryLabel, discoveryLat, discoveryLon, discoveryPrecision] of resources) {
    await tx`INSERT INTO resource (id, operator_id, property_id, kind, title, description, capacity,
        photo_urls, accessibility, publication_state, discovery_label, discovery_latitude,
        discovery_longitude, discovery_precision)
      VALUES (${id}, ${operator}, ${property}, ${kind}, ${title}, ${description}, ${capacity},
        ${tx.array([...photos], 'TEXT')}, ${accessibility}, ${state},
        ${discoveryLabel}, ${discoveryLat}, ${discoveryLon}, ${discoveryPrecision})
      ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description,
        capacity = EXCLUDED.capacity, photo_urls = EXCLUDED.photo_urls,
        accessibility = EXCLUDED.accessibility, publication_state = EXCLUDED.publication_state,
        discovery_label = EXCLUDED.discovery_label, discovery_latitude = EXCLUDED.discovery_latitude,
        discovery_longitude = EXCLUDED.discovery_longitude, discovery_precision = EXCLUDED.discovery_precision,
        updated_at = now()`
  }

  const events = [
    [eventA, operatorA, 'Lagos Terrace Live', 'An intimate evening of live music on the Lagos Terrace, with a welcome drink and a maximum of forty guests.', 'Lagos Terrace, Victoria Island, Lagos', 'Africa/Lagos', 40, 250_050, 'published'],
    [draftEventA, operatorA, 'Courtyard Sessions', 'A second listening session still being programmed. It must stay out of public discovery until published.', 'Lagos Terrace courtyard, Victoria Island, Lagos', 'Africa/Lagos', 24, 150_000, 'draft'],
    [eventC, operatorC, 'Unapproved Arena Showcase', 'An event from an operator that has not been approved for the pilot. It must never reach Haven.', 'Central Business District, Abuja', 'Africa/Lagos', 100, 500_000, 'published'],
  ] as const
  for (const [id, operator, title, description, location, timeZone, capacity, price, state] of events) {
    await tx`INSERT INTO event_session (id, operator_id, title, description, location, time_zone,
        starts_at, ends_at, capacity, price_minor, publication_state)
      VALUES (${id}, ${operator}, ${title}, ${description}, ${location}, ${timeZone},
        now() + interval '90 days', now() + interval '90 days 3 hours', ${capacity}, ${price}, ${state})
      ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description,
        location = EXCLUDED.location, time_zone = EXCLUDED.time_zone, capacity = EXCLUDED.capacity,
        price_minor = EXCLUDED.price_minor, publication_state = EXCLUDED.publication_state`
  }

  const rates = [
    [rateVenueA, venueA, 2_500_000, 'hour'],
    [rateStayA, stayA, 8_500_000, 'night'],
    [rateDraftA, draftA, 6_000_000, 'night'],
    [rateVenueB, venueB, 1_800_000, 'hour'],
    [rateStayB, stayB, 12_000_000, 'night'],
    [rateVenueC, venueC, 1_000_000, 'hour'],
  ] as const
  for (const [id, resource, price, basis] of rates) {
    await tx`INSERT INTO resource_rate (id, resource_id, version, price_minor, currency, basis)
      VALUES (${id}, ${resource}, 1, ${price}, 'NGN', ${basis})
      ON CONFLICT (id) DO UPDATE SET price_minor = EXCLUDED.price_minor, basis = EXCLUDED.basis`
  }

  const staff = [
    [ownerA, 'owner@lagos-terrace.test', 'Adaeze Okafor'],
    [managerA, 'manager@lagos-terrace.test', 'Tunde Balogun'],
    [frontDeskA, 'frontdesk@lagos-terrace.test', 'Ngozi Eze'],
    [revokedA, 'revoked@lagos-terrace.test', 'Former Staff'],
    [ownerB, 'owner@kensington-mews.test', 'Eleanor Whitfield'],
    [ownerC, 'owner@unapproved-arena.test', 'Pilot Applicant'],
  ] as const
  for (const [id, email, name] of staff) {
    await tx`INSERT INTO staff (id, email, display_name, password_hash)
      VALUES (${id}, ${email}, ${name}, ${hash})
      ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, display_name = EXCLUDED.display_name,
        password_hash = EXCLUDED.password_hash`
  }

  const memberships = [
    ['0a500000-0000-4000-8000-000000000001', operatorA, ownerA, 'owner', null],
    ['0a500000-0000-4000-8000-000000000002', operatorA, managerA, 'manager', null],
    ['0a500000-0000-4000-8000-000000000003', operatorA, frontDeskA, 'front_desk', null],
    ['0a500000-0000-4000-8000-000000000004', operatorA, revokedA, 'front_desk', 'revoked'],
    ['0b500000-0000-4000-8000-000000000001', operatorB, ownerB, 'owner', null],
    ['0c500000-0000-4000-8000-000000000001', operatorC, ownerC, 'owner', null],
  ] as const
  for (const [id, operator, staffId, role, revoked] of memberships) {
    await tx`INSERT INTO membership (id, operator_id, staff_id, role, revoked_at)
      VALUES (${id}, ${operator}, ${staffId}, ${role}, ${revoked ? tx`now()` : null})
      ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, revoked_at = EXCLUDED.revoked_at`
  }

  // Every operator starts with its owner as the inquiry recipient. Messaging in
  // Haven stays hidden until that staff member links a shared sign-in identity.
  const recipients = [[operatorA, ownerA], [operatorB, ownerB], [operatorC, ownerC]] as const
  for (const [operator, staffId] of recipients) {
    await tx`UPDATE operator SET inquiry_recipient_staff_id = ${staffId} WHERE id = ${operator}`
  }
})

console.log('Seeded local sandbox fixtures')
console.log('  Lagos Terrace Collection (approved): owner@lagos-terrace.test, manager@lagos-terrace.test, frontdesk@lagos-terrace.test')
console.log('  Kensington Mews (approved, isolation/DST): owner@kensington-mews.test')
console.log('  Unapproved Arena (excluded): owner@unapproved-arena.test')
console.log('  Revoked membership (excluded): revoked@lagos-terrace.test')
console.log(`  Password for all seeded accounts: ${password}`)
console.log('  Published pilot listings: The Amber Room (venue), Palm Suite (stay)')
console.log('  Published pilot event: Lagos Terrace Live (40 spots, NGN 2,500.50)')

await db.close()
