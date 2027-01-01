# Preview a shared venue or stay bill

On the authenticated sandbox POST `/api/v1/haven/sandbox/quotes`, add one optional `split` object to the normal booking fields. Omit it for the original response. Payers can differ from the guest count. Use 2–20 payers in a stable order. Send only the two fields shown for the selected method. Extra fields, including a stale payer count when switching to weights, return HTTP 422.

| Input example | Meaning |
| --- | --- |
| `{"method":"even","people":3}` | Equal shares |
| `{"method":"units","weights":[1,2]}` | Relative contributions, independent of booked hours or nights |
| `{"method":"percent","weights":[2500,7500]}` | 25% and 75% in basis points, totaling 10000 |
| `{"method":"amount","weights":[300,701]}` | Exact kobo amounts for a 1001 kobo quote |

For the first example on a 1001 kobo quote, the response includes `quote.splitPreview` equal to `{"method":"even","sharesMinor":[334,334,333]}`. The largest fractional remainders receive spare kobo first, with ties in request order. Use positive safe integers. Invalid splits including zero shares return HTTP 422 with code `INVALID_SPLIT`.

Use the quote currency and expiry. Recalculate on a new quote. Send no payer identities. This estimate creates no invitation, payment or inventory hold. Checkout still requires the full quoted amount from one payer.

The preview is saved with its quote and can be recovered with the existing authenticated reservation status after the quote is held. The preview contains only share amounts in payer order. The booking still uses its full quoted amount for checkout.

While a reservation is held, Haven may prepare a read-only invitation with `POST /api/v1/haven/sandbox/reservations/:id/share-invites`. Supply the existing reservation proof header and JSON with `position` (1-based) and `token` (43-character base64url generated from 32 random bytes). Reuse the same token on retry. Keep it separate from the reservation proof. Pomoe stores only its hash. One token is assigned per position until the hold closes.

Haven may resolve a token via `POST /api/v1/haven/sandbox/share-invites/lookup`. Both requests require the trusted service credential. Lookup returns only the assigned amount, currency, position and expiry. It stops when the hold closes and does not pay or extend the booking.

An organizer can replace one revoked invitation by posting a fresh token and
`replacesGeneration` to the existing share-invites endpoint. The original
invitation is generation 1. A successful replacement returns its generation
in the organizer response. Retry with the same token and predecessor
generation to recover a lost response while the replacement remains active.
Revoke a replacement by sending its `generation` with the payer position.
A revoke request that omits the generation applies to the original code.
