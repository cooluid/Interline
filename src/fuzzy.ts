/** A path that contains the query's characters in order. */
export interface FuzzyMatch {
  path: string;
  score: number;
  /** Indexes in `path` of the characters that matched, in order. */
  positions: number[];
}

const BREAKS = "/\\_-. ";
const CONSECUTIVE = 5;

/** How much a character at `index` is worth matching, beyond the 1 every match gets. */
function bonuses(path: string, nameStart: number) {
  const result: number[] = [];
  for (let index = 0; index < path.length; index++) {
    const char = path[index];
    const before = path[index - 1] ?? "";
    let bonus = 0;
    if (index === nameStart) bonus = 8;
    else if (index === 0 || BREAKS.includes(before)) bonus = 6;
    else if (
      char !== char.toLowerCase() &&
      before === before.toLowerCase() &&
      before !== before.toUpperCase()
    )
      bonus = 5; // camelCase hump
    if (index >= nameStart) bonus += 2;
    result.push(bonus);
  }
  return result;
}

/**
 * Matches `query` against `path` the way VS Code's quick open does: letters in order,
 * case ignored, preferring the file name, the starts of words and runs of letters.
 */
export function fuzzyMatch(
  query: string,
  path: string,
): FuzzyMatch | undefined {
  const wanted = query.replace(/\s+/g, "").toLowerCase();
  if (!wanted) return { path, score: 0, positions: [] };
  const lower = path.toLowerCase();
  let found = 0;
  for (let j = 0; j < lower.length && found < wanted.length; j++)
    if (lower[j] === wanted[found]) found++;
  if (found < wanted.length) return undefined;

  const n = path.length;
  const m = wanted.length;
  const nameStart = path.lastIndexOf("/") + 1;
  const bonus = bonuses(path, nameStart);
  // best[i * n + j]: best score with wanted[i] matched at path[j]; from[] remembers the
  // position of wanted[i - 1] on that best route.
  const best = new Float64Array(m * n).fill(-Infinity);
  const from = new Int32Array(m * n).fill(-1);
  for (let j = 0; j < n; j++)
    if (lower[j] === wanted[0]) best[j] = 1 + bonus[j];
  for (let i = 1; i < m; i++) {
    let runningBest = -Infinity;
    let runningAt = -1;
    for (let j = 1; j < n; j++) {
      // Any earlier match of the previous letter, except the one just before, which
      // counts as a run below.
      if (j >= 2 && best[(i - 1) * n + j - 2] > runningBest) {
        runningBest = best[(i - 1) * n + j - 2];
        runningAt = j - 2;
      }
      if (lower[j] !== wanted[i]) continue;
      const run = best[(i - 1) * n + j - 1] + CONSECUTIVE;
      const [previous, at] =
        run >= runningBest ? [run, j - 1] : [runningBest, runningAt];
      if (previous === -Infinity) continue;
      best[i * n + j] = previous + 1 + bonus[j];
      from[i * n + j] = at;
    }
  }
  let score = -Infinity;
  let end = -1;
  for (let j = 0; j < n; j++)
    if (best[(m - 1) * n + j] > score) {
      score = best[(m - 1) * n + j];
      end = j;
    }
  if (end < 0) return undefined;
  const positions: number[] = [];
  for (let i = m - 1, j = end; i >= 0; j = from[i * n + j], i--)
    positions.unshift(j);

  const name = lower.slice(nameStart);
  const stem = name.replace(/\.[^.]*$/, "");
  if (positions[0] >= nameStart) score += 10;
  if (name.startsWith(wanted)) score += 15;
  if (stem === wanted || name === wanted) score += 25;
  score -= n * 0.05;
  return { path, score, positions };
}

/** The best `limit` matches, best first; ties go to the shorter, then the earlier path. */
export function rank(query: string, paths: string[], limit: number) {
  const matches: FuzzyMatch[] = [];
  for (const path of paths) {
    const match = fuzzyMatch(query, path);
    if (match) matches.push(match);
  }
  matches.sort(
    (a, b) =>
      b.score - a.score ||
      a.path.length - b.path.length ||
      a.path.localeCompare(b.path),
  );
  return matches.slice(0, limit);
}
