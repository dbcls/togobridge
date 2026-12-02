/**
 * Plan IDs (p20261202-012244-a1b2c3) carry the time and random hex, so a
 * digit sentinel such as '2244' can occur in one by chance. Leak checks
 * look at model text with plan IDs removed.
 */
export function withoutPlanIds(text: string): string {
  return text.replace(/p\d{8}-\d{6}-[0-9a-f]{6}/g, '<plan>');
}
