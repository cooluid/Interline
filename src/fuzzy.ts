/** A path that contains the query's characters in order. */
export interface FuzzyMatch {
  path: string;
  score: number;
  /** Indexes in `path` of the characters that matched, in order. */
  positions: number[];
}

const BREAKS = "/\\_-. ";
const CONSECUTIVE = 5;

// Scratch space shared by every match, so ranking tens of thousands of paths allocates
// nothing per path. Grown when a longer path or query needs more.
let best = new Float64Array(1024);
let from = new Int32Array(1024);

/**
 * How much each character of `path` is worth matching, beyond the 1 every match gets,
 * written into `into` from `offset`.
 */
function fillBonuses(
  path: string,
  nameStart: number,
  into: Uint8Array,
  offset: number,
) {
  for (let index = 0; index < path.length; index++) {
    const char = path[index];
    const before = index > 0 ? path[index - 1] : "";
    let value = 0;
    if (index === nameStart) value = 8;
    else if (index === 0 || BREAKS.includes(before)) value = 6;
    else if (
      char !== char.toLowerCase() &&
      before === before.toLowerCase() &&
      before !== before.toUpperCase()
    )
      value = 5; // camelCase hump
    if (index >= nameStart) value += 2;
    into[offset + index] = value;
  }
}

/** A file list made ready for matching: lower-case copies and every character's bonus. */
interface Prepared {
  lower: string[];
  offsets: Int32Array;
  bonuses: Uint8Array;
}

function prepare(paths: string[]): Prepared {
  const lower = paths.map((path) => path.toLowerCase());
  const offsets = new Int32Array(paths.length + 1);
  for (let k = 0; k < paths.length; k++)
    offsets[k + 1] = offsets[k] + paths[k].length;
  const bonuses = new Uint8Array(offsets[paths.length]);
  paths.forEach((path, k) =>
    fillBonuses(path, path.lastIndexOf("/") + 1, bonuses, offsets[k]),
  );
  return { lower, offsets, bonuses };
}

/** Whether `wanted`'s characters all appear in `lower`, in order. */
function contains(lower: string, wanted: string) {
  let found = 0;
  for (let j = 0; j < lower.length && found < wanted.length; j++)
    if (lower[j] === wanted[found]) found++;
  return found === wanted.length;
}

/**
 * Scores a path already known to contain `wanted` (lower case, no spaces). Fills
 * `positions` with the matched characters when given.
 */
function score(
  wanted: string,
  path: string,
  lower: string,
  bonus: Uint8Array,
  offset: number,
  positions?: number[],
) {
  const n = path.length;
  const m = wanted.length;
  const nameStart = path.lastIndexOf("/") + 1;
  if (best.length < m * n) {
    best = new Float64Array(m * n * 2);
    from = new Int32Array(m * n * 2);
  }
  // best[i * n + j]: best score with wanted[i] matched at path[j]; from[] remembers the
  // position of wanted[i - 1] on that best route.
  best.fill(-Infinity, 0, m * n);
  for (let j = 0; j < n; j++)
    if (lower[j] === wanted[0]) best[j] = 1 + bonus[offset + j];
  for (let i = 1; i < m; i++) {
    let runningBest = -Infinity;
    let runningAt = -1;
    const row = i * n;
    const above = row - n;
    for (let j = 1; j < n; j++) {
      // Any earlier match of the previous letter, except the one just before, which
      // counts as a run below.
      if (j >= 2 && best[above + j - 2] > runningBest) {
        runningBest = best[above + j - 2];
        runningAt = j - 2;
      }
      if (lower[j] !== wanted[i]) continue;
      const run = best[above + j - 1] + CONSECUTIVE;
      const useRun = run >= runningBest;
      const previous = useRun ? run : runningBest;
      if (previous === -Infinity) continue;
      best[row + j] = previous + 1 + bonus[offset + j];
      from[row + j] = useRun ? j - 1 : runningAt;
    }
  }
  let total = -Infinity;
  let end = -1;
  const last = (m - 1) * n;
  for (let j = 0; j < n; j++)
    if (best[last + j] > total) {
      total = best[last + j];
      end = j;
    }
  if (end < 0) return -Infinity;
  if (positions) {
    for (let i = m - 1, j = end; i >= 0; j = from[i * n + j], i--)
      positions.push(j);
    positions.reverse();
  }
  // The first letter's position: follow the route back without recording it.
  let first = end;
  for (let i = m - 1; i > 0; i--) first = from[i * n + first];

  const name = lower.slice(nameStart);
  if (first >= nameStart) total += 10;
  if (name.startsWith(wanted)) total += 15;
  if (name === wanted || name.replace(/\.[^.]*$/, "") === wanted) total += 25;
  return total - n * 0.05;
}

const normalize = (query: string) => query.replace(/\s+/g, "").toLowerCase();

/**
 * Matches `query` against `path` the way VS Code's quick open does: letters in order,
 * case ignored, preferring the file name, the starts of words and runs of letters.
 */
export function fuzzyMatch(
  query: string,
  path: string,
): FuzzyMatch | undefined {
  const wanted = normalize(query);
  if (!wanted) return { path, score: 0, positions: [] };
  const lower = path.toLowerCase();
  if (!contains(lower, wanted)) return undefined;
  const bonuses = new Uint8Array(path.length);
  fillBonuses(path, path.lastIndexOf("/") + 1, bonuses, 0);
  const positions: number[] = [];
  const total = score(wanted, path, lower, bonuses, 0, positions);
  return total === -Infinity ? undefined : { path, score: total, positions };
}

/** File lists made ready once, rather than on every keystroke. */
const prepared = new WeakMap<string[], Prepared>();

/** Whether `a` ranks before `b`: higher score, then shorter, then earlier path. */
function before(a: { path: string; score: number }, b: typeof a) {
  return (
    a.score > b.score ||
    (a.score === b.score &&
      (a.path.length < b.path.length ||
        (a.path.length === b.path.length && a.path < b.path)))
  );
}

/** The best `limit` matches, best first; ties go to the shorter, then the earlier path. */
export function rank(query: string, paths: string[], limit: number) {
  const wanted = normalize(query);
  if (!wanted)
    return paths
      .slice(0, limit)
      .map((path) => ({ path, score: 0, positions: [] }));
  let ready = prepared.get(paths);
  if (!ready) {
    ready = prepare(paths);
    prepared.set(paths, ready);
  }
  const { lower, offsets, bonuses } = ready;
  // The best so far, best first; only these get their matched letters worked out.
  const top: { k: number; path: string; score: number }[] = [];
  for (let k = 0; k < paths.length; k++) {
    if (!contains(lower[k], wanted)) continue;
    const candidate = {
      k,
      path: paths[k],
      score: score(wanted, paths[k], lower[k], bonuses, offsets[k]),
    };
    if (candidate.score === -Infinity) continue;
    if (top.length === limit && !before(candidate, top[limit - 1])) continue;
    let at = top.length;
    while (at > 0 && before(candidate, top[at - 1])) at--;
    top.splice(at, 0, candidate);
    if (top.length > limit) top.pop();
  }
  return top.map(({ k, path, score: total }): FuzzyMatch => {
    const positions: number[] = [];
    score(wanted, path, lower[k], bonuses, offsets[k], positions);
    return { path, score: total, positions };
  });
}
