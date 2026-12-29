// Incremental mesh for the live overlay. The volume is split into chunks; only chunks
// that changed since the last pass are meshed again, on a coarser grid than the export
// (bigger triangles = readable polygon net and few enough triangles for the headset).
//
// Every triangle carries:
//  - quality 0…1 per vertex: how well the surface has been observed so far
//  - three rim flags: does this edge border on an area that has NOT been captured?
//    The grid is global, so chunk borders never show up as false rims.

import { edgeTable, triTable } from './mc-tables.js';
import { BLOCK, blockKey, CORNER, EDGE } from './tsdf.js';

export const CHUNK_BLOCKS = 4;
const CV = CHUNK_BLOCKS * BLOCK; // voxels per chunk edge
const PAD = 2;                   // extra samples around a chunk (rim check + filling)

// face bits: 1 = x-, 2 = x+, 4 = y-, 8 = y+, 16 = z-, 32 = z+
const FACE_OF_EDGE = EDGE.map(([a, b]) => {
  let m = 0;
  for (let k = 0; k < 3; k++) if (CORNER[a][k] === CORNER[b][k]) m |= 1 << (k * 2 + CORNER[a][k]);
  return m;
});

export const SURFACES = ['up', 'wall', 'slope', 'ceiling', 'other'];

// Kind of surface from the vertical normal component (normals point to the viewer).
export function classifyNormal(ny) {
  if (ny > 0.94) return 'up';
  if (ny < -0.94) return 'ceiling';
  if (Math.abs(ny) < 0.2) return 'wall';
  return ny < 0 ? 'slope' : 'other';
}

export class LiveMesher {
  /**
   * @param {import('./tsdf.js').TsdfVolume} vol
   * @param {{minWeight?: number, goodWeight?: number, stride?: number, minInterval?: number}} [o]
   *   minWeight: same value as for the export, so the overlay shows what will be saved
   *   goodWeight: observation weight that counts as "well captured"
   */
  constructor(vol, o = {}) {
    this.vol = vol;
    this.minWeight = o.minWeight ?? 3;
    this.goodWeight = o.goodWeight ?? 15;
    this.stride = o.stride ?? 2;
    this.minInterval = o.minInterval ?? 350; // ms between two updates of the same chunk
    this.dirty = new Map();  // chunk key → [cx, cy, cz]
    this.meshedAt = new Map(); // chunk key → time of the last pass, also for empty chunks
    this.shown = new Set();    // chunks that currently have triangles in the overlay
    this.n = CV / this.stride;
    this.S = this.n + 1 + 2 * PAD;
    const total = this.S ** 3;
    this.val = new Float32Array(total);
    this.wgt = new Float32Array(total); // 0 = unobserved
    this.state = new Uint8Array(total); // 0 = missing, 1 = observed, 2 = filled (just outside the observed band)
    this.rgb = vol.color ? new Uint8Array(total * 3) : null;
    vol.onTouched = (blocks) => this.markBlocks(blocks);
  }

  reset() {
    this.dirty.clear();
    this.meshedAt.clear();
    this.shown.clear();
  }

  markBlocks(blocks) {
    for (const b of blocks) {
      // samples of the neighbouring chunks reach up to one block into this one
      const x0 = Math.floor((b.bx - 1) / CHUNK_BLOCKS), x1 = Math.floor((b.bx + 1) / CHUNK_BLOCKS);
      const y0 = Math.floor((b.by - 1) / CHUNK_BLOCKS), y1 = Math.floor((b.by + 1) / CHUNK_BLOCKS);
      const z0 = Math.floor((b.bz - 1) / CHUNK_BLOCKS), z1 = Math.floor((b.bz + 1) / CHUNK_BLOCKS);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++) {
        const k = blockKey(x, y, z);
        if (!this.dirty.has(k)) this.dirty.set(k, [x, y, z]);
      }
    }
  }

  markAll() { this.markBlocks(this.vol.blocks.values()); }

  /**
   * Meshes changed chunks until the time budget is used up. Chunks that were never meshed
   * come first, then the ones waiting longest.
   * @returns {object[]} patches (see meshChunk)
   */
  update(budgetMs = 12, now = performance.now(), force = false) {
    const due = [];
    for (const [k, c] of this.dirty) {
      const at = this.meshedAt.get(k) ?? -Infinity;
      if (force || now - at >= this.minInterval) due.push([at, k, c]);
    }
    due.sort((a, b) => (a[0] === b[0] ? 0 : a[0] - b[0]));
    const out = [];
    const t0 = performance.now();
    for (const [, k, c] of due) {
      this.dirty.delete(k);
      const p = this.meshChunk(c[0], c[1], c[2]);
      this.meshedAt.set(k, now);
      if (p.tris || this.shown.has(k)) out.push({ key: k, ...p });
      if (p.tris) this.shown.add(k); else this.shown.delete(k);
      if (performance.now() - t0 > budgetMs) break;
    }
    return out;
  }

  // Fills the sample grid; returns false if there is nothing to mesh.
  _sample(cx, cy, cz) {
    const { S, stride, val, wgt, state, rgb, minWeight } = this;
    const blocks = this.vol.blocks;
    const ox = cx * CV - PAD * stride, oy = cy * CV - PAD * stride, oz = cz * CV - PAD * stride;
    let any = false, cKey = -1, cB = null, i = 0;
    for (let z = 0; z < S; z++) {
      const gz = oz + z * stride, bz = Math.floor(gz / BLOCK), lz = gz - bz * BLOCK;
      for (let y = 0; y < S; y++) {
        const gy = oy + y * stride, by = Math.floor(gy / BLOCK), ly = gy - by * BLOCK;
        for (let x = 0; x < S; x++, i++) {
          const gx = ox + x * stride, bx = Math.floor(gx / BLOCK);
          const k = blockKey(bx, by, bz);
          if (k !== cKey) { cKey = k; cB = blocks.get(k) || null; }
          state[i] = 0; wgt[i] = 0;
          if (!cB) continue;
          const li = (gx - bx * BLOCK) + BLOCK * (ly + BLOCK * lz);
          const w = cB.weight[li];
          if (w < minWeight) continue;
          state[i] = 1; wgt[i] = w; val[i] = cB.tsdf[li];
          any = true;
          if (rgb) for (let c = 0; c < 3; c++) rgb[i * 3 + c] = cB.cw[li] > 0 ? cB.rgb[li * 3 + c] : 170;
        }
      }
    }
    if (!any) return false;
    // The depth camera never sees far behind a surface. On slanted surfaces a coarse cell
    // can reach past the observed band → treat unobserved samples next to "inside" as inside.
    // Likewise in front: next to a sample at the outer end of the band there is free space.
    const SS = S * S;
    for (let z = 1; z < S - 1; z++) for (let y = 1; y < S - 1; y++) for (let x = 1; x < S - 1; x++) {
      const j = x + S * y + SS * z;
      if (state[j]) continue;
      for (const d of [1, -1, S, -S, SS, -SS]) {
        if (state[j + d] === 1 && (val[j + d] < 0 || val[j + d] > 0.6)) { state[j] = 2; val[j] = val[j + d] < 0 ? -1 : 1; if (rgb) rgb.copyWithin(j * 3, (j + d) * 3, (j + d) * 3 + 3); break; }
      }
    }
    return true;
  }

  /**
   * @returns {{tris: number, positions: Float32Array, info: Uint8Array, colors: Uint8Array|null,
   *   area: number, goodArea: number, rim: number, kinds: number[]}}
   *   positions: 9 floats per triangle; info: per vertex [quality, rim0, rim1, rim2], rim i = edge
   *   opposite vertex i; area in m², rim = length of the open edges in m
   */
  meshChunk(cx, cy, cz) {
    const empty = { tris: 0, positions: new Float32Array(0), info: new Uint8Array(0), colors: null, area: 0, goodArea: 0, rim: 0, kinds: SURFACES.map(() => 0) };
    if (!this._sample(cx, cy, cz)) return empty;
    const { S, n, val, wgt, state, rgb } = this;
    const cell = this.stride * this.vol.voxelSize, SS = S * S;
    const wx = cx * CV * this.vol.voxelSize, wy = cy * CV * this.vol.voxelSize, wz = cz * CV * this.vol.voxelSize;
    const off = CORNER.map((c) => c[0] + S * c[1] + SS * c[2]);
    const usable = (j) => { for (let c = 0; c < 8; c++) if (!state[j + off[c]]) return false; return true; };
    const nbr = [-1, 1, -S, S, -SS, SS];
    const pos = [], info = [], cols = [];
    const ev = new Float32Array(12 * 3), eq = new Float32Array(12), ec = new Float32Array(12 * 3);
    const kinds = SURFACES.map(() => 0);
    let area = 0, goodArea = 0, rim = 0;
    const box = this.vol.box;
    const span = Math.max(1e-6, this.goodWeight - this.minWeight);

    for (let z = 0; z < n; z++) for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const j = (x + PAD) + S * (y + PAD) + SS * (z + PAD);
      if (!usable(j)) continue;
      let ci = 0;
      for (let c = 0; c < 8; c++) if (val[j + off[c]] < 0) ci |= 1 << c;
      const bits = edgeTable[ci];
      if (!bits) continue;
      let skip = false;
      for (let e = 0; e < 12; e++) {
        if (!(bits & (1 << e))) continue;
        const E = EDGE[e], ia = j + off[E[0]], ib = j + off[E[1]];
        const va = val[ia], vb = val[ib];
        if (Math.abs(va - vb) > 1.8) { skip = true; break; } // free space next to "behind": no surface
        const t = va / (va - vb), A = CORNER[E[0]];
        ev[e * 3] = wx + (x + A[0]) * cell; ev[e * 3 + 1] = wy + (y + A[1]) * cell; ev[e * 3 + 2] = wz + (z + A[2]) * cell;
        ev[e * 3 + E[2]] += t * cell;
        const w = state[ia] === 2 ? wgt[ib] : state[ib] === 2 ? wgt[ia] : Math.min(wgt[ia], wgt[ib]);
        eq[e] = Math.min(1, Math.max(0, (w - this.minWeight) / span));
        if (rgb) for (let k = 0; k < 3; k++) ec[e * 3 + k] = rgb[ia * 3 + k] + (rgb[ib * 3 + k] - rgb[ia * 3 + k]) * t;
      }
      if (skip) continue;
      const base = ci << 4;
      for (let t = 0; triTable[base + t] !== -1; t += 3) {
        const e = [triTable[base + t], triTable[base + t + 2], triTable[base + t + 1]]; // CCW, see tsdf.js
        const [a, b, c] = e.map((q) => q * 3);
        const ux = ev[b] - ev[a], uy = ev[b + 1] - ev[a + 1], uz = ev[b + 2] - ev[a + 2];
        const vx = ev[c] - ev[a], vy = ev[c + 1] - ev[a + 1], vz = ev[c + 2] - ev[a + 2];
        const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const l = Math.hypot(nx, ny, nz);
        if (l < 1e-12) continue;
        const flags = [0, 0, 0];
        for (let i = 0; i < 3; i++) {
          const p = e[(i + 1) % 3], q = e[(i + 2) % 3];
          const common = FACE_OF_EDGE[p] & FACE_OF_EDGE[q];
          if (!common) continue; // edge inside the cell
          const f = 31 - Math.clz32(common);
          if (usable(j + nbr[f])) continue; // the surface continues in the next cell
          if (box && !this.vol.inBox(ev[p * 3], ev[p * 3 + 1], ev[p * 3 + 2], -1.5 * cell)) continue; // cut off by the scan box
          flags[i] = 255;
          rim += Math.hypot(ev[p * 3] - ev[q * 3], ev[p * 3 + 1] - ev[q * 3 + 1], ev[p * 3 + 2] - ev[q * 3 + 2]);
        }
        for (const v of e) {
          pos.push(ev[v * 3], ev[v * 3 + 1], ev[v * 3 + 2]);
          info.push(Math.round(eq[v] * 255), flags[0], flags[1], flags[2]);
          if (rgb) cols.push(ec[v * 3], ec[v * 3 + 1], ec[v * 3 + 2]);
        }
        const ar = l / 2;
        area += ar;
        if ((eq[e[0]] + eq[e[1]] + eq[e[2]]) / 3 > 0.5) goodArea += ar;
        kinds[SURFACES.indexOf(classifyNormal(ny / l))] += ar;
      }
    }
    return { tris: pos.length / 9, positions: new Float32Array(pos), info: new Uint8Array(info), colors: rgb ? Uint8Array.from(cols, Math.round) : null, area, goodArea, rim, kinds };
  }
}
