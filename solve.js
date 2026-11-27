// Fast drop-in for makefun-diff 1.0.0.
//
// Returns exactly what makefun-diff 1.0.0's diffPatch returns for { old, new }:
// the same edit script (Myers greedy, deletion-preferred tie-break, no edge
// pruning) and the same patch text. Only the data structures are faster:
// lines are interned to small ints once (Uint32Array), the search keeps its
// furthest-x per (d, k) in Int32Array rows, and the script is rebuilt by
// backtracking those rows instead of linked-list path objects.
//
// No dependency, no I/O, no clock, deterministic.

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';
const CONTEXT = 3;

/** A line as the patch writes it: op, the line, a newline, "%" on its own line when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }

  // Tokenize + intern: one id per distinct line (newline included, except a
  // bare last line). Equality of ids is equality of lines.
  const lines = [];
  const ids = new Map();
  const intern = (s) => {
    let id = ids.get(s);
    if (id === undefined) {
      id = lines.length;
      ids.set(s, id);
      lines.push(s);
    }
    return id;
  };
  const tokenize = (text) => {
    const parts = text.split('\n');
    const last = parts.length - 1;
    const out = new Uint32Array(last + (parts[last] !== '' ? 1 : 0));
    for (let i = 0; i < last; i++) out[i] = intern(parts[i] + '\n');
    if (parts[last] !== '') out[last] = intern(parts[last]);
    return out;
  };
  const A = tokenize(input.old);
  const B = tokenize(input.new);
  const n = A.length;
  const m = B.length;

  // Common prefix, then common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const a = A.subarray(prefix, n - suffix);
  const b = B.subarray(prefix, m - suffix);
  const n2 = a.length;
  const m2 = b.length;

  // Edit runs of the middle: [{ kind, count }], in order.
  const mid = [];
  if (n2 === 0 && m2 === 0) {
    // nothing
  } else if (n2 === 0) {
    mid.push({ kind: INSERT, count: m2 });
  } else if (m2 === 0) {
    mid.push({ kind: DELETE, count: n2 });
  } else {
    myers(a, b, n2, m2, mid);
  }

  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const lastRun = runs[runs.length - 1];
    if (lastRun !== undefined && lastRun.kind === kind) lastRun.count += count;
    else runs.push({ kind, count });
  };
  pushRun(KEEP, prefix);
  for (const r of mid) pushRun(r.kind, r.count);
  pushRun(KEEP, suffix);

  // Change runs: each a stretch of deletions/insertions between kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // Hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const lastH = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (lastH.o + lastH.dels));
    const oldEnd = lastH.o + lastH.dels + after;
    const newEnd = lastH.p + lastH.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, lines[A[at]]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, lines[A[c.o + i]]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, lines[B[c.p + i]]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, lines[A[at]]));
  }
  return out.join('');
}

/**
 * Myers greedy search on interned line ids, exactly makefun-diff's rule:
 * for d = 0, 1, ... and each diagonal k = x - y from -d to d in steps of 2,
 * the furthest x a d-edit path reaches on k is one old line past the
 * furthest (d-1)-point on k-1 (a deletion) or one new line past the furthest
 * (d-1)-point on k+1 (an insertion), whichever lies further into the old
 * text, the deletion when both reach the same point; a move past either
 * text's end is no candidate; no edge diagonal is pruned; from that point
 * the path follows every run of equal lines as far as it goes. The first
 * path to reach both ends is the script.
 *
 * Appends the middle's runs (in order) to `mid`.
 */
function myers(a, b, n2, m2, mid) {
  // Vs[d] is the furthest x (old lines consumed) per diagonal k, index k + d; -1 unreachable.
  // One Int32Array per depth, kept whole for the backtrack. No fill: every
  // even index (k + d) is written below, either the furthest x or -1; odd
  // indices are never read (a diagonal k at depth d has k + d even).
  const Vs = [];
  // d = 0: the initial snake from (0, 0).
  let x0 = 0;
  while (x0 < n2 && x0 < m2 && a[x0] === b[x0]) x0++;
  const v0 = new Int32Array(1);
  v0[0] = x0;
  Vs.push(v0);
  if (x0 >= n2 && x0 >= m2) return; // middle fully common (only when a side was empty after trim)

  let D = -1;
  let K = 0;
  outer: for (let d = 1; d <= n2 + m2; d++) {
    const Vd = new Int32Array(2 * d + 1);
    const Vp = Vs[d - 1];
    for (let k = -d; k <= d; k += 2) {
      let x = -1;
      // Deletion candidate: from diagonal k-1 at depth d-1, one old line further.
      if (k > -d) {
        const px = Vp[k - 1 + (d - 1)];
        if (px >= 0 && px < n2) x = px + 1;
      }
      // Insertion candidate: from diagonal k+1 at depth d-1, same x, one new line further.
      if (k < d) {
        const qx = Vp[k + 1 + (d - 1)];
        if (qx >= 0 && qx - (k + 1) < m2 && qx > x) x = qx;
      }
      if (x < 0) {
        Vd[k + d] = -1;
        continue;
      }
      // Snake: follow every run of equal lines as far as it goes.
      let y = x - k;
      while (x < n2 && y < m2 && a[x] === b[y]) {
        x++;
        y++;
      }
      Vd[k + d] = x;
      if (x >= n2 && y >= m2) {
        D = d;
        K = k;
        Vs.push(Vd);
        break outer;
      }
    }
    Vs.push(Vd);
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack from (D, K): recompute each step's choice from Vs, exactly as
  // the forward search chose it; the snake length is arithmetic, not a walk.
  const rev = [];
  let x = n2;
  let k = K;
  for (let d = D; d >= 1; d--) {
    const Vp = Vs[d - 1];
    let delValid = false;
    let insValid = false;
    let delX = -1;
    let insX = -1;
    if (k > -d) {
      const px = Vp[k - 1 + (d - 1)];
      if (px >= 0 && px < n2) {
        delValid = true;
        delX = px + 1;
      }
    }
    if (k < d) {
      const qx = Vp[k + 1 + (d - 1)];
      if (qx >= 0 && qx - (k + 1) < m2) {
        insValid = true;
        insX = qx;
      }
    }
    const isDel = delValid && (!insValid || delX >= insX);
    const xAfterEdit = isDel ? delX : insX;
    const snake = x - xAfterEdit;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    if (isDel) {
      rev.push({ kind: DELETE, count: 1 });
      x = Vp[k - 1 + (d - 1)];
      k = k - 1;
    } else {
      rev.push({ kind: INSERT, count: 1 });
      x = Vp[k + 1 + (d - 1)];
      k = k + 1;
    }
  }
  // d = 0: the initial snake from (0, 0) to (x, x).
  if (x > 0) rev.push({ kind: KEEP, count: x });

  // Reverse into order, merging adjacent runs of one kind.
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const lastRun = mid[mid.length - 1];
    if (lastRun !== undefined && lastRun.kind === r.kind) lastRun.count += r.count;
    else mid.push({ kind: r.kind, count: r.count });
  }
}
