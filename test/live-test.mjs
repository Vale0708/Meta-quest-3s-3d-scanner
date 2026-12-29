// Live overlay, surface detection and ZIP export on a synthetic attic room.
import { TsdfVolume } from '../js/fusion/tsdf.js';
import { LiveMesher } from '../js/fusion/live-mesh.js';
import { exportFile, surfacesOf, DEFAULT_OPTIONS } from '../js/export/pipeline.js';
import { crc32 } from '../js/export/zip.js';
import { perspective, lookAt, renderDepth, mulberry32 } from '../js/sim/synth.js';
import { mkdirSync, writeFileSync } from 'node:fs';

let failed = 0;
const check = (name, ok, info = '') => { console.log(`${ok ? 'OK  ' : 'FAIL'} ${name} ${info}`); if (!ok) failed++; };

// Attic 4 × 5 m: knee walls 1 m, 45° slopes, ceiling 2.4 m, one bed
const s = Math.SQRT1_2;
const attic = [
  { type: 'plane', y: 0 }, { type: 'plane', y: 2.4 },
  { type: 'plane', n: [1, 0, 0], d: 2 }, { type: 'plane', n: [1, 0, 0], d: -2 },
  { type: 'plane', n: [0, 0, 1], d: 2.5 }, { type: 'plane', n: [0, 0, 1], d: -2.5 },
  { type: 'plane', n: [s, s, 0], d: 3 * s }, { type: 'plane', n: [-s, s, 0], d: 3 * s },
  { type: 'box', min: [-1.9, 0, -2.4], max: [-0.9, 0.75, -1.0] },
];
const P = perspective(1.6, 1, 0.1, 100);

function scan(frames, yawAt) {
  const rnd = mulberry32(1);
  const vol = new TsdfVolume({ voxelSize: 0.03, truncation: 0.09, minDepth: 0.3, maxDepth: 4.5 });
  const live = new LiveMesher(vol, { minWeight: 3, goodWeight: 15 });
  const chunks = new Map();
  let ms = 0;
  for (let k = 0; k < frames; k++) {
    const yaw = yawAt(k), p = Math.sin(k * 0.074) * 1.1;
    const eye = [Math.sin(k * 0.04) * 0.8, 1.5, Math.cos(k * 0.04) * 0.8];
    const M = lookAt(eye, [eye[0] + Math.sin(yaw) * Math.cos(p), eye[1] + Math.sin(p), eye[2] - Math.cos(yaw) * Math.cos(p)]);
    vol.integrate({ width: 128, height: 128, depth: renderDepth(attic, M, P, 128, 128, 0.008, rnd), proj: P, camToWorld: M });
    const t = performance.now();
    for (const q of live.update(1e9, k * 50)) chunks.set(q.key, q);
    ms += performance.now() - t;
  }
  for (const q of live.update(1e9, 1e9, true)) chunks.set(q.key, q);
  const list = [...chunks.values()], sum = (f) => list.reduce((a, c) => a + f(c), 0);
  return { vol, live, chunks, ms: ms / frames, tris: sum((c) => c.tris), area: sum((c) => c.area), good: sum((c) => c.goodArea), rim: sum((c) => c.rim), kinds: [0, 1, 2, 3, 4].map((i) => sum((c) => c.kinds[i])) };
}

const full = scan(240, (k) => k * 0.2);
const part = scan(120, (k) => Math.sin(k * 0.2) * 0.6);
{
  const [up, wall, slope, ceil] = full.kinds;
  check('Netz: Dachschrägen erfasst', Math.abs(slope - 19.8) < 2, `${slope.toFixed(1)} m² (Soll 19,8)`);
  check('Netz: Decke und Boden getrennt', Math.abs(ceil - 6) < 1 && up > 17 && wall > 15, `Decke ${ceil.toFixed(1)}, oben ${up.toFixed(1)}, Wand ${wall.toFixed(1)} m²`);
  check('Netz: Dreieckszahl brillentauglich', full.tris < 90000, `${full.tris} Dreiecke, ${full.chunks.size} Teile, ${full.ms.toFixed(1)} ms/Frame`);
  check('Lücken: nur beim halben Scan viele rote Ränder', part.rim > 3 * full.rim, `voll ${full.rim.toFixed(1)} m, halb ${part.rim.toFixed(1)} m`);
  // incremental result = result of a complete rebuild
  full.live.markAll();
  const again = new Map(full.live.update(1e9, 2e9, true).map((q) => [q.key, q.tris]));
  let same = true;
  for (const [k, q] of full.chunks) if ((again.get(k) ?? 0) !== q.tris) same = false;
  check('Netz: schrittweise = komplett neu berechnet', same);
}
{
  // a closed sphere has no gaps, also across chunk borders
  const c = [0.13, 1.02, -0.47], vol = new TsdfVolume({ voxelSize: 0.01, truncation: 0.035, minDepth: 0.1, maxDepth: 2.5 });
  const live = new LiveMesher(vol, { minWeight: 1 });
  for (let i = 0; i < 40; i++) {
    const y = 1 - 2 * (i + 0.5) / 40, r = Math.sqrt(1 - y * y), a = i * 2.4;
    const M = lookAt([c[0] + r * Math.cos(a) * 0.9, c[1] + y * 0.9, c[2] + r * Math.sin(a) * 0.9], c, Math.abs(y) > 0.95 ? [1, 0, 0] : [0, 1, 0]);
    vol.integrate({ width: 128, height: 128, depth: renderDepth([{ type: 'sphere', c, r: 0.3 }], M, P, 128, 128), proj: P, camToWorld: M });
  }
  const q = live.update(1e9, 0, true), rim = q.reduce((x, p) => x + p.rim, 0), area = q.reduce((x, p) => x + p.area, 0);
  check('Kugel rundum gescannt: keine Lücke', rim < 0.02 && q.length > 1, `${rim.toFixed(3)} m Rand, ${q.length} Teile`);
  // chunks without triangles wait for the interval like all others
  live.markAll();
  const count = live.dirty.size;
  live.update(1e9, 1000);
  live.markAll();
  let calls = 0;
  const mesh = live.meshChunk.bind(live);
  live.meshChunk = (...a) => { calls++; return mesh(...a); };
  live.update(1e9, 1100);
  const early = calls;
  live.update(1e9, 1400);
  check('Leere Teile werden nicht bei jedem Bild neu berechnet', count > q.length && early === 0 && calls === count, `${count - q.length} leere von ${count} Teilen, ${early} zu früh`);
  check('Kugel: Fläche stimmt', Math.abs(area / (4 * Math.PI * 0.09) - 1) < 0.05, `${area.toFixed(3)} m²`);
}
{
  const mesh = full.vol.extractMesh({ minWeight: 3 });
  const rec = { name: 'Raum Test', mode: 'room', mesh, sceneMeshes: [], planes: [], measurements: [], box: null, origin: [0, 0, 0], yaw: null };
  const t = performance.now(), f = surfacesOf(rec), ms = performance.now() - t;
  const by = (k) => f.filter((x) => x.kind === k);
  console.log('     ' + f.map((x) => `${x.name} ${x.area.toFixed(1)} m²`).join(', '));
  check('Flächen: 2 Dachschrägen mit 45°', by('Dachschraege').length === 2 && by('Dachschraege').every((x) => Math.abs(x.tilt - 45) < 1), by('Dachschraege').map((x) => x.tilt.toFixed(2) + '°').join(' ') + `, ${ms.toFixed(0)} ms`);
  check('Flächen: 4 Wände, 1 Boden, 1 Decke', by('Wand').filter((x) => x.area > 2).length === 4 && by('Boden').length === 1 && by('Decke').length === 1);
  const wound = f.every(({ polygon: q, normal: m }) => {
    const c = [0, 0, 0];
    for (let i = 1; i < q.length - 1; i++) {
      const a = q[i].map((v, k) => v - q[0][k]), b = q[i + 1].map((v, k) => v - q[0][k]);
      c[0] += a[1] * b[2] - a[2] * b[1]; c[1] += a[2] * b[0] - a[0] * b[2]; c[2] += a[0] * b[1] - a[1] * b[0];
    }
    return (c[0] * m[0] + c[1] * m[1] + c[2] * m[2]) / Math.hypot(...c) > 0.99;
  });
  check('Flächen: Umlaufsinn passt zur Normalen', wound);
  const h = by('Decke')[0]?.centroid[1] - by('Boden')[0]?.centroid[1];
  check('Flächen: Raumhöhe ±1 cm', Math.abs(h - 2.4) < 0.01, `${(h * 1000).toFixed(0)} mm (Soll 2400)`);

  const z = exportFile(rec, 'zip', { ...DEFAULT_OPTIONS });
  const v = new DataView(z.data.buffer), names = [];
  let o = 0, crcOk = true;
  while (v.getUint32(o, true) === 0x04034b50) {
    const n = v.getUint16(o + 26, true), size = v.getUint32(o + 18, true);
    names.push(new TextDecoder().decode(z.data.subarray(o + 30, o + 30 + n)));
    if (crc32(z.data.subarray(o + 30 + n, o + 30 + n + size)) !== v.getUint32(o + 14, true)) crcOk = false;
    o += 30 + n + size;
  }
  check('ZIP: alle Formate, Prüfsummen stimmen', crcOk && ['Scan.ply', 'Scan.obj', 'Scan.stl', 'Scan.step', 'Flaechen.step', 'Flaechen.csv'].every((e) => names.some((x) => x.endsWith(e))), `${names.length} Dateien, ${(z.data.length / 1e6).toFixed(1)} MB`);
  // a scan that cleaning removes completely must not cost the measurements
  const tiny = { ...rec, name: 'Mein Zimmer', mode: 'small', mesh: { positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), indices: new Uint32Array([0, 1, 2]) },
    measurements: [{ type: 'distance', points: [[0, 0, 0], [0.1, 0, 0]], value: 0.1, label: 'Abstand 100,0 mm' }] };
  const tz = exportFile(tiny, 'zip', { ...DEFAULT_OPTIONS }), text = new TextDecoder('latin1').decode(tz.data);
  check('ZIP: Messungen bleiben, auch wenn vom Netz nichts übrig ist', text.includes('_Messungen.csv') && !text.includes('_Scan.ply'), `${tz.count} Dateien`);
  check('Export: fester Namensanfang für Scans-holen', tz.name === 'Questscan_Mein_Zimmer.zip', tz.name);
  const dir = new URL('./out/', import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL('attic.zip', dir), z.data);
}
console.log(failed ? `\n${failed} Test(s) fehlgeschlagen` : '\nAlle Tests bestanden');
process.exit(failed ? 1 : 0);
