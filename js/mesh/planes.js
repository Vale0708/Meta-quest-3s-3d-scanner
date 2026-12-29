// Finds the large flat surfaces (floor, ceiling, walls, roof slopes, table tops) in a room
// scan: greedy RANSAC over the triangles, refined by least squares, bounded by the convex
// hull of the largest connected patch. World space: meters, Y up.
import { fitPlane } from '../measure.js';
import { mulberry32 } from '../sim/synth.js';

const CELL = 0.1; // m, raster for the connected patch

/**
 * @param {{positions: Float32Array, indices: Uint32Array}} mesh
 * @param {{minArea?: number, dist?: number, angle?: number, max?: number}} [o]
 * @returns {{kind: string, name: string, normal: number[], centroid: number[], area: number,
 *   tilt: number, rms: number, polygon: number[][]}[]}  tilt: angle to the horizontal in degrees
 */
export function detectPlanes(mesh, o = {}) {
  const minArea = o.minArea ?? 0.5, dist = o.dist ?? 0.04, cosA = Math.cos((o.angle ?? 20) * Math.PI / 180);
  const p = mesh.positions, idx = mesh.indices, nt = idx.length / 3;
  const C = new Float32Array(nt * 3), N = new Float32Array(nt * 3), A = new Float32Array(nt);
  let total = 0;
  for (let t = 0; t < nt; t++) {
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, l = Math.hypot(nx, ny, nz) || 1;
    N[t * 3] = nx / l; N[t * 3 + 1] = ny / l; N[t * 3 + 2] = nz / l;
    for (let k = 0; k < 3; k++) C[t * 3 + k] = (p[a + k] + p[b + k] + p[c + k]) / 3;
    A[t] = l / 2; total += A[t];
  }
  let free = Array.from({ length: nt }, (_, t) => t);
  const rnd = mulberry32(7);
  const found = [];
  const max = o.max ?? 24;
  for (let round = 0, misses = 0; round < 60 && found.length < max && misses < 6 && free.length > 50; round++) {
    // hypotheses are scored on a random sample
    const sample = free.length > 3000 ? Array.from({ length: 3000 }, () => free[Math.floor(rnd() * free.length)]) : free;
    let best = null, bestS = 0;
    for (let h = 0; h < 150; h++) {
      const t = free[Math.floor(rnd() * free.length)] * 3;
      const n = [N[t], N[t + 1], N[t + 2]], d = n[0] * C[t] + n[1] * C[t + 1] + n[2] * C[t + 2];
      let s = 0;
      for (const q of sample) if (fits(q, n, d)) s += A[q];
      if (s > bestS) { bestS = s; best = { n, d }; }
    }
    if (!best) break;
    let { n, d } = best, inl = [];
    let fit = null;
    for (let it = 0; it < 3; it++) {
      inl = free.filter((q) => fits(q, n, d));
      if (inl.length < 20) break;
      const step = Math.max(1, Math.floor(inl.length / 4000));
      const pts = [];
      for (let i = 0; i < inl.length; i += step) pts.push([C[inl[i] * 3], C[inl[i] * 3 + 1], C[inl[i] * 3 + 2]]);
      fit = fitPlane(pts);
      const sgn = fit.normal[0] * n[0] + fit.normal[1] * n[1] + fit.normal[2] * n[2] < 0 ? -1 : 1;
      n = fit.normal.map((v) => v * sgn);
      d = n[0] * fit.centroid[0] + n[1] * fit.centroid[1] + n[2] * fit.centroid[2];
    }
    if (!fit || inl.length < 20) { misses++; continue; }
    const patch = largestPatch(inl, fit);
    const area = patch.reduce((s, q) => s + A[q], 0);
    const used = new Set(patch);
    free = free.filter((q) => !used.has(q));
    if (area < minArea) { misses++; continue; }
    const uv = patch.map((q) => proj(q, fit));
    // u × v = fit.normal; seen from the side the normal points to, the outline runs counter-clockwise
    const flipped = n[0] * fit.normal[0] + n[1] * fit.normal[1] + n[2] * fit.normal[2] < 0;
    const outline = flipped ? hull(uv).reverse() : hull(uv);
    const polygon = outline.map(([u, v]) => [0, 1, 2].map((k) => fit.centroid[k] + u * fit.u[k] + v * fit.v[k]));
    found.push({ normal: n, centroid: fit.centroid, area, rms: fit.rms, tilt: Math.acos(Math.min(1, Math.abs(n[1]))) * 180 / Math.PI, polygon });
  }
  return label(found);

  function fits(q, n, d) {
    const i = q * 3;
    return N[i] * n[0] + N[i + 1] * n[1] + N[i + 2] * n[2] > cosA &&
      Math.abs(C[i] * n[0] + C[i + 1] * n[1] + C[i + 2] * n[2] - d) < dist;
  }
  function proj(q, f) {
    const x = C[q * 3] - f.centroid[0], y = C[q * 3 + 1] - f.centroid[1], z = C[q * 3 + 2] - f.centroid[2];
    return [x * f.u[0] + y * f.u[1] + z * f.u[2], x * f.v[0] + y * f.v[1] + z * f.v[2]];
  }
  // triangles of the largest connected area on a 10 cm raster (gaps up to 20 cm are bridged)
  function largestPatch(list, f) {
    const cells = new Map();
    for (const q of list) {
      const [u, v] = proj(q, f);
      const k = Math.floor(u / CELL) + ',' + Math.floor(v / CELL);
      let c = cells.get(k);
      if (!c) cells.set(k, c = { i: Math.floor(u / CELL), j: Math.floor(v / CELL), q: [], a: 0 });
      c.q.push(q); c.a += A[q];
    }
    let best = [], bestA = 0;
    const seen = new Set();
    for (const [k0, c0] of cells) {
      if (seen.has(k0)) continue;
      seen.add(k0);
      const stack = [c0], group = [];
      let a = 0;
      while (stack.length) {
        const c = stack.pop();
        group.push(c); a += c.a;
        for (let di = -2; di <= 2; di++) for (let dj = -2; dj <= 2; dj++) {
          const k = (c.i + di) + ',' + (c.j + dj);
          if (!seen.has(k) && cells.has(k)) { seen.add(k); stack.push(cells.get(k)); }
        }
      }
      if (a > bestA) { bestA = a; best = group; }
    }
    return best.flatMap((c) => c.q);
  }
}

// Convex hull (Andrew), counter-clockwise.
function hull(pts) {
  const s = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list) => {
    const h = [];
    for (const q of list) { while (h.length >= 2 && cr(h[h.length - 2], h[h.length - 1], q) <= 1e-9) h.pop(); h.push(q); }
    h.pop();
    return h;
  };
  return [...half(s), ...half(s.reverse())];
}

function label(list) {
  const up = list.filter((f) => f.normal[1] > 0.94);
  const floorY = up.length ? Math.min(...up.map((f) => f.centroid[1])) : 0;
  const count = {};
  for (const f of list) {
    const ny = f.normal[1];
    f.kind = ny > 0.94 ? (f.centroid[1] < floorY + 0.12 ? 'Boden' : 'Ablage')
      : ny < -0.94 ? 'Decke' : Math.abs(ny) < 0.2 ? 'Wand' : ny < 0 ? 'Dachschraege' : 'Schraege_Flaeche';
  }
  list.sort((a, b) => a.kind.localeCompare(b.kind) || b.area - a.area);
  for (const f of list) {
    count[f.kind] = (count[f.kind] || 0) + 1;
    f.name = `${f.kind}_${count[f.kind]}${f.kind.startsWith('Dach') ? `_${Math.round(f.tilt)}Grad` : ''}`;
  }
  return list;
}

/** Polygon of a detected surface as a small triangle fan. */
export function planeMesh(polygon) {
  const idx = [];
  for (let i = 1; i < polygon.length - 1; i++) idx.push(0, i, i + 1);
  return { positions: new Float32Array(polygon.flat()), indices: new Uint32Array(idx) };
}
