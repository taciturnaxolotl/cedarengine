/**
 * Term codes, the way Colleague writes them.
 *
 * "2027SP" is the spring of the 2026-2027 academic year, which starts in
 * August. Guessing the current one wrong by a semester would send the
 * harvester after a booklist nobody has bought yet, so the boundaries are
 * spelled out rather than inferred from the calendar year alone.
 */

export function currentTerm(now = new Date()): string {
  const month = now.getMonth(); // 0-indexed
  const year = now.getFullYear();
  if (month >= 7) return `${year}FA`; // August onward
  if (month >= 4) return `${year}SU`; // May through July
  return `${year}SP`;
}

/** The term after this one: fall, then spring of the next year, then summer. */
export function nextTerm(term: string): string {
  const year = Number(term.slice(0, 4));
  if (term.endsWith("FA")) return `${year + 1}SP`;
  return term.endsWith("SP") ? `${year}SU` : `${year}FA`;
}

const SEASONS: Record<string, number> = { SP: 0, SU: 1, FA: 2 };

/** A term code as a sortable number, or null for a suffix we do not know. */
export function termOrder(code: string): number | null {
  const match = /^(\d{4})(SP|SU|FA)$/.exec(code);
  if (!match) return null;
  return Number(match[1]) * 10 + SEASONS[match[2]!]!;
}

/** Oldest term first, unknown codes before all of them. */
export const byTerm = (a: string, b: string): number => (termOrder(a) ?? -1) - (termOrder(b) ?? -1);

/** August starts the academic year, so "2026-2027" is right from then on. */
export function catalogYear(now = new Date()): string {
  const start = now.getMonth() >= 7 ? now.getFullYear() : now.getFullYear() - 1;
  return `${start}-${start + 1}`;
}
