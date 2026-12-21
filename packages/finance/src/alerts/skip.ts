/**
 * Subjects that are never a transaction: one-time codes, PINs, passwords,
 * verification and promotions. They are skipped on the subject alone, so
 * their bodies are never read.
 */

// The same in Bengali (OTP, PIN, password, verification), for senders that write subjects in Bengali.
// Word boundaries do not work on Bengali letters, so these are plain substrings; the "ya" with a
// nukta is written either as one code point or as two, so both are accepted.
const GENERIC_BN = /ওটিপি|পিন নম্বর|পাসও(?:\u09df|\u09af\u09bc)ার্ড|যাচাই/;

const GENERIC = /\b(otp|pin|t-?pin|password|passcode|verification|verify|offer|offers|discount|coupon|bonus|cashback|promo|promotion)\b/i;

/** A reason when the subject is a code, a security notice or a promotion; null otherwise. */
export function genericSkip(subject: string): string | null {
  if (GENERIC.test(subject) || GENERIC_BN.test(subject)) return 'security code, verification or promotion';
  return null;
}
