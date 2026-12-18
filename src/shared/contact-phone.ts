/** Validate displayed phone numbers before producing the digits Hub expects. */
export function parseContactPhone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const phone = value.trim();
  if (!/^\+?[0-9]+(?:[ -]+[0-9]+)*$/.test(phone)) return null;
  const digits = phone.replace(/[^0-9]/g, '');
  return digits.length >= 7 && digits.length <= 15 ? digits : null;
}
