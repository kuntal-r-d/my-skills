/**
 * Subjects that are never a transaction: one-time codes, PINs, passwords,
 * verification and promotions. They are skipped on the subject alone, so
 * their bodies are never read.
 */

const GENERIC = /\b(otp|pin|t-?pin|password|passcode|verification|verify|offer|offers|discount|coupon|bonus|cashback|promo|promotion)\b/i;

/** A reason when the subject is a code, a security notice or a promotion; null otherwise. */
export function genericSkip(subject: string): string | null {
  if (GENERIC.test(subject)) return 'security code, verification or promotion';
  return null;
}
