/**
 * Choose which OHLCV source to keep for a symbol.
 *
 * Ranking (best first):
 *   1. has enough bars for the requested window (>= minBars)
 *   2. most recent last bar date — a source that stops a day early must not win just
 *      because it returns a longer fixed-size history (stockanalysis returns ~50 rows
 *      regardless of the window, while the DSE day-end feed returns exactly the window)
 *   3. most bars
 *   4. registry order (earlier candidate wins ties)
 */
export interface OhlcvCandidate<R extends { date: string }> {
  rows: R[];
  source: string;
}

export function lastBarDate(rows: { date: string }[]): string {
  let max = '';
  for (const r of rows) {
    const d = String(r.date ?? '').slice(0, 10);
    if (d > max) max = d;
  }
  return max;
}

function isBetter<R extends { date: string }>(a: OhlcvCandidate<R>, b: OhlcvCandidate<R>, minBars: number): boolean {
  const enoughA = a.rows.length >= minBars;
  const enoughB = b.rows.length >= minBars;
  if (enoughA !== enoughB) return enoughA;
  const la = lastBarDate(a.rows);
  const lb = lastBarDate(b.rows);
  if (la !== lb) return la > lb;
  return a.rows.length > b.rows.length;
}

export function pickBestOhlcvCandidate<R extends { date: string }>(
  candidates: OhlcvCandidate<R>[],
  minBars: number,
): OhlcvCandidate<R> | null {
  let best: OhlcvCandidate<R> | null = null;
  for (const c of candidates) {
    if (!c.rows.length) continue;
    if (best === null || isBetter(c, best, minBars)) best = c;
  }
  return best;
}
