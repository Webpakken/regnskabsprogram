/** Danske CVR: 8 cifre. Returnerer kun cifre eller null hvis tomt/ugyldigt. */
export function normalizeCvrDigits(input: string): string | null {
  const digits = input.replace(/\D/g, '')
  if (digits.length === 0) return null
  return digits
}

export function isValidDkCvr(digits: string | null): boolean {
  if (!digits) return true
  return /^\d{8}$/.test(digits)
}

/** Kort fejltekst hvis brugeren har indtastet noget, men ikke præcis 8 cifre. */
export function cvrValidationHint(digits: string | null, hadInput: boolean): string | null {
  if (!hadInput) return null
  if (!digits) return null
  if (digits.length !== 8) return 'CVR skal være præcis 8 cifre (eller lad feltet være tomt).'
  return null
}

export function isPostgresUniqueViolation(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false
  if (err.code === '23505') return true
  return /duplicate key|unique constraint/i.test(err.message ?? '')
}

/** Fejltekst når CVR er påkrævet: tomt eller ikke præcis 8 cifre. */
export function requiredCvrHint(digits: string | null): string | null {
  if (!digits) return 'CVR er påkrævet.'
  if (!/^\d{8}$/.test(digits)) return 'CVR skal være præcis 8 cifre.'
  return null
}

/** Navne der tydeligvis er pladsholdere og ikke et rigtigt virksomhedsnavn. Holdes i sync med SQL-funktionen create_company_with_owner. */
const PLACEHOLDER_COMPANY_NAMES = new Set([
  'ingen',
  'test',
  'testing',
  'asdf',
  'xxx',
  'navn',
  'virksomhed',
  'firma',
  'n/a',
  'na',
  'none',
  '-',
])

/** Fejltekst hvis virksomhedsnavnet er tomt, for kort eller en pladsholder. */
export function companyNameHint(name: string): string | null {
  const trimmed = name.trim()
  if (trimmed.length < 2) return 'Skriv virksomhedens rigtige navn.'
  if (PLACEHOLDER_COMPANY_NAMES.has(trimmed.toLowerCase())) {
    return `"${trimmed}" er ikke et gyldigt virksomhedsnavn.`
  }
  return null
}
