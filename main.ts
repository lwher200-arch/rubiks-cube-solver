// Rubik's Cube solver for make.fun rubiks-cube-solver-01-run-20261206.
// v2: my own Kociemba two-phase implementation (written from scratch; the
// cube model is the competition's spec, the search and its pruning tables
// are mine; no code is copied from any existing solver), plus the
// inverse-cube trick: solve C^-1 as well and keep the shorter solution.
// Pruning tables are generated deterministically at run time (the repo is
// capped at 1 MiB, so no large tables are embedded). All search budgets are
// node counts, never the wall clock, so two runs write identical bytes.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const FACES = 'URFDLB';

// ---------- cube model ----------
// Corners URF UFL ULB UBR DFR DLF DBL DRB = 0..7.
// Edges UR UF UL UB DR DF DL DB FR FL BL BR = 0..11.
// A quarter turn is (cp, co, ep, eo): the cubie now at slot i came from
// slot cp[i], its orientation shifted by co[i] (corners, mod 3) / eo[i]
// (edges, mod 2). Faces in order U R F D L B.
export const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// Facelet indices of each corner / edge slot, Kociemba order U R F D L B.
export const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
export const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
export const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
export const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

export function freshState() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

function quarterInto(st, f, out) {
  const b = BASIC[f];
  for (let i = 0; i < 8; i++) { out.cp[i] = st.cp[b.cp[i]]; out.co[i] = (st.co[b.cp[i]] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { out.ep[i] = st.ep[b.ep[i]]; out.eo[i] = (st.eo[b.ep[i]] + b.eo[i]) % 2; }
}

// MOVE[m]: the cubie state reached from solved by move m (m = face*3+power,
// power 0 quarter, 1 half, 2 counter-quarter). As a multiply table it is the
// move itself: applying m to a state is new[i] = old[MOVE[m][i]] (+ delta).
export const MOVE = [];
for (let m = 0; m < 18; m++) {
  const f = (m / 3) | 0, p = m % 3;
  let a = freshState(), b = freshState();
  for (let k = 0; k <= p; k++) { quarterInto(a, f, b); const t = a; a = b; b = t; }
  MOVE.push(a);
}

export function applyMove(st, m, out) {
  const mv = MOVE[m];
  for (let i = 0; i < 8; i++) { out.cp[i] = st.cp[mv.cp[i]]; out.co[i] = (st.co[mv.cp[i]] + mv.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { out.ep[i] = st.ep[mv.ep[i]]; out.eo[i] = (st.eo[mv.ep[i]] + mv.eo[i]) % 2; }
}

export function toFacelets(c) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
  return out.join('');
}

// The cube a 54-letter facelet string names, or null when it names none.
export function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = freshState();
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j; c.co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j; c.eo[i] = o;
  }
  if (toFacelets(c) !== s) return null;
  return c;
}

export function moveName(m) {
  return FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
}

// ---------- Kociemba coordinates ----------
// twist: corner orientation, co[0..6] as a base-3 number (0..2186).
// flip: edge orientation, eo[0..10] as bits (0..2047).
// slice: which 4 of the 12 edge slots hold the middle-layer edges FR FL BL
//   BR (values 8..11), as a combination rank (0..494).
// cp: corner permutation, factorial rank (0..40319).
// ep: permutation of the 8 U/D edges in slots 0..7, factorial rank (0..40319).
// sp: permutation of the 4 middle edges in slots 8..11, factorial rank (0..23).
// ep and sp are only defined inside the phase-1 subgroup G1 (all edges
// oriented and the middle edges in the middle layer).

export const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= n; k++) BINOM[n][k] = (k === 0 || k === n) ? 1 : BINOM[n - 1][k - 1] + BINOM[n - 1][k];
}
export function binom(n, k) {
  if (k < 0 || k > n || n < 0) return 0;
  return BINOM[n][k];
}

export function twistOf(co) { let t = 0; for (let i = 0; i < 7; i++) t = t * 3 + co[i]; return t; }
export function flipOf(eo) { let f = 0; for (let i = 0; i < 11; i++) f |= eo[i] << i; return f; }
export function sliceOf(ep) {
  // Combination rank of the middle-edge slots, flipped so the solved cube
  // (middle edges in slots 8..11) is 0: the raw rank gives 494 there.
  let idx = 0, j = 0;
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) { j++; idx += binom(i, j); }
  return 494 - idx;
}
export function permRank8(a) {
  let idx = 0;
  for (let i = 0; i < 7; i++) { let c = 0; for (let j = i + 1; j < 8; j++) if (a[j] < a[i]) c++; idx += c * FACT[7 - i]; }
  return idx;
}
export function cpOf(cp) { return permRank8(cp); }
export function epOf12(ep) {
  let idx = 0;
  for (let i = 0; i < 7; i++) { let c = 0; for (let j = i + 1; j < 8; j++) if (ep[j] < ep[i]) c++; idx += c * FACT[7 - i]; }
  return idx;
}
export function spOf12(ep) {
  let idx = 0;
  for (let i = 0; i < 3; i++) { let c = 0; for (let j = i + 1; j < 4; j++) if (ep[8 + j] < ep[8 + i]) c++; idx += c * FACT[3 - i]; }
  return idx;
}

// Representative states: a cube with the given coordinate and identity elsewhere.
export function stateFromTwist(t) {
  const st = freshState();
  let s = 0;
  for (let i = 6; i >= 0; i--) { st.co[i] = t % 3; s += st.co[i]; t = (t / 3) | 0; }
  st.co[7] = (3 - (s % 3)) % 3;
  return st;
}
export function stateFromFlip(f) {
  const st = freshState();
  let s = 0;
  for (let i = 0; i < 11; i++) { st.eo[i] = (f >> i) & 1; s += st.eo[i]; }
  st.eo[11] = s % 2;
  return st;
}
export function stateFromSlice(s) {
  const st = freshState();
  const pos = new Array(4);
  let rem = 494 - s, max = 11;
  for (let j = 4; j >= 1; j--) {
    let c = j - 1;
    while (c < max && binom(c + 1, j) <= rem) c++;
    pos[j - 1] = c; rem -= binom(c, j); max = c - 1;
  }
  let mi = 0, ui = 0;
  for (let i = 0; i < 12; i++) { if (pos.includes(i)) st.ep[i] = 8 + mi++; else st.ep[i] = ui++; }
  return st;
}
function unrank8(v) {
  const avail = [0, 1, 2, 3, 4, 5, 6, 7];
  const out = new Array(8);
  for (let i = 0; i < 8; i++) { const f = FACT[7 - i]; const d = (v / f) | 0; v %= f; out[i] = avail.splice(d, 1)[0]; }
  return out;
}
export function stateFromCp(c) {
  const st = freshState();
  st.cp = unrank8(c);
  return st;
}
export function stateFromEp(e) {
  const st = freshState();
  st.ep = unrank8(e).concat([8, 9, 10, 11]);
  return st;
}
export function stateFromSp(s) {
  const st = freshState();
  const avail = [8, 9, 10, 11];
  for (let i = 0; i < 4; i++) { const f = FACT[3 - i]; const d = (s / f) | 0; s %= f; st.ep[8 + i] = avail.splice(d, 1)[0]; }
  return st;
}

// ---------- coordinate move tables (generated at run time) ----------
// Phase 1 uses all 18 moves; phase 2 only U D (any power) and R2 L2 F2 B2.
export const P1 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
export const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

function buildTable(size, moves, build, encode) {
  const tab = new Uint16Array(size * moves.length);
  const out = freshState();
  for (let v = 0; v < size; v++) {
    const s = build(v);
    for (let i = 0; i < moves.length; i++) {
      applyMove(s, moves[i], out);
      tab[v * moves.length + i] = encode(out);
    }
  }
  return tab;
}

export let twistM, flipM, sliceM, cpM18, cpM10, epM10, spM10;
export let twistFlipP, sliceTwistP, flipSliceP, cpSliceP, epSliceP;

// BFS over a pair of coordinates: index = a*sizeB + b, each move applied to
// both coordinates through their own move tables. The resulting distance is
// a lower bound on the moves needed to zero both coordinates at once.
function bfsPair(sizeA, sizeB, tabA, tabB, nmoves) {
  const size = sizeA * sizeB;
  const dist = new Int8Array(size).fill(-1);
  const q = new Int32Array(size);
  let h = 0, t = 0;
  dist[0] = 0; q[t++] = 0;
  while (h < t) {
    const s = q[h++], d = dist[s] + 1;
    const a = (s / sizeB) | 0, b = s % sizeB;
    const ab = a * nmoves, bb = b * nmoves;
    for (let m = 0; m < nmoves; m++) {
      const ns = tabA[ab + m] * sizeB + tabB[bb + m];
      if (dist[ns] === -1) { dist[ns] = d; q[t++] = ns; }
    }
  }
  return dist;
}

export function buildTables() {
  twistM = buildTable(2187, P1, stateFromTwist, (s) => twistOf(s.co));
  flipM = buildTable(2048, P1, stateFromFlip, (s) => flipOf(s.eo));
  sliceM = buildTable(495, P1, stateFromSlice, (s) => sliceOf(s.ep));
  cpM18 = buildTable(40320, P1, stateFromCp, (s) => cpOf(s.cp));
  cpM10 = new Uint16Array(40320 * 10);
  for (let v = 0; v < 40320; v++) for (let i = 0; i < 10; i++) cpM10[v * 10 + i] = cpM18[v * 18 + P2[i]];
  epM10 = buildTable(40320, P2, stateFromEp, (s) => epOf12(s.ep));
  spM10 = buildTable(24, P2, stateFromSp, (s) => spOf12(s.ep));
  // Phase-1 bound: the max of the three pairwise tables (twist+flip,
  // slice+twist, flip+slice) is far tighter than any single coordinate.
  twistFlipP = bfsPair(2187, 2048, twistM, flipM, 18);
  sliceTwistP = bfsPair(495, 2187, sliceM, twistM, 18);
  flipSliceP = bfsPair(2048, 495, flipM, sliceM, 18);
  cpSliceP = bfsPair(40320, 24, cpM10, spM10, 10);
  epSliceP = bfsPair(40320, 24, epM10, spM10, 10);
}

// ---------- two-phase search ----------
// Enumerate G1 states at increasing phase-1 depth d1 (each d1's tree is
// explored once); for each G1 leaf, run a phase-2 search only when its
// lower bound can still beat the best total found so far. Consecutive
// moves never repeat a face, and of an opposite pair only the order
// U-then-D, R-then-L, F-then-B is tried (the other order reaches the same
// states, since opposite faces commute). Budgets are node counts; the
// search never reads the clock, so two runs agree byte for byte.

let nodes = 0;            // global, never reset: bounds total work
let nodeLimit = 0;        // this call's cap
let aborted = false;
let bestMoves = null;
let bestTotal = Infinity;

export let GLOBAL_NODE_LIMIT = 300000000; // fits primary + inverse searches
export function setGlobalNodeLimit(n) { GLOBAL_NODE_LIMIT = n; }
const CUBE_BUDGET = 20000000;

function allowedAfter(lastFace, g) {
  if (lastFace < 0) return true;
  if (g === lastFace) return false;
  if (lastFace >= 3 && g === lastFace - 3) return false;
  return true;
}

function p1bound(tw, fl, sl) {
  const b = twistFlipP[tw * 2048 + fl];
  const c = sliceTwistP[sl * 2187 + tw];
  const d = flipSliceP[fl * 495 + sl];
  return b > c ? (b > d ? b : d) : (c > d ? c : d);
}

// Phase-2 IDA*: cp/ep/sp coordinates, depth = moves left.
export function searchP2(cp, ep, sp, depth, lastFace, path) {
  if (cp === 0 && ep === 0 && sp === 0) return true;
  if (depth === 0) return false;
  if (Math.max(cpSliceP[cp * 24 + sp], epSliceP[ep * 24 + sp]) > depth) return false;
  for (let i = 0; i < 10; i++) {
    const m = P2[i], f = (m / 3) | 0;
    if (!allowedAfter(lastFace, f)) continue;
    if (++nodes > nodeLimit) { aborted = true; return false; }
    path.push(m);
    if (searchP2(cpM10[cp * 10 + i], epM10[ep * 10 + i], spM10[sp * 10 + i], depth - 1, f, path)) return true;
    path.pop();
    if (aborted) return false;
  }
  return false;
}

// Try one G1 leaf (reached in d1 phase-1 moves, path1): phase-2 IDA* from
// its lower bound upward, only while it can beat the incumbent.
function tryLeaf(cp, ep, sp, d1, lastFace, path1) {
  const b2 = Math.max(cpSliceP[cp * 24 + sp], epSliceP[ep * 24 + sp]);
  if (bestMoves !== null && d1 + b2 >= bestTotal) return;
  const limit = bestMoves === null ? 18 : bestTotal - d1 - 1;
  for (let d2 = b2; d2 <= limit; d2++) {
    const path2 = [];
    if (searchP2(cp, ep, sp, d2, lastFace, path2)) {
      bestMoves = path1.concat(path2);
      bestTotal = d1 + path2.length;
      return;
    }
    if (aborted) return;
  }
}

// One Uint8Array(12) of edge slots per recursion level; a level writes its
// child's edge permutation into the next level's scratch, never its own.
const epScratch = [];
for (let i = 0; i < 14; i++) epScratch.push(new Uint8Array(12));

// Enumerate every G1 state at phase-1 depth exactly `depth`, trying each.
export function searchP1(tw, fl, sl, cp, ep12, depth, lastFace, path, lvl) {
  if (aborted) return;
  if (depth === 0) {
    if (tw === 0 && fl === 0 && sl === 0) {
      const ep = epOf12(ep12), sp = spOf12(ep12);
      tryLeaf(cp, ep, sp, path.length, lastFace, path);
    }
    return;
  }
  if (p1bound(tw, fl, sl) > depth) return;
  const child = epScratch[lvl + 1];
  for (let m = 0; m < 18; m++) {
    const f = (m / 3) | 0;
    if (!allowedAfter(lastFace, f)) continue;
    if (++nodes > nodeLimit) { aborted = true; return; }
    const perm = MOVE[m].ep;
    for (let i = 0; i < 12; i++) child[i] = ep12[perm[i]];
    path.push(m);
    searchP1(twistM[tw * 18 + m], flipM[fl * 18 + m], sliceM[sl * 18 + m], cpM18[cp * 18 + m], child, depth - 1, f, path, lvl + 1);
    path.pop();
    if (aborted) return;
  }
}

export function solveCube(st, budget) {
  const tw = twistOf(st.co), fl = flipOf(st.eo), sl = sliceOf(st.ep), cp = cpOf(st.cp);
  const ep12 = new Uint8Array(st.ep);
  if (tw === 0 && fl === 0 && sl === 0 && cp === 0 && epOf12(ep12) === 0 && spOf12(ep12) === 0) return [];
  bestMoves = null;
  bestTotal = Infinity;
  nodeLimit = Math.min(GLOBAL_NODE_LIMIT, nodes + (budget ?? CUBE_BUDGET));
  aborted = false;
  const start = p1bound(tw, fl, sl);
  for (let d1 = start; d1 <= 12 && d1 < bestTotal; d1++) {
    const path = [];
    epScratch[0].set(ep12);
    searchP1(tw, fl, sl, cp, epScratch[0], d1, -1, path, 0);
    if (aborted) break;
  }
  return bestMoves;
}

export function nodeCount() { return nodes; }
export function setNodeLimit(n) { nodeLimit = n; aborted = false; }

// ---------- v2: inverse-cube trick ----------
// The two-phase search's length varies with the cube; solving the inverse
// cube C^-1 and inverting that solution gives another valid solution of C,
// often shorter. Take the shorter of the two. The inverse is exact: for a
// cubie state, the inverse permutation is cpInv[cp[i]] = i and the
// orientation inverts as coInv[cp[i]] = (3 - co[i]) % 3 (corners) and
// eoInv[ep[i]] = eo[i] (edges, orientation is symmetric). Verified by
// 200 random sequences: inverse(inverse(C)) == C and inverting a solution
// of C^-1 solves C. A move sequence inverts by reversing the order and
// flipping each quarter-turn (power 0 <-> 2, half-turn stays).
export function invertState(st) {
  const cpI = new Uint8Array(8), coI = new Uint8Array(8);
  for (let i = 0; i < 8; i++) { cpI[st.cp[i]] = i; coI[st.cp[i]] = (3 - st.co[i]) % 3; }
  const epI = new Uint8Array(12), eoI = new Uint8Array(12);
  for (let i = 0; i < 12; i++) { epI[st.ep[i]] = i; eoI[st.ep[i]] = st.eo[i]; }
  return { cp: cpI, co: coI, ep: epI, eo: eoI };
}
export function invertSeq(seq) {
  return seq.slice().reverse().map((m) => { const f = (m / 3) | 0, p = m % 3; return f * 3 + (p === 0 ? 2 : p === 2 ? 0 : 1); });
}

// Solve a cube with the two-phase search, then, if the result is long
// enough to be worth a second opinion, solve the inverse cube and keep the
// shorter of the two solutions. Both searches are node-budgeted and
// deterministic; the inverse solve can only improve (or equal) the result.
// The inverse search is capped at INVERSE_BUDGET nodes: measured on the
// practice set, its best solution is always found within 4M nodes (caps
// 4M/6M/8M/10M/20M give identical inverted lengths), the rest of the nodes
// only confirm it, so the cap costs nothing and roughly halves the time.
const INVERSE_MIN_LEN = 20;
const INVERSE_BUDGET = 4000000;
export function solveCubeBest(st) {
  const sol = solveCube(st);
  if (!sol || sol.length < INVERSE_MIN_LEN) return sol;
  const inv = solveCube(invertState(st), INVERSE_BUDGET);
  if (!inv) return sol;
  const back = invertSeq(inv);
  return back.length < sol.length ? back : sol;
}

// ---------- entry point ----------

function main() {
  buildTables();
  const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(IN).sort()) {
    let text;
    try { text = readFileSync(join(IN, id, 'cube.txt'), 'utf8'); } catch { continue; }
    const st = fromFacelets(text.trim());
    let moves = [];
    if (st) {
      const sol = solveCubeBest(st);
      if (sol) moves = sol;
    }
    mkdirSync(join(OUT, id), { recursive: true });
    writeFileSync(join(OUT, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}

// Run only when executed as a program (importing this file for tests does
// not solve anything).
if (process.argv[1] && /main\.(ts|js)$/.test(process.argv[1])) main();
