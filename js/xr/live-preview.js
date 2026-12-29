// Live overlay: the polygon net that lies on the real furniture and walls while scanning.
//   turquoise = well captured · yellow = seen too briefly · red edge = gap starts here ·
//   no net at all = not captured yet
import * as THREE from 'three';

export const OVERLAY_COLORS = { good: '#2ee6c8', weak: '#ffd23d', gap: '#ff3b4e' };

const VS = `
in vec4 info;      // quality, rim flags of the three edges
#ifdef HAS_RGB
in vec3 rgb;
out vec3 vRgb;
#endif
out vec3 vBary;
out float vQ;
flat out vec3 vRim;
void main() {
  int c = gl_VertexID % 3;
  vBary = vec3(c == 0, c == 1, c == 2);
  vQ = info.x;
  vRim = info.yzw;
#ifdef HAS_RGB
  vRgb = rgb;
#endif
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
// Output is premultiplied: on the headset the framebuffer alpha blends with the real world,
// so the net can be drawn opaque (with depth test, hidden parts stay hidden).
const FS = `
precision highp float;
uniform vec3 uGood, uWeak, uGap;
uniform float uFill;
#ifdef HAS_RGB
in vec3 vRgb;
#endif
in vec3 vBary;
in float vQ;
flat in vec3 vRim;
out vec4 outColor;
void main() {
  vec3 w = max(fwidth(vBary), vec3(1e-5));
  vec3 d = vBary / w;                                   // distance to the edges in pixels
  float line = 1.0 - smoothstep(0.6, 1.6, min(d.x, min(d.y, d.z)));
  line *= clamp(1.4 - 4.0 * max(w.x, max(w.y, w.z)), 0.25, 1.0); // far away: calmer
  vec3 r = mix(vec3(1e3), d, step(0.5, vRim));
  float gap = 1.0 - smoothstep(2.5, 4.0, min(r.x, min(r.y, r.z)));
  vec3 base = mix(uWeak, uGood, smoothstep(0.2, 0.7, vQ));
#ifdef HAS_RGB
  vec3 fill = vRgb; float fa = 0.75;
#else
  vec3 fill = base; float fa = uFill;
#endif
  vec3 col = mix(fill, base, line);
  float a = mix(fa, 0.95, line);
  col = mix(col, uGap, gap);
  a = mix(a, 1.0, gap);
  outColor = vec4(col * a, a);
}`;

export class LivePreview {
  /** @param {{hasColor?: boolean, blend?: boolean, uploadsPerFrame?: number}} [o]
   *  blend: mix with an opaque virtual background (simulation) instead of the passthrough */
  constructor(o = {}) {
    this.group = new THREE.Group();
    this.chunks = new Map(); // key → {mesh, stats}
    this.queue = new Map();  // key → patch waiting for upload
    this.uploads = o.uploadsPerFrame ?? 6;
    const col = (c) => new THREE.Color().setStyle(c, THREE.LinearSRGBColorSpace);
    this.material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: VS, fragmentShader: FS, side: THREE.DoubleSide,
      defines: o.hasColor ? { HAS_RGB: 1 } : {},
      transparent: !!o.blend, premultipliedAlpha: true, depthWrite: true,
      uniforms: {
        uGood: { value: col(OVERLAY_COLORS.good) }, uWeak: { value: col(OVERLAY_COLORS.weak) },
        uGap: { value: col(OVERLAY_COLORS.gap) }, uFill: { value: 0.16 },
      },
    });
    this.override = null; // other material for all chunks (camera alignment)
    this.totals = { tris: 0, area: 0, goodArea: 0, rim: 0, kinds: [0, 0, 0, 0, 0] };
  }

  push(patches) { for (const p of patches) this.queue.set(p.key, p); }

  /** Per frame: upload a few waiting chunks (keeps the frame rate steady). */
  update() {
    let n = 0;
    for (const [key, p] of this.queue) {
      if (n++ >= this.uploads) break;
      this.queue.delete(key);
      this._apply(key, p);
    }
    const m = this.override || this.material;
    if (this._current !== m) { this._current = m; for (const c of this.chunks.values()) c.mesh.material = m; }
  }

  _apply(key, p) {
    const old = this.chunks.get(key);
    if (old) {
      this._add(old.stats, -1);
      this.group.remove(old.mesh);
      old.mesh.geometry.dispose();
      this.chunks.delete(key);
    }
    if (!p.tris) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(p.positions, 3));
    g.setAttribute('info', new THREE.BufferAttribute(p.info, 4, true));
    if (p.colors) g.setAttribute('rgb', new THREE.BufferAttribute(p.colors, 3, true));
    const mesh = new THREE.Mesh(g, this.override || this.material);
    mesh.matrixAutoUpdate = false;
    this.group.add(mesh);
    const stats = { tris: p.tris, area: p.area, goodArea: p.goodArea, rim: p.rim, kinds: p.kinds };
    this.chunks.set(key, { mesh, stats });
    this._add(stats, 1);
  }

  _add(s, f) {
    const t = this.totals;
    t.tris += f * s.tris; t.area += f * s.area; t.goodArea += f * s.goodArea; t.rim += f * s.rim;
    s.kinds.forEach((v, i) => { t.kinds[i] += f * v; });
  }

  clear() {
    this.queue.clear();
    for (const c of this.chunks.values()) { this.group.remove(c.mesh); c.mesh.geometry.dispose(); }
    this.chunks.clear();
    this.totals = { tris: 0, area: 0, goodArea: 0, rim: 0, kinds: [0, 0, 0, 0, 0] };
  }

  dispose() { this.clear(); this.material.dispose(); }
}
