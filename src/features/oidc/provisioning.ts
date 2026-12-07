import type { SQL } from 'bun'

/** Trusted admin entry point. Supply the subject from a verified account at the configured issuer. */
export async function provisionOperator(db: SQL, input: {
  issuer: string
  subject: string
  email: string
  staffName: string
  workspace: string
}) {
  const subject = input.subject.trim()
  const email = input.email.trim().toLowerCase()
  const staffName = input.staffName.trim()
  const workspace = input.workspace.trim()
  if (!subject || !staffName || !workspace || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new Error('Supply a verified Your ID account and names for the owner and workspace')

  return db.begin(async tx => {
    const [staff] = await tx<{ id: string }[]>`
      INSERT INTO staff (email, display_name)
      VALUES (${email}, ${staffName})
      ON CONFLICT (email) DO NOTHING RETURNING id`
    if (!staff) throw new Error('A Pomoe staff account already uses this email')
    const [operator] = await tx<{ id: string }[]>`
      INSERT INTO operator (display_name, approved)
      VALUES (${workspace}, true)
      RETURNING id`
    if (!operator) throw new Error('Could not create the workspace')
    const [link] = await tx<{ staff_id: string }[]>`
      INSERT INTO staff_oidc_link (iss, sub, staff_id, email)
      VALUES (${input.issuer}, ${subject}, ${staff.id}, ${email})
      ON CONFLICT (iss, sub) DO NOTHING RETURNING staff_id`
    if (!link) throw new Error('This Your ID account is already linked to Pomoe staff')
    await tx`INSERT INTO membership (operator_id, staff_id, role) VALUES (${operator.id}, ${staff.id}, 'owner')`
    await tx`INSERT INTO audit_event (operator_id, action, target_type, target_id)
      VALUES (${operator.id}, 'operator.provisioned', 'staff', ${staff.id})`
    return operator.id
  })
}
