// Turns a stored scan into export parts in CAD space (mm, Z up).
import * as ops from '../mesh/ops.js';
import { cadMatrix, pointToCad, dirToCad } from '../mesh/cad.js';
import { measurementGeometry } from '../mesh/primitives.js';
import { toBinarySTL } from './stl.js';
import { toSTEP } from './step.js';
import { toOBJ } from './obj.js';
import { toPLY } from './ply.js';
import { toZIP } from './zip.js';
import { detectPlanes, planeMesh } from '../mesh/planes.js';

// Colors of the parts without their own vertex colors (RGB 0…255)
export const PART_COLORS = { 'Quest-Raum-Mesh': [150, 165, 200], 'Raumflaechen': [230, 180, 120], 'Messungen': [255, 70, 130] };

export const DEFAULT_OPTIONS = {
  scan: true,
  sceneMesh: false, // Space Setup only knows flat boxes and no roof slopes
  planes: false,
  measurements: true,
  smooth: 3,
  clean: true,
  align: true,
  stepMaxTris: 15000, // Fusion 360 stays responsive up to roughly this size
  colors: true,
  cutBottom: 0, // mm above the box floor; removes table/floor remnants (object modes only)
};

// Dominant wall direction from the horizontal normals: area-weighted mean
// of 4θ (walls at 90° to each other map onto the same direction).
export function dominantYaw(mesh) {
  const p = mesh.positions, idx = mesh.indices;
  let sx = 0, sy = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const area = Math.hypot(nx, ny, nz);
    if (area === 0 || Math.abs(ny) / area > 0.3) continue; // only (nearly) vertical faces
    const th = Math.atan2(nz, nx);
    sx += area * Math.cos(4 * th);
    sy += area * Math.sin(4 * th);
  }
  if (sx === 0 && sy === 0) return 0;
  // three.js yaw convention: local X axis = (cos ψ, 0, -sin ψ) → ψ = -θ
  return -Math.atan2(sy, sx) / 4;
}

// Drops triangles whose centroid lies below z (CAD space).
function clipBelow(m, z) {
  const p = m.positions, idx = m.indices, out = [];
  for (let t = 0; t < idx.length; t += 3) {
    const zc = (p[idx[t] * 3 + 2] + p[idx[t + 1] * 3 + 2] + p[idx[t + 2] * 3 + 2]) / 3;
    if (zc >= z) out.push(idx[t], idx[t + 1], idx[t + 2]);
  }
  const r = { positions: p, indices: new Uint32Array(out) };
  if (m.colors) r.colors = m.colors;
  return ops.compact(r);
}

// Detected walls, slopes, … of a room scan (cached: the search takes a moment).
const surfaceCache = new WeakMap();
export function surfacesOf(rec) {
  if (rec.mode !== 'room' || !rec.mesh.indices.length) return [];
  let s = surfaceCache.get(rec.mesh);
  if (!s) {
    s = detectPlanes(ops.taubinSmooth(ops.removeSmallComponents(rec.mesh, { minTris: 40, minFraction: 0.01 }), 4));
    surfaceCache.set(rec.mesh, s);
  }
  return s;
}

const SURFACE_COLORS = { Boden: [150, 110, 80], Decke: [235, 235, 235], Wand: [120, 170, 230], Dachschraege: [255, 170, 70], Ablage: [120, 210, 160] };

function surfaceParts(rec, frame) {
  const M = cadMatrix(frame);
  return surfacesOf(rec).map((s) => ({
    name: s.name, surface: s, mesh: ops.transformMesh(planeMesh(s.polygon), M),
    polygon: s.polygon.map((p) => pointToCad(p, frame)), normal: dirToCad(s.normal, frame),
    color: SURFACE_COLORS[s.kind] || [200, 200, 200],
  }));
}

/** @returns {{parts: {name, mesh}[], frame: {origin, yaw}, info: object}} */
export function buildParts(rec, opt = DEFAULT_OPTIONS) {
  let scan = rec.mesh;
  if (!opt.colors && scan.colors) scan = { positions: scan.positions, indices: scan.indices };
  if (opt.clean && scan.indices.length) scan = ops.removeSmallComponents(scan, { minTris: 40, minFraction: 0.01 });
  if (opt.smooth > 0 && scan.indices.length) scan = ops.taubinSmooth(scan, opt.smooth);

  const sceneMesh = rec.sceneMeshes?.length ? ops.mergeMeshes(rec.sceneMeshes) : null;
  let yaw = rec.yaw ?? 0;
  if (rec.yaw == null && opt.align) {
    const ref = scan.indices.length ? scan : sceneMesh;
    yaw = ref ? dominantYaw(ref) : 0;
  }
  const frame = { origin: rec.origin || [0, 0, 0], yaw };
  const M = cadMatrix(frame);
  const parts = [];
  if (opt.scan && scan.indices.length) {
    let cad = ops.transformMesh(scan, M);
    if (rec.box && opt.cutBottom > 0) {
      cad = clipBelow(cad, opt.cutBottom);
      if (opt.clean) cad = ops.removeSmallComponents(cad, { minTris: 40, minFraction: 0.01 });
    }
    if (cad.indices.length) parts.push({ name: 'Scan', mesh: cad });
  }
  if (opt.sceneMesh && sceneMesh) parts.push({ name: 'Quest-Raum-Mesh', mesh: ops.transformMesh(sceneMesh, M) });
  if (opt.planes) parts.push(...surfaceParts(rec, frame));
  if (opt.planes && !scan.indices.length && rec.planes?.length) {
    parts.push({ name: 'Raumflaechen', mesh: ops.transformMesh(ops.mergeMeshes(rec.planes.filter((p) => p.polygon.length >= 3).map((p) => planeMesh(p.polygon))), M) });
  }
  if (opt.measurements && rec.measurements?.length) {
    const geo = rec.measurements.flatMap((m) => measurementGeometry(m));
    if (geo.length) parts.push({ name: 'Messungen', mesh: ops.transformMesh(ops.mergeMeshes(geo), M) });
  }
  return { parts, frame };
}

function safeName(s) {
  const map = { ä: 'ae', ö: 'oe', ü: 'ue', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue', ß: 'ss' };
  return s.replace(/[äöüÄÖÜß]/g, (c) => map[c]).replace(/[^\w\-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'scan';
}

export function exportFile(rec, format, opt = DEFAULT_OPTIONS) {
  // fixed prefix: pc/Scans-holen.ps1 recognizes the files by it, whatever the scan is called
  const base = `Questscan_${safeName(rec.name)}`;
  if (format === 'zip') return exportZip(rec, opt, base);
  const { parts, frame } = buildParts(rec, opt);
  if (opt.colors) for (const p of parts) if (!p.mesh.colors && PART_COLORS[p.name]) p.color = PART_COLORS[p.name];
  if (format === 'csv') return { name: `${base}_Messungen.csv`, data: measurementsCSV(rec, frame), type: 'text/csv' };
  if (!parts.length) throw new Error('Nichts zu exportieren – Optionen prüfen.');
  if (format === 'stl') {
    const merged = ops.mergeMeshes(parts.map((p) => p.mesh));
    return { name: `${base}.stl`, data: toBinarySTL(merged, `Quest 3S Scanner ${base}`.slice(0, 80)), type: 'model/stl', tris: ops.triangleCount(merged) };
  }
  if (format === 'obj') return { name: `${base}.obj`, data: toOBJ(parts.map(colorize)), type: 'text/plain' };
  if (format === 'ply') {
    const merged = ops.mergeMeshes(parts.map((p) => colorize(p).mesh));
    return { name: `${base}.ply`, data: toPLY(merged), type: 'application/octet-stream', tris: ops.triangleCount(merged) };
  }
  if (format === 'step') {
    const big = parts.filter((p) => !p.polygon);
    const total = big.reduce((s, p) => s + ops.triangleCount(p.mesh), 0);
    const reduced = parts.map((p) => {
      if (p.polygon) return p;
      const share = Math.max(200, Math.round(opt.stepMaxTris * ops.triangleCount(p.mesh) / Math.max(1, total)));
      return { name: p.name, color: p.color, mesh: ops.decimateToTarget(p.mesh, share) };
    });
    const tris = reduced.reduce((s, p) => s + ops.triangleCount(p.mesh), 0);
    return { name: `${base}.step`, data: toSTEP(reduced, { name: base }), type: 'application/step', tris };
  }
  throw new Error('Unbekanntes Format ' + format);
}

// Everything the PC needs in one download, each part in its own file.
function exportZip(rec, opt, base) {
  const files = [];
  const add = (suffix, o, formats) => {
    for (const f of formats) {
      const r = exportFile(rec, f, { ...opt, scan: false, sceneMesh: false, planes: false, measurements: false, ...o });
      files.push({ name: `${base}_${suffix}.${f}`, data: r.data });
    }
  };
  const surfaces = surfacesOf(rec);
  // cleaning or cutting off the bottom can leave nothing of a small scan → still export the rest
  const hasScan = buildParts(rec, { ...opt, scan: true, sceneMesh: false, planes: false, measurements: false }).parts.length > 0;
  if (hasScan) add('Scan', { scan: true }, ['ply', 'obj', 'stl', 'step']);
  if (surfaces.length) {
    add('Flaechen', { planes: true }, ['obj', 'step']);
    files.push({ name: `${base}_Flaechen.csv`, data: surfacesCSV(rec, buildParts(rec, { ...opt, scan: true }).frame) });
  }
  if (rec.sceneMeshes?.length) add('Quest-Raum', { sceneMesh: true }, ['stl']);
  if (rec.measurements?.length) {
    add('Messungen', { measurements: true }, ['obj', 'step']);
    files.push({ name: `${base}_Messungen.csv`, data: exportFile(rec, 'csv', opt).data });
  }
  if (!files.length) throw new Error('Nichts zu exportieren.');
  files.push({ name: 'LIESMICH.txt', data: [
    `${rec.name}`, '', 'Alle Dateien: Millimeter, Z nach oben, gemeinsamer Nullpunkt.',
    rec.box ? 'Nullpunkt: Mitte der Box-Unterseite.' : `Nullpunkt: Boden unter der Startposition.${opt.align ? ' X/Y parallel zu den Waenden.' : ''}`,
    '_Scan: das gescannte Netz (PLY/OBJ fuer Blender, STL/STEP fuers CAD).',
    '_Flaechen: automatisch erkannte Waende, Dachschraegen, Decke, Boden und Ablagen als saubere Ebenen (Umriss = konvexe Huelle).',
    '_Quest-Raum: grobes Raum-Setup der Quest, OHNE Dachschraegen.', ''].join('\r\n') });
  return { name: `${base}.zip`, data: toZIP(files), type: 'application/zip', count: files.length };
}

export function surfacesCSV(rec, frame) {
  const f = (v, d = 1) => v.toFixed(d).replace('.', ',');
  const rows = [['Name', 'Art', 'Neigung [Grad]', 'Flaeche [m2]', 'Abweichung [mm]', 'X [mm]', 'Y [mm]', 'Z [mm]', 'Nx', 'Ny', 'Nz', 'Eckpunkte X/Y/Z [mm]'].join(';')];
  for (const s of surfacesOf(rec)) {
    rows.push([s.name, s.kind, f(s.tilt), f(s.area, 2), f(s.rms * 1000), ...pointToCad(s.centroid, frame).map((v) => f(v)),
      ...dirToCad(s.normal, frame).map((v) => f(v, 4)), s.polygon.map((p) => pointToCad(p, frame).map((v) => f(v)).join('/')).join(' | ')].join(';'));
  }
  return '\ufeff' + rows.join('\r\n') + '\r\n';
}

// Part color as vertex colors, so that formats with vertex colors show it too.
function colorize(p) {
  if (p.mesh.colors || !p.color) return p;
  const colors = new Uint8Array(p.mesh.positions.length);
  for (let i = 0; i < colors.length; i += 3) colors.set(p.color, i);
  return { ...p, mesh: { ...p.mesh, colors } };
}

export function measurementsCSV(rec, frame) {
  const f = (v) => v.toFixed(2).replace('.', ',');
  const rows = [['Nr', 'Typ', 'Ergebnis', 'Wert_mm', 'X_mm', 'Y_mm', 'Z_mm', 'Nx', 'Ny', 'Nz', 'Abweichung_mm', 'Punkte (X/Y/Z mm)'].join(';')];
  rec.measurements.forEach((m, i) => {
    let value = '', at = m.points[0], n = null, dev = '';
    if (m.type === 'distance') value = f(m.value * 1000);
    if (m.type === 'circle') { value = f(m.diameter * 1000); at = m.center; n = m.normal; dev = f(m.rms * 1000); }
    if (m.type === 'plane') { at = m.centroid; n = m.normal; dev = f(m.rms * 1000); }
    const c = pointToCad(at, frame);
    const nc = n ? dirToCad(n, frame) : null;
    const pts = m.points.map((p) => pointToCad(p, frame).map(f).join('/')).join(' | ');
    rows.push([i + 1, m.type, m.label, value, ...c.map(f), ...(nc ? nc.map((v) => v.toFixed(4).replace('.', ',')) : ['', '', '']), dev, pts].join(';'));
  });
  return '﻿' + rows.join('\r\n') + '\r\n';
}
