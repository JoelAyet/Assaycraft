/**
 * Interactive 3D Virtual Freezer (WebGL2 + Retina 2D callout layer):
 *   1. Freezer cabinet on casters with open frosted door & side-by-side stainless-steel racks
 *   2. Slide-out stainless-steel rack ("Rack 1…") with stacked drawers & depth markers (1 · front … 4)
 *   3. Telescoping pull-out drawer ("Drawer 1…") holding 3D blue cryo boxes (and clickable empty slots)
 *   4. 3D open cryo box with tilted hinged reference-grid lid, white 3D cell dividers, A…I / 1…9 pills & 3D cryotubes
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from 'react';
import { ChevronLeft, HelpCircle, Plus, RotateCcw, Table2 } from 'lucide-react';
import type { DocMeta } from '../notebook/model';
import {
  boxesPerDrawerOf,
  capacity,
  drawerSlots,
  filled,
  posName,
  rackOf,
  racksOfFreezer,
  rowName,
  type Box,
  type Freezer,
} from './freezers';

/** 3D cube with orbit arc — distinct from Box (2D cryo box) and Blocks (sub-templates). */
export function View3DIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M12 3.5 17.5 6.7v6.4L12 16.3 6.5 13.1V6.7Z" />
      <path d="M6.5 6.7 12 9.9l5.5-3.2" />
      <path d="M12 9.9v6.4" />
      <path d="M3.8 14.8C2.6 15.6 2 16.6 2 17.7 2 20.1 6.5 22 12 22c4.4 0 8.2-1.2 9.5-2.9" />
      <path d="m19.2 17.2 2.6 1.9-2.9 1.3" />
    </svg>
  );
}

/** Tall 3-drawer freezer rack icon — distinct from 3D view and sub-templates. */
export function FreezerRackIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <rect x="5" y="2.5" width="14" height="19" rx="2" />
      <path d="M5 9h14" />
      <path d="M5 15.2h14" />
      <path d="M10 5.8h4" />
      <path d="M10 12.1h4" />
      <path d="M10 18.4h4" />
    </svg>
  );
}

/** 3-slider layout icon for custom racks, drawers & boxes per drawer. */
export function FreezerDimsIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M4 6h10M18 6h2" />
      <circle cx="16" cy="6" r="2" />
      <path d="M4 12h4M12 12h8" />
      <circle cx="10" cy="12" r="2" />
      <path d="M4 18h12" />
      <circle cx="18" cy="18" r="2" />
    </svg>
  );
}

export type Stage3D = 'freezer' | 'rack' | 'drawer' | 'box';

export interface VirtualFreezer3DProps {
  freezers: Freezer[];
  activeFreezer: Freezer;
  boxes: Box[];
  activeBox?: Box;
  docs: Record<string, DocMeta>;
  stage: Stage3D;
  openRack: number;
  openShelf: number;
  selectedPos: string | null;
  readOnly: boolean;
  onSelectFreezer: (freezerId: string) => void;
  onChangeStage: (next: { stage: Stage3D; rack?: number; shelf?: number; box?: Box }) => void;
  onSelectPos: (pos: string) => void;
  onRequestPutTube: (box: Box, pos: string) => void;
  onRequestNewBox: (at: { freezer: string; shelf: number; rack: number; depth?: number }) => void;
  onToggle2D: () => void;
}

// ───────────── Minimal 3D Math (Column-Major Mat4 & Raycasting) ─────────────

type Vec3 = [number, number, number];
type Mat4 = Float32Array<ArrayBuffer>;

function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

function mat4Mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

function mat4LookAt(eye: Vec3, center: Vec3, up: Vec3): Mat4 {
  let zx = eye[0] - center[0];
  let zy = eye[1] - center[1];
  let zz = eye[2] - center[2];
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len;
  zy /= len;
  zz /= len;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  len = Math.hypot(xx, xy, xz) || 1;
  xx /= len;
  xy /= len;
  xz /= len;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const out = new Float32Array(16);
  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

function mat4TRS(tx: number, ty: number, tz: number, sx: number, sy: number, sz: number): Mat4 {
  const m = new Float32Array(16);
  m[0] = sx;
  m[5] = sy;
  m[10] = sz;
  m[12] = tx;
  m[13] = ty;
  m[14] = tz;
  m[15] = 1;
  return m;
}

function mat4Translate(tx: number, ty: number, tz: number): Mat4 {
  return mat4TRS(tx, ty, tz, 1, 1, 1);
}

function mat4RotateX(rad: number): Mat4 {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = mat4Identity();
  m[5] = c;
  m[6] = s;
  m[9] = -s;
  m[10] = c;
  return m;
}

function mat4RotateY(rad: number): Mat4 {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = mat4Identity();
  m[0] = c;
  m[2] = -s;
  m[8] = s;
  m[10] = c;
  return m;
}

function mat4RotateZ(rad: number): Mat4 {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const m = mat4Identity();
  m[0] = c;
  m[1] = s;
  m[4] = -s;
  m[5] = c;
  return m;
}

function mat4Invert(m: Mat4): Mat4 | null {
  const inv = new Float32Array(16);
  inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
  inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
  inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
  inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
  inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
  inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
  inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
  inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
  inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
  inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
  inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
  inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
  inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
  inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
  inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
  inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
  const det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
  if (Math.abs(det) < 1e-8) return null;
  const id = 1 / det;
  for (let i = 0; i < 16; i++) inv[i] *= id;
  return inv;
}

function projectToScreen(vp: Mat4, p: Vec3, width: number, height: number): { x: number; y: number; visible: boolean } {
  const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12];
  const y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
  const z = vp[2] * p[0] + vp[6] * p[1] + vp[10] * p[2] + vp[14];
  const w = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
  if (w <= 0.05) return { x: 0, y: 0, visible: false };
  const ndcX = x / w;
  const ndcY = y / w;
  const ndcZ = z / w;
  return {
    x: (ndcX * 0.5 + 0.5) * width,
    y: (0.5 - ndcY * 0.5) * height,
    visible: ndcZ >= -1 && ndcZ <= 1,
  };
}

function unprojectPoint(invVP: Mat4, ndcX: number, ndcY: number, ndcZ: number): Vec3 {
  const x = invVP[0] * ndcX + invVP[4] * ndcY + invVP[8] * ndcZ + invVP[12];
  const y = invVP[1] * ndcX + invVP[5] * ndcY + invVP[9] * ndcZ + invVP[13];
  const z = invVP[2] * ndcX + invVP[6] * ndcY + invVP[10] * ndcZ + invVP[14];
  const w = invVP[3] * ndcX + invVP[7] * ndcY + invVP[11] * ndcZ + invVP[15] || 1;
  return [x / w, y / w, z / w];
}

function rayAABB(orig: Vec3, dir: Vec3, min: Vec3, max: Vec3): number | null {
  let tmin = -Infinity;
  let tmax = Infinity;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(dir[i]) < 1e-7) {
      if (orig[i] < min[i] || orig[i] > max[i]) return null;
    } else {
      let t1 = (min[i] - orig[i]) / dir[i];
      let t2 = (max[i] - orig[i]) / dir[i];
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
      }
      tmin = Math.max(tmin, t1);
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) return null;
    }
  }
  return tmax >= 0 ? Math.max(0, tmin) : null;
}

const damp = (cur: number, target: number, lambda: number, dt: number) => cur + (target - cur) * (1 - Math.exp(-lambda * dt));

// ───────────── WebGL2 Shaders & Mesh Builders ─────────────

const VERT_SRC = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNorm;
layout(location = 2) in vec2 aUV;

uniform mat4 uVP;
uniform mat4 uModel;
uniform int uMode;
uniform float uOutline;

out vec3 vNorm;
out vec3 vWorld;
out vec2 vUV;

void main() {
  mat3 nMat = mat3(uModel);
  vec3 worldNorm = normalize(nMat * aNorm);
  vec4 worldPos = uModel * vec4(aPos, 1.0);
  if (uMode == 1) {
    worldPos.xyz += worldNorm * uOutline;
  }
  vNorm = worldNorm;
  vWorld = worldPos.xyz;
  vUV = aUV;
  gl_Position = uVP * worldPos;
  if (uMode == 2) {
    gl_Position.z -= 0.0005 * gl_Position.w;
  }
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
precision highp int;
in vec3 vNorm;
in vec3 vWorld;
in vec2 vUV;

uniform int uMode;
uniform vec4 uColor;
uniform bool uUseTex;
uniform sampler2D uTex;
uniform float uMetallic;
uniform vec3 uCamPos;

out vec4 outColor;

void main() {
  if (uMode == 1 || uMode == 2) {
    outColor = uColor;
    return;
  }
  vec4 base = uColor;
  if (uUseTex) {
    vec4 t = texture(uTex, vUV);
    base = vec4(mix(base.rgb, t.rgb, t.a), base.a);
  }
  vec3 N = normalize(vNorm);
  vec3 L1 = normalize(vec3(-0.42, 0.82, 0.55));
  vec3 L2 = normalize(vec3(0.65, 0.45, -0.35));
  float diff1 = max(dot(N, L1), 0.0);
  float diff2 = max(dot(N, L2), 0.0);
  float hemi = N.y * 0.5 + 0.5;
  vec3 ambient = mix(vec3(0.74, 0.77, 0.83), vec3(0.98, 0.98, 0.99), hemi);
  vec3 lit = base.rgb * (ambient * 0.68 + diff1 * 0.34 + diff2 * 0.12);

  if (uMetallic > 0.01) {
    vec3 V = normalize(uCamPos - vWorld);
    vec3 H = normalize(L1 + V);
    float spec = pow(max(dot(N, H), 0.0), 28.0);
    lit += vec3(0.95, 0.97, 1.0) * spec * uMetallic * 0.28;
  }
  outColor = vec4(clamp(lit, 0.0, 1.0), base.a);
}
`;

interface GLMesh {
  vao: WebGLVertexArrayObject;
  count: number;
  mode: number;
}

function makeMesh(gl: WebGL2RenderingContext, data: Float32Array<ArrayBuffer>, strideFloats: number, drawMode: number): GLMesh {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  const stride = strideFloats * 4;
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
  if (strideFloats >= 6) {
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 12);
  }
  if (strideFloats >= 8) {
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 24);
  }
  gl.bindVertexArray(null);
  return { vao, count: data.length / strideFloats, mode: drawMode };
}

function buildUnitBox(gl: WebGL2RenderingContext): { solid: GLMesh; edges: GLMesh } {
  // 6 faces, each 2 triangles, 8 floats per vertex: x,y,z, nx,ny,nz, u,v
  const faces: { n: Vec3; v: [Vec3, Vec3, Vec3, Vec3] }[] = [
    { n: [0, 0, 1], v: [[-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5]] },
    { n: [0, 0, -1], v: [[0.5, -0.5, -0.5], [-0.5, -0.5, -0.5], [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5]] },
    { n: [0, 1, 0], v: [[-0.5, 0.5, 0.5], [0.5, 0.5, 0.5], [0.5, 0.5, -0.5], [-0.5, 0.5, -0.5]] },
    { n: [0, -1, 0], v: [[-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, -0.5, 0.5], [-0.5, -0.5, 0.5]] },
    { n: [1, 0, 0], v: [[0.5, -0.5, 0.5], [0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [0.5, 0.5, 0.5]] },
    { n: [-1, 0, 0], v: [[-0.5, -0.5, -0.5], [-0.5, -0.5, 0.5], [-0.5, 0.5, 0.5], [-0.5, 0.5, -0.5]] },
  ];
  const uvs: [number, number][] = [[0, 1], [1, 1], [1, 0], [0, 0]];
  const out: number[] = [];
  for (const f of faces) {
    for (const i of [0, 1, 2, 0, 2, 3]) {
      out.push(...f.v[i], ...f.n, ...uvs[i]);
    }
  }
  const c: Vec3[] = [
    [-0.5, -0.5, -0.5], [0.5, -0.5, -0.5], [0.5, 0.5, -0.5], [-0.5, 0.5, -0.5],
    [-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0.5, 0.5, 0.5], [-0.5, 0.5, 0.5],
  ];
  const pairs = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
  const lines: number[] = [];
  for (const [a, b] of pairs) {
    lines.push(...c[a], 0, 1, 0, 0, 0, ...c[b], 0, 1, 0, 0, 0);
  }
  return {
    solid: makeMesh(gl, new Float32Array(out), 8, gl.TRIANGLES),
    edges: makeMesh(gl, new Float32Array(lines), 8, gl.LINES),
  };
}

/** Smooth rounded box [-0.5, 0.5]^3 for the cel-outlined freezer cabinet and door. */
function buildRoundedBox(gl: WebGL2RenderingContext, radius = 0.085, steps = 5): GLMesh {
  // Parametric cube-to-rounded-box grid on each of the 6 cube faces
  const grid = steps * 3;
  const axisSample = (k: number): { base: number; off: number } => {
    const inner = 0.5 - radius;
    if (k <= steps) {
      const a = (Math.PI / 2) * (k / steps);
      return { base: -inner, off: -Math.cos(a) };
    }
    if (k >= 2 * steps) {
      const a = (Math.PI / 2) * ((k - 2 * steps) / steps);
      return { base: inner, off: Math.sin(a) };
    }
    const f = (k - steps) / steps;
    return { base: -inner + 2 * inner * f, off: 0 };
  };

  const evalFace = (face: number, iu: number, iv: number): { p: Vec3; norm: Vec3 } => {
    const inner = 0.5 - radius;
    const su = axisSample(iu);
    const sv = axisSample(iv);
    let bx = 0, by = 0, bz = 0, ox = 0, oy = 0, oz = 0;
    if (face === 0) { bx = su.base; by = sv.base; bz = inner; ox = su.off; oy = sv.off; oz = 1; }
    else if (face === 1) { bx = -su.base; by = sv.base; bz = -inner; ox = -su.off; oy = sv.off; oz = -1; }
    else if (face === 2) { bx = su.base; by = inner; bz = -sv.base; ox = su.off; oy = 1; oz = -sv.off; }
    else if (face === 3) { bx = su.base; by = -inner; bz = sv.base; ox = su.off; oy = -1; oz = sv.off; }
    else if (face === 4) { bx = inner; by = sv.base; bz = -su.base; ox = 1; oy = sv.off; oz = -su.off; }
    else { bx = -inner; by = sv.base; bz = su.base; ox = -1; oy = sv.off; oz = su.off; }
    const l = Math.hypot(ox, oy, oz) || 1;
    const nx = ox / l, ny = oy / l, nz = oz / l;
    return { p: [bx + nx * radius, by + ny * radius, bz + nz * radius], norm: [nx, ny, nz] };
  };

  const out: number[] = [];
  for (let f = 0; f < 6; f++) {
    for (let iv = 0; iv < grid; iv++) {
      for (let iu = 0; iu < grid; iu++) {
        const p00 = evalFace(f, iu, iv);
        const p10 = evalFace(f, iu + 1, iv);
        const p11 = evalFace(f, iu + 1, iv + 1);
        const p01 = evalFace(f, iu, iv + 1);
        for (const v of [p00, p10, p11, p00, p11, p01]) {
          out.push(...v.p, ...v.norm, 0, 0);
        }
      }
    }
  }
  return makeMesh(gl, new Float32Array(out), 8, gl.TRIANGLES);
}

/** Unit vertical cylinder: radius 0.5, y in [-0.5, +0.5]. */
function buildCylinder(gl: WebGL2RenderingContext, segs = 20): GLMesh {
  const out: number[] = [];
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const c0 = Math.cos(a0) * 0.5, s0 = Math.sin(a0) * 0.5;
    const c1 = Math.cos(a1) * 0.5, s1 = Math.sin(a1) * 0.5;
    const n0: Vec3 = [Math.cos(a0), 0, Math.sin(a0)];
    const n1: Vec3 = [Math.cos(a1), 0, Math.sin(a1)];
    // Side quad
    out.push(c0, -0.5, s0, ...n0, 0, 1, c1, -0.5, s1, ...n1, 1, 1, c1, 0.5, s1, ...n1, 1, 0);
    out.push(c0, -0.5, s0, ...n0, 0, 1, c1, 0.5, s1, ...n1, 1, 0, c0, 0.5, s0, ...n0, 0, 0);
    // Top cap
    out.push(0, 0.5, 0, 0, 1, 0, 0.5, 0.5, c1, 0.5, s1, 0, 1, 0, 1, 0.5, c0, 0.5, s0, 0, 1, 0, 0, 0.5);
    // Bottom cap
    out.push(0, -0.5, 0, 0, -1, 0, 0.5, 0.5, c0, -0.5, s0, 0, -1, 0, 0, 0.5, c1, -0.5, s1, 0, -1, 0, 1, 0.5);
  }
  return makeMesh(gl, new Float32Array(out), 8, gl.TRIANGLES);
}

/** Unit horizontal floor disc in XZ plane (radius 0.5, y = 0) + perimeter ring. */
function buildFloorDisc(gl: WebGL2RenderingContext, segs = 80): { disc: GLMesh; rim: GLMesh } {
  const tris: number[] = [];
  const rim: number[] = [];
  const rInner = 0.494;
  const rOuter = 0.5;
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const x0 = Math.cos(a0), z0 = Math.sin(a0);
    const x1 = Math.cos(a1), z1 = Math.sin(a1);
    tris.push(0, 0, 0, 0, 1, 0, 0.5, 0.5, x0 * rInner, 0, z0 * rInner, 0, 1, 0, 0, 0, x1 * rInner, 0, z1 * rInner, 0, 1, 0, 1, 0);
    rim.push(
      x0 * rInner, 0.002, z0 * rInner, 0, 1, 0, 0, 0,
      x0 * rOuter, 0.002, z0 * rOuter, 0, 1, 0, 0, 0,
      x1 * rOuter, 0.002, z1 * rOuter, 0, 1, 0, 0, 0,
      x0 * rInner, 0.002, z0 * rInner, 0, 1, 0, 0, 0,
      x1 * rOuter, 0.002, z1 * rOuter, 0, 1, 0, 0, 0,
      x1 * rInner, 0.002, z1 * rInner, 0, 1, 0, 0, 0,
    );
  }
  return {
    disc: makeMesh(gl, new Float32Array(tris), 8, gl.TRIANGLES),
    rim: makeMesh(gl, new Float32Array(rim), 8, gl.TRIANGLES),
  };
}

/** Unit quad [-0.5, 0.5]^2 facing +Z at z = 0. */
function buildQuadZ(gl: WebGL2RenderingContext): GLMesh {
  const d = new Float32Array([
    -0.5, -0.5, 0, 0, 0, 1, 0, 1,
     0.5, -0.5, 0, 0, 0, 1, 1, 1,
     0.5,  0.5, 0, 0, 0, 1, 1, 0,
    -0.5, -0.5, 0, 0, 0, 1, 0, 1,
     0.5,  0.5, 0, 0, 0, 1, 1, 0,
    -0.5,  0.5, 0, 0, 0, 1, 0, 0,
  ]);
  return makeMesh(gl, d, 8, gl.TRIANGLES);
}

// ───────────── Dynamic Canvas2D Texture Generators ─────────────

function createTextureFromCanvas(gl: WebGL2RenderingContext, canvas: HTMLCanvasElement): WebGLTexture {
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const ext = gl.getExtension('EXT_texture_filter_anisotropic') as {
    MAX_TEXTURE_MAX_ANISOTROPY_EXT: number;
    TEXTURE_MAX_ANISOTROPY_EXT: number;
  } | null;
  if (ext) {
    const max = gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT) as number;
    gl.texParameterf(gl.TEXTURE_2D, ext.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, max));
  }
  return tex;
}

function makeRackLabelCanvas(title: string, active: boolean): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 160;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = active ? '#f6e458' : '#efe06c';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.strokeStyle = '#7e7535';
  ctx.lineWidth = 8;
  ctx.strokeRect(4, 4, c.width - 8, c.height - 8);
  ctx.fillStyle = '#14181f';
  ctx.font = '700 68px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(title, c.width / 2, c.height / 2 + 3);
  return c;
}

function makeDrawerLabelCanvas(drawerNum: number, slotOccupied: boolean[], activeSlot: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 210;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#efe06c';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.strokeStyle = '#7e7535';
  ctx.lineWidth = 8;
  ctx.strokeRect(4, 4, c.width - 8, c.height - 8);

  const taken = slotOccupied.filter(Boolean).length;
  ctx.fillStyle = '#181c24';
  ctx.font = '700 50px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(`Drawer ${drawerNum}`, 30, 26);

  ctx.font = '600 38px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'right';
  ctx.fillStyle = '#333824';
  ctx.fillText(`${taken}/${slotOccupied.length}`, c.width - 28, 32);

  // Mini box-slot indicators along the bottom (blue filled when occupied, dashed when free)
  const n = Math.min(12, Math.max(1, slotOccupied.length));
  const gap = n > 6 ? 7 : 14;
  const totalW = Math.min(n > 6 ? 430 : 340, c.width - 60);
  const w = (totalW - gap * (n - 1)) / n;
  const h = 42;
  const y = 132;
  for (let i = 0; i < n; i++) {
    const x = 30 + i * (w + gap);
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 8);
    if (slotOccupied[i]) {
      ctx.fillStyle = activeSlot === i ? '#0b57d0' : '#2563eb';
      ctx.fill();
    } else {
      ctx.save();
      ctx.setLineDash([7, 6]);
      ctx.strokeStyle = '#9a8f3e';
      ctx.lineWidth = 3.5;
      ctx.stroke();
      ctx.restore();
    }
  }
  return c;
}

function makeCryoBoxTopCanvas(name: string, rows: number, cols: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#609ee6';
  ctx.fillRect(0, 0, 512, 512);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.42)';
  ctx.lineWidth = 3;
  const pad = 22;
  const gw = 512 - pad * 2;
  ctx.strokeRect(pad, pad, gw, gw);
  for (let r = 1; r < rows; r++) {
    const y = pad + (gw * r) / rows;
    ctx.beginPath();
    ctx.moveTo(pad, y);
    ctx.lineTo(512 - pad, y);
    ctx.stroke();
  }
  for (let col = 1; col < cols; col++) {
    const x = pad + (gw * col) / cols;
    ctx.beginPath();
    ctx.moveTo(x, pad);
    ctx.lineTo(x, 512 - pad);
    ctx.stroke();
  }
  // White rounded center label sticker
  ctx.fillStyle = '#f8fafc';
  ctx.beginPath();
  ctx.roundRect(76, 176, 360, 160, 22);
  ctx.fill();
  ctx.fillStyle = '#14181f';
  const label = name.length > 15 ? name.slice(0, 14) + '…' : name;
  ctx.font = `700 ${label.length > 10 ? 48 : 64}px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 256, 258);
  return c;
}

function makeCryoBoxSideCanvas(name: string, taken: number, cap: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 200;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#f4f6fa';
  ctx.fillRect(0, 0, 512, 200);
  // Blue left stripe matching reference screenshot
  ctx.fillStyle = '#2f7bff';
  ctx.fillRect(0, 0, 20, 200);
  ctx.strokeStyle = '#cfd6e0';
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, 508, 196);

  const label = name.length > 16 ? name.slice(0, 15) + '…' : name;
  ctx.fillStyle = '#14181f';
  ctx.font = `700 ${label.length > 11 ? 52 : 66}px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 266, 86);

  ctx.fillStyle = '#475569';
  ctx.font = '600 38px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.fillText(`${taken}/${cap}`, 266, 154);
  return c;
}

function makeFrostCanvas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext('2d')!;
  const g = ctx.createLinearGradient(0, 0, 512, 512);
  g.addColorStop(0, '#e3ebf3');
  g.addColorStop(0.5, '#eef3f8');
  g.addColorStop(1, '#dce6f0');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 512, 512);

  // Subtle geometric ice-snowflake frost crystals
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
  ctx.lineWidth = 3;
  const seeds = [
    [90, 95, 36], [240, 75, 28], [410, 110, 40], [150, 220, 44], [330, 240, 34],
    [80, 360, 32], [235, 390, 42], [415, 370, 36], [295, 135, 24], [140, 455, 26],
  ];
  for (const [cx, cy, r] of seeds) {
    for (let k = 0; k < 6; k++) {
      const a = (k * Math.PI) / 3;
      const ex = cx + Math.cos(a) * r;
      const ey = cy + Math.sin(a) * r;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      const bx = cx + Math.cos(a) * r * 0.6;
      const by = cy + Math.sin(a) * r * 0.6;
      for (const s of [-0.5, 0.5]) {
        ctx.beginPath();
        ctx.moveTo(bx, by);
        ctx.lineTo(bx + Math.cos(a + s) * r * 0.28, by + Math.sin(a + s) * r * 0.28);
        ctx.stroke();
      }
    }
  }
  return c;
}

function makeLouverCanvas(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 256;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#5a6675';
  ctx.fillRect(0, 0, 512, 256);
  ctx.fillStyle = '#738091';
  ctx.fillRect(18, 18, 476, 220);
  for (let i = 0; i < 8; i++) {
    const y = 30 + i * 25;
    ctx.fillStyle = '#333d49';
    ctx.fillRect(30, y, 452, 11);
    ctx.fillStyle = '#9aa6b5';
    ctx.fillRect(30, y + 11, 452, 4);
  }
  return c;
}

function makeLidReferenceCardCanvas(box: Box, docs: Record<string, DocMeta>, selectedPos: string | null): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = 1536;
  c.height = 1536;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#e6e9ef';
  ctx.fillRect(0, 0, c.width, c.height);

  // Header strip matching image_3.png: "Box 1" on left, "0 / 81 · Rack 1 › drawer 2 › box 1" on right
  const padX = 54;
  const topY = 128;
  ctx.fillStyle = '#111827';
  ctx.font = '700 66px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const shortTitle = box.name.length > 22 ? box.name.slice(0, 21) + '…' : box.name;
  ctx.fillText(shortTitle, padX, 94);

  const taken = filled(box);
  const cap = capacity(box);
  const crumb = `${taken} / ${cap} · Rack ${rackOf(box)} › drawer ${box.shelf} › ${box.name}`;
  ctx.fillStyle = '#4b5563';
  ctx.font = '500 40px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(crumb.length > 44 ? crumb.slice(0, 43) + '…' : crumb, c.width - padX, 90);

  // Ruled reference grid
  const gridW = c.width - padX * 2;
  const gridH = c.height - topY - 122;
  const cw = gridW / box.cols;
  const ch = gridH / box.rows;

  ctx.fillStyle = '#eceff4';
  ctx.fillRect(padX, topY, gridW, gridH);

  for (let r = 0; r < box.rows; r++) {
    for (let col = 0; col < box.cols; col++) {
      const pos = posName(r, col);
      const slot = box.slots[pos];
      const x = padX + col * cw;
      const y = topY + r * ch;
      if (selectedPos === pos) {
        ctx.fillStyle = '#dbeafe';
        ctx.fillRect(x + 2, y + 2, cw - 4, ch - 4);
      } else if (slot) {
        ctx.fillStyle = slot.owner ? '#e2e8f0' : '#e0edff';
        ctx.fillRect(x + 2, y + 2, cw - 4, ch - 4);
      }
      ctx.fillStyle = '#4b5563';
      ctx.font = '600 24px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(pos, x + 10, y + 8);

      if (slot) {
        const label = slot.owner ? `${slot.owner}` : slot.id;
        ctx.fillStyle = '#0f172a';
        ctx.font = '700 25px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(label.slice(0, 9), x + 10, y + 40);
        if (!slot.owner) {
          const doc = docs[slot.path] ?? Object.values(docs).find((d) => d.kind === 'stocks' && d.stockItems?.some((s) => s.id === slot.id));
          const itemName = doc?.stockItems?.find((s) => s.id === slot.id)?.name ?? '';
          if (itemName && ch > 95) {
            ctx.fillStyle = '#334155';
            ctx.font = '500 21px ui-sans-serif, -apple-system, sans-serif';
            ctx.fillText(itemName.slice(0, 10), x + 10, y + 72);
          }
        }
      }
    }
  }

  ctx.strokeStyle = '#cbd2dc';
  ctx.lineWidth = 3;
  ctx.strokeRect(padX, topY, gridW, gridH);
  for (let r = 1; r < box.rows; r++) {
    const y = topY + r * ch;
    ctx.beginPath();
    ctx.moveTo(padX, y);
    ctx.lineTo(padX + gridW, y);
    ctx.stroke();
  }
  for (let col = 1; col < box.cols; col++) {
    const x = padX + col * cw;
    ctx.beginPath();
    ctx.moveTo(x, topY);
    ctx.lineTo(x, topY + gridH);
    ctx.stroke();
  }

  // Bottom column badges 1..cols inside the lid card (matching image_3.png)
  const pillY = topY + gridH + 22;
  for (let col = 0; col < box.cols; col++) {
    const cx = padX + (col + 0.5) * cw;
    const pw = Math.min(76, cw * 0.68);
    const ph = 72;
    ctx.fillStyle = '#6b7280';
    ctx.beginPath();
    ctx.roundRect(cx - pw / 2, pillY, pw, ph, 16);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 40px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(col + 1), cx, pillY + ph / 2 + 2);
  }

  return c;
}

function tubeCapColor(stockKind: unknown, isPrivate: boolean): [number, number, number, number] {
  if (isPrivate) return [0.38, 0.44, 0.53, 1];
  const k = typeof stockKind === 'string' ? stockKind.toLowerCase() : '';
  if (k.includes('plasmid') || k.includes('dna')) return [0.16, 0.46, 0.92, 1];
  if (k.includes('glycerol') || k.includes('strain') || k.includes('cell')) return [0.08, 0.62, 0.43, 1];
  if (k.includes('primer') || k.includes('oligo') || k.includes('rna')) return [0.52, 0.28, 0.88, 1];
  if (k.includes('antibod') || k.includes('protein')) return [0.88, 0.48, 0.12, 1];
  return [0.18, 0.52, 0.88, 1];
}

// ───────────── Hit-Test Regions ─────────────

type HitSpec =
  | { kind: 'door'; min: Vec3; max: Vec3; hint: string }
  | { kind: 'rack'; rack: number; min: Vec3; max: Vec3; hint: string }
  | { kind: 'drawer'; rack: number; shelf: number; min: Vec3; max: Vec3; hint: string }
  | { kind: 'box'; box: Box; rack: number; shelf: number; min: Vec3; max: Vec3; hint: string }
  | { kind: 'empty-slot'; rack: number; shelf: number; depth: number; min: Vec3; max: Vec3; hint: string }
  | { kind: 'well'; pos: string; min: Vec3; max: Vec3; hint: string };

interface Pill2D {
  pos: Vec3;
  text: string;
  dark?: boolean;
  large?: boolean;
  active?: boolean;
}

// ───────────── Component ─────────────

export function VirtualFreezer3D({
  freezers,
  activeFreezer,
  boxes,
  activeBox,
  docs,
  stage,
  openRack,
  openShelf,
  selectedPos,
  readOnly,
  onSelectFreezer,
  onChangeStage,
  onSelectPos,
  onRequestPutTube,
  onRequestNewBox,
  onToggle2D,
}: VirtualFreezer3DProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const glCanvasRef = useRef<HTMLCanvasElement>(null);
  const hudCanvasRef = useRef<HTMLCanvasElement>(null);

  const [rackOnly, setRackOnly] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [hoverHint, setHoverHint] = useState<string | null>(null);
  const [webglReady, setWebglReady] = useState(true);

  const unitBoxes = useMemo(() => boxes.filter((b) => b.freezer === activeFreezer.id), [boxes, activeFreezer.id]);
  const rackCount = useMemo(() => Math.max(racksOfFreezer(activeFreezer), ...unitBoxes.map(rackOf)), [activeFreezer, unitBoxes]);
  const boxesPerDrawer = useMemo(
    () => Math.max(boxesPerDrawerOf(activeFreezer), ...unitBoxes.map((b) => b.depth ?? 0)),
    [activeFreezer, unitBoxes],
  );

  // Latest props ref so the animation loop never restarts or loses WebGL context
  const stateRef = useRef({
    activeFreezer,
    unitBoxes,
    activeBox,
    docs,
    stage,
    openRack,
    openShelf,
    selectedPos,
    readOnly,
    rackOnly,
    rackCount,
    boxesPerDrawer,
    onChangeStage,
    onSelectPos,
    onRequestPutTube,
    onRequestNewBox,
  });
  stateRef.current = {
    activeFreezer,
    unitBoxes,
    activeBox,
    docs,
    stage,
    openRack,
    openShelf,
    selectedPos,
    readOnly,
    rackOnly,
    rackCount,
    boxesPerDrawer,
    onChangeStage,
    onSelectPos,
    onRequestPutTube,
    onRequestNewBox,
  };

  // Animated physical + camera state
  const animRef = useRef({
    yawOffset: 0,
    pitchOffset: 0,
    zoomScale: 1,
    camYaw: -0.68,
    camPitch: 0.40,
    camDist: 7.45,
    targetX: 0.12,
    targetY: 1.18,
    targetZ: 0.42,
    doorOpen: 1,
    rackPull: new Float32Array(32),
    drawerPull: new Float32Array(512),
    lidOpen: 0,
    hoverKey: '',
    hits: [] as HitSpec[],
    invVP: null as Mat4 | null,
    cssW: 800,
    cssH: 500,
    dragging: false,
    moved: false,
    downX: 0,
    downY: 0,
    lastClickTime: 0,
    lastClickWell: '',
    wake: () => {},
  });

  const resetCamera = () => {
    animRef.current.yawOffset = 0;
    animRef.current.pitchOffset = 0;
    animRef.current.zoomScale = 1;
    animRef.current.wake();
  };

  // Reset user camera offsets when switching between freezer/rack and open-box scenes
  useEffect(() => {
    animRef.current.yawOffset = 0;
    animRef.current.pitchOffset = 0;
    animRef.current.zoomScale = 1;
    if (stage === 'box') animRef.current.lidOpen = 0.25;
    animRef.current.wake();
  }, [stage, activeBox?.id]);

  // Wake renderer whenever data or selection changes
  useEffect(() => {
    animRef.current.wake();
  }, [activeFreezer, unitBoxes, activeBox, docs, stage, openRack, openShelf, selectedPos, rackOnly]);

  useEffect(() => {
    const glCanvas = glCanvasRef.current;
    const hudCanvas = hudCanvasRef.current;
    const wrap = wrapRef.current;
    if (!glCanvas || !hudCanvas || !wrap) return;

    const gl = glCanvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      depth: true,
      preserveDrawingBuffer: true,
    });
    if (!gl) {
      setWebglReady(false);
      return;
    }

    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      return sh;
    };
    const prog = gl.createProgram()!;
    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);

    const loc = {
      uVP: gl.getUniformLocation(prog, 'uVP'),
      uModel: gl.getUniformLocation(prog, 'uModel'),
      uMode: gl.getUniformLocation(prog, 'uMode'),
      uOutline: gl.getUniformLocation(prog, 'uOutline'),
      uColor: gl.getUniformLocation(prog, 'uColor'),
      uUseTex: gl.getUniformLocation(prog, 'uUseTex'),
      uTex: gl.getUniformLocation(prog, 'uTex'),
      uMetallic: gl.getUniformLocation(prog, 'uMetallic'),
      uCamPos: gl.getUniformLocation(prog, 'uCamPos'),
    };

    const unitBox = buildUnitBox(gl);
    const roundedBox = buildRoundedBox(gl, 0.075, 4);
    const cylinder = buildCylinder(gl, 20);
    const floor = buildFloorDisc(gl, 84);
    const quadZ = buildQuadZ(gl);

    const texCache = new Map<string, WebGLTexture>();
    const getTex = (key: string, make: () => HTMLCanvasElement): WebGLTexture => {
      let t = texCache.get(key);
      if (!t) {
        t = createTextureFromCanvas(gl, make());
        texCache.set(key, t);
      }
      return t;
    };

    const frostTex = getTex('static:frost', makeFrostCanvas);
    const louverTex = getTex('static:louver', makeLouverCanvas);

    let raf = 0;
    let running = false;
    let settleFrames = 20;
    let prev = performance.now();

    const drawMesh = (
      mesh: GLMesh,
      model: Mat4,
      color: [number, number, number, number],
      opts?: { mode?: number; outline?: number; tex?: WebGLTexture; metallic?: number },
    ) => {
      const mode = opts?.mode ?? 0;
      gl.uniformMatrix4fv(loc.uModel, false, model);
      gl.uniform1i(loc.uMode, mode);
      gl.uniform1f(loc.uOutline, opts?.outline ?? 0);
      gl.uniform4f(loc.uColor, color[0], color[1], color[2], color[3]);
      gl.uniform1f(loc.uMetallic, opts?.metallic ?? 0);
      if (opts?.tex) {
        gl.uniform1i(loc.uUseTex, 1);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, opts.tex);
        gl.uniform1i(loc.uTex, 0);
      } else {
        gl.uniform1i(loc.uUseTex, 0);
      }
      gl.bindVertexArray(mesh.vao);
      gl.drawArrays(mesh.mode, 0, mesh.count);
    };

    const drawBoxWithEdges = (
      tx: number,
      ty: number,
      tz: number,
      sx: number,
      sy: number,
      sz: number,
      fill: [number, number, number, number],
      edge: [number, number, number, number] | null,
      metallic = 0,
    ) => {
      const m = mat4TRS(tx, ty, tz, sx, sy, sz);
      drawMesh(unitBox.solid, m, fill, { metallic });
      if (edge) drawMesh(unitBox.edges, m, edge, { mode: 2 });
    };

    const drawWireHandle = (cx: number, cy: number, cz: number, width: number, depthOut: number) => {
      const metal: [number, number, number, number] = [0.85, 0.88, 0.92, 1];
      const r = 0.014;
      // Two horizontal pins + front bar
      for (const side of [-1, 1]) {
        const px = cx + side * (width / 2);
        const mPin = mat4Mul(mat4Translate(px, cy, cz + depthOut / 2), mat4Mul(mat4RotateX(Math.PI / 2), mat4TRS(0, 0, 0, r, depthOut, r)));
        drawMesh(cylinder, mPin, metal, { metallic: 0.85 });
      }
      const mBar = mat4Mul(mat4Translate(cx, cy, cz + depthOut), mat4Mul(mat4RotateZ(Math.PI / 2), mat4TRS(0, 0, 0, r * 1.1, width + r, r * 1.1)));
      drawMesh(cylinder, mBar, metal, { metallic: 0.9 });
    };

    const renderFrame = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - prev) / 1000));
      prev = now;

      const rect = wrap.getBoundingClientRect();
      const glDpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const hudDpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssW = Math.max(200, Math.round(rect.width));
      const cssH = Math.max(200, Math.round(rect.height));
      const pxW = Math.round(cssW * glDpr);
      const pxH = Math.round(cssH * glDpr);
      const hPxW = Math.round(cssW * hudDpr);
      const hPxH = Math.round(cssH * hudDpr);
      if (glCanvas.width !== pxW || glCanvas.height !== pxH) {
        glCanvas.width = pxW;
        glCanvas.height = pxH;
      }
      if (hudCanvas.width !== hPxW || hudCanvas.height !== hPxH) {
        hudCanvas.width = hPxW;
        hudCanvas.height = hPxH;
      }

      const st = stateRef.current;
      const anim = animRef.current;
      anim.cssW = cssW;
      anim.cssH = cssH;

      const isDark = document.documentElement.dataset.theme === 'dark';
      const outlineInk: [number, number, number, number] = isDark ? [0.06, 0.09, 0.13, 1] : [0.11, 0.15, 0.20, 1];

      // ── Camera target & spherical orbit damping ──
      let goalYaw = -0.68;
      let goalPitch = 0.40;
      let goalDist = 7.45;
      let goalTX = 0.12;
      let goalTY = 1.18;
      let goalTZ = 0.42;

      if (st.stage === 'box' && st.activeBox) {
        goalYaw = -0.14;
        goalPitch = 0.55;
        goalDist = 8.75;
        goalTX = 0;
        goalTY = 1.18;
        goalTZ = -0.22;
      } else if (st.rackOnly) {
        goalYaw = -0.64;
        goalPitch = 0.40;
        goalDist = 5.95;
        goalTX = 0;
        goalTY = 1.22;
        goalTZ = 0.85;
      } else if (st.stage === 'drawer') {
        goalYaw = -0.66;
        goalPitch = 0.41;
        goalDist = 7.95;
        goalTX = 0.18;
        goalTY = 1.14;
        goalTZ = 0.62;
      } else if (st.stage === 'rack') {
        goalYaw = -0.68;
        goalPitch = 0.40;
        goalDist = 7.45;
        goalTX = 0.12;
        goalTY = 1.18;
        goalTZ = 0.42;
      } else {
        // Freezer stage
        goalYaw = -0.56;
        goalPitch = 0.36;
        goalDist = 7.10;
        goalTX = 0.08;
        goalTY = 1.24;
        goalTZ = -0.25;
      }
      const sizeScale = Math.max(1, st.rackCount / 4.2, st.boxesPerDrawer / 4.3);
      if (st.stage !== 'box' && !st.rackOnly) goalDist *= sizeScale;
      else if (st.rackOnly) goalDist *= Math.max(1, st.boxesPerDrawer / 4.3);
      if (cssW < 620) goalDist *= 1.18;

      const nextYaw = damp(anim.camYaw, goalYaw + anim.yawOffset, 12, dt);
      const nextPitch = damp(anim.camPitch, Math.min(1.28, Math.max(0.10, goalPitch + anim.pitchOffset)), 12, dt);
      const nextDist = damp(anim.camDist, goalDist * anim.zoomScale, 12, dt);
      const nextTX = damp(anim.targetX, goalTX, 11, dt);
      const nextTY = damp(anim.targetY, goalTY, 11, dt);
      const nextTZ = damp(anim.targetZ, goalTZ, 11, dt);
      const nextDoor = damp(anim.doorOpen, 1, 9, dt);
      const nextLid = damp(anim.lidOpen, st.stage === 'box' ? 1 : 0, 10, dt);

      let moving =
        Math.abs(nextYaw - (goalYaw + anim.yawOffset)) > 0.0008 ||
        Math.abs(nextPitch - Math.min(1.28, Math.max(0.10, goalPitch + anim.pitchOffset))) > 0.0008 ||
        Math.abs(nextDist - goalDist * anim.zoomScale) > 0.001 ||
        Math.abs(nextTX - goalTX) > 0.001 ||
        Math.abs(nextTY - goalTY) > 0.001 ||
        Math.abs(nextTZ - goalTZ) > 0.001 ||
        Math.abs(nextDoor - 1) > 0.001 ||
        Math.abs(nextLid - (st.stage === 'box' ? 1 : 0)) > 0.001;

      anim.camYaw = nextYaw;
      anim.camPitch = nextPitch;
      anim.camDist = nextDist;
      anim.targetX = nextTX;
      anim.targetY = nextTY;
      anim.targetZ = nextTZ;
      anim.doorOpen = nextDoor;
      anim.lidOpen = nextLid;

      const eye: Vec3 = [
        anim.targetX + anim.camDist * Math.sin(anim.camYaw) * Math.cos(anim.camPitch),
        anim.targetY + anim.camDist * Math.sin(anim.camPitch),
        anim.targetZ + anim.camDist * Math.cos(anim.camYaw) * Math.cos(anim.camPitch),
      ];
      const proj = mat4Perspective((29 * Math.PI) / 180, cssW / cssH, 0.15, 42);
      const view = mat4LookAt(eye, [anim.targetX, anim.targetY, anim.targetZ], [0, 1, 0]);
      const vp = mat4Mul(proj, view);
      anim.invVP = mat4Invert(vp);

      // ── Clear & Studio Floor ──
      gl.viewport(0, 0, pxW, pxH);
      if (isDark) gl.clearColor(0.125, 0.145, 0.18, 1);
      else gl.clearColor(0.955, 0.933, 0.895, 1); // Warm cream studio wall (#f4eee4)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.disable(gl.BLEND);

      gl.useProgram(prog);
      gl.uniformMatrix4fv(loc.uVP, false, vp);
      gl.uniform3f(loc.uCamPos, eye[0], eye[1], eye[2]);

      // Curved white lab-floor horizon disc + crisp dark ink border arc
      const floorScale = st.stage === 'box' ? 14.5 : Math.max(13.8, 13.8 * sizeScale);
      const floorModel = mat4TRS(0.3, 0, 0.8, floorScale, 1, floorScale);
      drawMesh(floor.disc, floorModel, isDark ? [0.165, 0.185, 0.22, 1] : [0.935, 0.942, 0.955, 1]);
      drawMesh(floor.rim, floorModel, outlineInk, { mode: 2 });

      const hits: HitSpec[] = [];
      const pills: Pill2D[] = [];
      const transparentQueue: (() => void)[] = [];

      if (st.stage === 'box' && st.activeBox) {
        // ════════════════════════════════════════════════════════════════
        // SCENE B: 3D OPEN CRYO BOX (image_3.png)
        // ════════════════════════════════════════════════════════════════
        const box = st.activeBox;
        const rows = box.rows;
        const cols = box.cols;
        const maxDim = Math.max(rows, cols);
        const cell = 2.08 / maxDim;
        const innerW = cols * cell;
        const innerD = rows * cell;
        const wall = 0.068;
        const baseW = innerW + wall * 2;
        const baseD = innerD + wall * 2;
        const baseH = 0.36;
        const floorY = 0.06;

        const boxBlue: [number, number, number, number] = [0.36, 0.61, 0.90, 1];
        const boxEdge: [number, number, number, number] = [0.18, 0.36, 0.62, 1];

        // Bottom plate + white well floor
        drawBoxWithEdges(0, floorY / 2, 0, baseW, floorY, baseD, boxBlue, boxEdge);
        drawBoxWithEdges(0, floorY + 0.008, 0, innerW, 0.016, innerD, [0.94, 0.95, 0.97, 1], null);

        // 4 outer blue cryo-box perimeter walls
        drawBoxWithEdges(0, baseH / 2, innerD / 2 + wall / 2, baseW, baseH, wall, boxBlue, boxEdge);
        drawBoxWithEdges(0, baseH / 2, -(innerD / 2 + wall / 2), baseW, baseH, wall, boxBlue, boxEdge);
        drawBoxWithEdges(-(innerW / 2 + wall / 2), baseH / 2, 0, wall, baseH, innerD, boxBlue, boxEdge);
        drawBoxWithEdges(innerW / 2 + wall / 2, baseH / 2, 0, wall, baseH, innerD, boxBlue, boxEdge);

        // White 3D interior grid divider strips with crisp dark top ink edges (image_3.png)
        const divH = baseH * 0.78;
        const divT = Math.min(0.022, cell * 0.11);
        const divWhite: [number, number, number, number] = [0.97, 0.98, 0.99, 1];
        const divInk: [number, number, number, number] = [0.12, 0.16, 0.22, 1];
        for (let r = 1; r < rows; r++) {
          const z = -innerD / 2 + r * cell;
          drawBoxWithEdges(0, floorY + divH / 2, z, innerW, divH, divT, divWhite, divInk);
        }
        for (let c = 1; c < cols; c++) {
          const x = -innerW / 2 + c * cell;
          drawBoxWithEdges(x, floorY + divH / 2, 0, divT, divH, innerD, divWhite, divInk);
        }

        // Wells, 3D cryotubes, and raycast targets
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const pos = posName(r, c);
            const wx = -innerW / 2 + (c + 0.5) * cell;
            const wz = -innerD / 2 + (r + 0.5) * cell;
            const slot = box.slots[pos];
            const isSel = st.selectedPos === pos;
            const isHov = anim.hoverKey === `well:${pos}`;

            if (isSel || isHov) {
              drawBoxWithEdges(
                wx,
                floorY + 0.024,
                wz,
                cell * 0.86,
                0.024,
                cell * 0.86,
                isSel ? [0.15, 0.48, 0.96, 1] : [0.58, 0.78, 0.99, 1],
                null,
              );
            }

            if (slot) {
              const lift = (isSel ? 0.15 : 0) + (isHov ? 0.06 : 0);
              const doc =
                st.docs[slot.path] ?? Object.values(st.docs).find((d) => d.kind === 'stocks' && d.stockItems?.some((s) => s.id === slot.id));
              const capCol = tubeCapColor(doc?.extra?.stock, !!slot.owner);
              const tubeR = cell * 0.64;
              const tubeH = baseH * 0.76;
              // Frosted polypropylene vial body
              drawMesh(cylinder, mat4TRS(wx, floorY + tubeH / 2 + lift, wz, tubeR, tubeH, tubeR), [0.91, 0.95, 0.99, 1], { metallic: 0.2 });
              // Colored screw cap
              drawMesh(
                cylinder,
                mat4TRS(wx, floorY + tubeH + 0.045 + lift, wz, tubeR * 1.12, 0.085, tubeR * 1.12),
                capCol,
                { metallic: 0.35 },
              );
              // White top sticker dot
              drawMesh(
                cylinder,
                mat4TRS(wx, floorY + tubeH + 0.09 + lift, wz, tubeR * 0.66, 0.008, tubeR * 0.66),
                [0.98, 0.99, 1, 1],
              );
            }

            const itemName = slot && !slot.owner
              ? (st.docs[slot.path]?.stockItems?.find((s) => s.id === slot.id)?.name ?? '')
              : '';
            const hint = !slot
              ? `${pos} · Free — click to select${!st.readOnly ? ', double-click to put a stock' : ''}`
              : slot.owner
                ? `${pos} · Taken by ${slot.owner}`
                : `${pos} · ${slot.id}${itemName ? ` · ${itemName}` : ''}`;

            hits.push({
              kind: 'well',
              pos,
              min: [wx - cell * 0.48, floorY, wz - cell * 0.48],
              max: [wx + cell * 0.48, baseH + 0.18, wz + cell * 0.48],
              hint,
            });
          }
        }

        // ── Hinged Upright Blue Lid at Back (z = -baseD/2, y = baseH) ──
        // At lidAngle = 0 lid lies flat forward over the box; at lidOpen = 1 (~104°) it stands upright tilted slightly back!
        const lidAngle = -(Math.PI * 0.58) * anim.lidOpen;
        const hingePivot = mat4Mul(mat4Translate(0, baseH, -baseD / 2), mat4RotateX(lidAngle));
        const lidThick = 0.045;
        const flangeH = 0.075;
        // Main lid back panel (extends from z=0 to z=+baseD when flat; rotated -98° around X so +Z swings UP!)
        const lidPlateM = mat4Mul(hingePivot, mat4TRS(0, lidThick / 2, baseD / 2, baseW + 0.02, lidThick, baseD + 0.02));
        drawMesh(unitBox.solid, lidPlateM, boxBlue);
        drawMesh(unitBox.edges, lidPlateM, boxEdge, { mode: 2 });
        // Lid perimeter lip flanges (on the -Y inner side before rotation -> faces viewer when open!)
        for (const [fx, fz, fw, fd] of [
          [0, baseD + 0.005, baseW + 0.02, 0.035],
          [-(baseW / 2), baseD / 2, 0.035, baseD],
          [baseW / 2, baseD / 2, 0.035, baseD],
        ] as [number, number, number, number][]) {
          const fm = mat4Mul(hingePivot, mat4TRS(fx, -flangeH / 2, fz, fw, flangeH, fd));
          drawMesh(unitBox.solid, fm, boxBlue);
          drawMesh(unitBox.edges, fm, boxEdge, { mode: 2 });
        }

        // Printed reference grid card on the inner face of the lid
        const slotSig = Object.entries(box.slots)
          .map(([k, v]) => `${k}:${v.id || v.owner || ''}`)
          .join(',');
        const cardKey = `lidcard:${box.id}:${box.name}:${box.shelf}:${rackOf(box)}:${rows}x${cols}:${st.selectedPos ?? ''}:${slotSig}`;
        const cardTex = getTex(cardKey, () => makeLidReferenceCardCanvas(box, st.docs, st.selectedPos));
        // QuadZ faces +Z; rotating +90° around X makes it face -Y (with top at z = +baseD, bottom at hinge z = 0)
        const cardM = mat4Mul(
          hingePivot,
          mat4Mul(mat4Translate(0, -0.004, baseD / 2), mat4Mul(mat4RotateX(Math.PI / 2), mat4TRS(0, 0, 0, innerW + 0.03, innerD + 0.03, 1))),
        );
        drawMesh(quadZ, cardM, [1, 1, 1, 1], { tex: cardTex });

        // Floating dark coordinate pills A..I (left & right) and 1..9 (front rim) matching image_3.png
        for (let r = 0; r < rows; r++) {
          const wz = -innerD / 2 + (r + 0.5) * cell;
          const letter = rowName(r);
          pills.push({ pos: [-(baseW / 2 + 0.14), baseH * 0.72, wz], text: letter, dark: true });
          pills.push({ pos: [baseW / 2 + 0.14, baseH * 0.72, wz], text: letter, dark: true });
        }
        for (let c = 0; c < cols; c++) {
          const wx = -innerW / 2 + (c + 0.5) * cell;
          pills.push({ pos: [wx, baseH * 0.88, baseD / 2 + 0.06], text: String(c + 1), dark: true });
        }
      } else {
        // ════════════════════════════════════════════════════════════════
        // SCENE A: 3D FREEZER CABINET + SLIDING RACKS + TELESCOPING DRAWERS (image.png & image_2.png)
        // ════════════════════════════════════════════════════════════════
        const shelves = Math.min(12, Math.max(1, st.activeFreezer.shelves));
        const numRacks = Math.min(12, Math.max(1, st.rackCount));
        const bpd = Math.min(12, Math.max(1, st.boxesPerDrawer));

        const rackW = 0.43;
        const rackGap = 0.035;
        const rackLen = Math.min(2.40, Math.max(0.96, 0.415 * bpd));
        const drawerH = Math.min(0.37, 1.50 / shelves);
        const headerH = 0.15;
        const rackH = shelves * drawerH + headerH + 0.05;

        const cavW = numRacks * rackW + (numRacks + 1) * rackGap + 0.06;
        const cavH = rackH + 0.08;
        const cavD = rackLen + 0.14;
        const cavBottomY = 0.54;
        const wallT = 0.17;
        const fzW = cavW + wallT * 2;
        const fzD = cavD + wallT;

        if (!st.rackOnly) {
          // ── 1. Caster wheels ──
          const wheelCol: [number, number, number, number] = [0.15, 0.18, 0.22, 1];
          for (const [wx, wz] of [
            [-fzW * 0.38, -0.18],
            [fzW * 0.38, -0.18],
            [-fzW * 0.38, -fzD + 0.22],
            [fzW * 0.38, -fzD + 0.22],
          ]) {
            const wm = mat4Mul(mat4Translate(wx, 0.075, wz), mat4Mul(mat4RotateZ(Math.PI / 2), mat4TRS(0, 0, 0, 0.15, 0.08, 0.15)));
            drawMesh(cylinder, wm, wheelCol);
          }

          // ── 2. Lower compressor skirt & louver vent grille ──
          const baseH = 0.36;
          const baseCenterY = 0.14 + baseH / 2;
          const baseM = mat4TRS(0, baseCenterY, -fzD / 2 - 0.01, fzW - 0.04, baseH, fzD - 0.02);
          gl.enable(gl.CULL_FACE);
          gl.cullFace(gl.FRONT);
          drawMesh(roundedBox, baseM, outlineInk, { mode: 1, outline: 0.018 });
          gl.cullFace(gl.BACK);
          drawMesh(roundedBox, baseM, [0.97, 0.98, 0.99, 1]);
          gl.disable(gl.CULL_FACE);
          // Dark horizontal seam between base and insulated body
          drawBoxWithEdges(0, 0.515, -fzD / 2, fzW - 0.01, 0.022, fzD + 0.005, outlineInk, null);
          // Front compressor louver panel
          drawMesh(quadZ, mat4TRS(0, baseCenterY - 0.01, 0.005, cavW * 0.86, baseH * 0.72, 1), [1, 1, 1, 1], { tex: louverTex });

          // ── 3. Hollow Insulated Freezer Body with Cel-Shaded Outline ──
          const bodyH = cavH + wallT * 1.65;
          const bodyMidY = 0.525 + bodyH / 2;
          // Back-face cel-outline shell around outer insulated body
          const outerShellM = mat4TRS(0, bodyMidY, -fzD / 2, fzW, bodyH, fzD);
          gl.enable(gl.CULL_FACE);
          gl.cullFace(gl.FRONT);
          drawMesh(roundedBox, outerShellM, outlineInk, { mode: 1, outline: 0.022 });
          gl.disable(gl.CULL_FACE);

          const bodyWhite: [number, number, number, number] = [0.98, 0.985, 0.995, 1];
          // Left, Right, Top, Bottom-deck, Back insulated walls (leaving doorway z=0 hollow!)
          drawMesh(roundedBox, mat4TRS(-(cavW / 2 + wallT / 2), bodyMidY, -fzD / 2, wallT, bodyH, fzD), bodyWhite);
          drawMesh(roundedBox, mat4TRS(cavW / 2 + wallT / 2, bodyMidY, -fzD / 2, wallT, bodyH, fzD), bodyWhite);
          drawMesh(roundedBox, mat4TRS(0, cavBottomY + cavH + (bodyH - (cavBottomY - 0.525 + cavH)) / 2, -fzD / 2, fzW, bodyH - (cavBottomY - 0.525 + cavH), fzD), bodyWhite);
          drawBoxWithEdges(0, 0.525 + (cavBottomY - 0.525) / 2, -fzD / 2, cavW + 0.04, cavBottomY - 0.525, fzD, bodyWhite, null);
          drawMesh(roundedBox, mat4TRS(0, bodyMidY, -fzD + wallT / 2, fzW, bodyH, wallT), bodyWhite);

          // Frosty inner cavity liner panels
          drawMesh(quadZ, mat4TRS(0, cavBottomY + cavH / 2, -cavD + 0.01, cavW, cavH, 1), [1, 1, 1, 1], { tex: frostTex });
          drawMesh(
            quadZ,
            mat4Mul(mat4Translate(cavW / 2 - 0.005, cavBottomY + cavH / 2, -cavD / 2), mat4Mul(mat4RotateY(-Math.PI / 2), mat4TRS(0, 0, 0, cavD, cavH, 1))),
            [1, 1, 1, 1],
            { tex: frostTex },
          );
          drawMesh(
            quadZ,
            mat4Mul(mat4Translate(-cavW / 2 + 0.005, cavBottomY + cavH / 2, -cavD / 2), mat4Mul(mat4RotateY(Math.PI / 2), mat4TRS(0, 0, 0, cavD, cavH, 1))),
            [1, 1, 1, 1],
            { tex: frostTex },
          );

          // Slate-grey rubber magnetic doorway gasket around z = 0
          const gasketCol: [number, number, number, number] = [0.33, 0.38, 0.44, 1];
          const gW = 0.065;
          const gZ = 0.012;
          drawBoxWithEdges(0, cavBottomY + cavH + gW / 2 - 0.01, gZ, cavW + gW * 2, gW, 0.045, gasketCol, null);
          drawBoxWithEdges(0, cavBottomY - gW / 2 + 0.01, gZ, cavW + gW * 2, gW, 0.045, gasketCol, null);
          drawBoxWithEdges(-(cavW / 2 + gW / 2 - 0.01), cavBottomY + cavH / 2, gZ, gW, cavH, 0.045, gasketCol, null);
          drawBoxWithEdges(cavW / 2 + gW / 2 - 0.01, cavBottomY + cavH / 2, gZ, gW, cavH, 0.045, gasketCol, null);

          // ── 4. Swing-Open Right-Hinged Insulated Door with Frost Panel ──
          // Hinge at (x = +fzW/2 - 0.04, z = 0.02); when open (doorOpen=1) swings +106° around Y so inner frost faces camera!
          const doorPivot = mat4Mul(mat4Translate(fzW / 2 - 0.03, bodyMidY, 0.03), mat4RotateY(anim.doorOpen * 1.84));
          const doorShellM = mat4Mul(doorPivot, mat4TRS(-fzW / 2 + 0.03, 0, 0.075, fzW * 0.96, bodyH * 0.96, 0.14));
          gl.enable(gl.CULL_FACE);
          gl.cullFace(gl.FRONT);
          drawMesh(roundedBox, doorShellM, outlineInk, { mode: 1, outline: 0.022 });
          gl.cullFace(gl.BACK);
          drawMesh(roundedBox, doorShellM, bodyWhite);
          gl.disable(gl.CULL_FACE);

          // Door inner rubber gasket + frosty snowflake panel (on -Z side of closed door -> faces viewer when swung open!)
          const dW = fzW * 0.84;
          const dH = bodyH * 0.84;
          const gasketDoorM = mat4Mul(doorPivot, mat4TRS(-fzW / 2 + 0.03, 0, -0.002, dW + 0.09, dH + 0.09, 0.035));
          drawMesh(unitBox.solid, gasketDoorM, gasketCol);
          const frostDoorM = mat4Mul(
            doorPivot,
            mat4Mul(mat4Translate(-fzW / 2 + 0.03, 0, -0.022), mat4Mul(mat4RotateY(Math.PI), mat4TRS(0, 0, 0, dW - 0.03, dH - 0.03, 1))),
          );
          drawMesh(quadZ, frostDoorM, [1, 1, 1, 1], { tex: frostTex });

          // ── 5. Left Foreground White Lab Utility Cart (matches image.png / image_2.png) ──
          const cartX = -(fzW / 2 + 0.72);
          const cartZ = 0.55;
          const cartW = 0.72;
          const cartD = 0.86;
          for (const sy of [0.32, 1.02]) {
            const sm = mat4TRS(cartX, sy, cartZ, cartW, 0.045, cartD);
            gl.enable(gl.CULL_FACE);
            gl.cullFace(gl.FRONT);
            drawMesh(unitBox.solid, sm, outlineInk, { mode: 1, outline: 0.01 });
            gl.disable(gl.CULL_FACE);
            drawBoxWithEdges(cartX, sy, cartZ, cartW, 0.045, cartD, [0.98, 0.99, 1, 1], outlineInk);
          }
          for (const [lx, lz] of [
            [cartX - cartW * 0.44, cartZ - cartD * 0.44],
            [cartX + cartW * 0.44, cartZ - cartD * 0.44],
            [cartX - cartW * 0.44, cartZ + cartD * 0.44],
            [cartX + cartW * 0.44, cartZ + cartD * 0.44],
          ]) {
            drawBoxWithEdges(lx, 0.54, lz, 0.032, 0.98, 0.032, [0.78, 0.82, 0.87, 1], null, 0.5);
            drawMesh(cylinder, mat4Mul(mat4Translate(lx, 0.035, lz), mat4Mul(mat4RotateZ(Math.PI / 2), mat4TRS(0, 0, 0, 0.065, 0.03, 0.065))), wheelCol);
          }

          // Floating dark "-80 °C freezer" callout pill
          pills.push({
            pos: [-(cavW * 0.18), cavBottomY + cavH + 0.18, -0.36],
            text: st.activeFreezer.name || `${st.activeFreezer.temp || '−80 °C'} freezer`,
            dark: true,
            large: true,
          });
        }

        // ── 6. Side-by-Side Sliding Stainless-Steel Racks & Telescoping Drawers ──
        const steelCol: [number, number, number, number] = [0.80, 0.83, 0.87, 1];
        const steelDark: [number, number, number, number] = [0.68, 0.72, 0.78, 1];
        const steelEdge: [number, number, number, number] = [0.50, 0.55, 0.62, 1];
        const boxBlue: [number, number, number, number] = [0.36, 0.61, 0.90, 1];
        const boxEdge: [number, number, number, number] = [0.20, 0.39, 0.66, 1];

        for (let r = 1; r <= numRacks; r++) {
          if (st.rackOnly && r !== st.openRack) continue;
          const isRackOut = (st.stage === 'rack' || st.stage === 'drawer') && st.openRack === r;
          const rackHov = anim.hoverKey === `rack:${r}`;
          const targetRackPull = isRackOut ? 1 : rackHov && st.stage === 'freezer' ? 0.11 : 0;
          anim.rackPull[r] = damp(anim.rackPull[r] ?? 0, targetRackPull, 10, dt);
          if (Math.abs(anim.rackPull[r] - targetRackPull) > 0.001) moving = true;

          const rx = st.rackOnly
            ? 0
            : -cavW / 2 + 0.03 + rackGap * r + rackW * (r - 0.5);
          // zBack goes from -cavD + 0.08 inside cavity to +0.02 when pulled completely out
          const zBack = (-rackLen - 0.03) * (1 - anim.rackPull[r]) + 0.02 * anim.rackPull[r];
          const zFront = zBack + rackLen;
          const zMid = (zBack + zFront) / 2;
          const rackBaseY = cavBottomY + 0.02;

          // Rack top plate & bottom frame
          drawBoxWithEdges(rx, rackBaseY + shelves * drawerH + 0.015, zMid, rackW, 0.024, rackLen, steelCol, steelEdge, 0.55);
          drawBoxWithEdges(rx, rackBaseY + 0.01, zMid, rackW, 0.018, rackLen, steelDark, steelEdge, 0.5);
          // Back plate
          drawBoxWithEdges(rx, rackBaseY + (shelves * drawerH) / 2, zBack + 0.012, rackW, shelves * drawerH, 0.022, steelDark, steelEdge, 0.45);

          // Open-sided vertical stanchions (front, middle, back) so cryo boxes inside remain visible from the side!
          const postW = 0.024;
          for (const sx of [-1, 1]) {
            const px = rx + sx * (rackW / 2 - postW / 2);
            for (const pz of [zBack + postW / 2, zMid, zFront - postW / 2]) {
              drawBoxWithEdges(px, rackBaseY + (shelves * drawerH) / 2, pz, postW, shelves * drawerH, postW, steelCol, steelEdge, 0.6);
            }
            // Horizontal shelf divider rails along both sides
            for (let sIdx = 1; sIdx < shelves; sIdx++) {
              const ry = rackBaseY + sIdx * drawerH;
              drawBoxWithEdges(px, ry, zMid, postW, 0.022, rackLen, steelCol, steelEdge, 0.55);
            }
          }

          // Top front "Rack r" yellow label header & wire handle
          const headY = rackBaseY + shelves * drawerH + headerH / 2 + 0.02;
          drawBoxWithEdges(rx, headY, zFront - 0.014, rackW, headerH, 0.028, rackHov ? [0.86, 0.90, 0.96, 1] : steelCol, steelEdge, 0.6);
          const rackTex = getTex(`rack:${r}:${isRackOut ? 1 : 0}`, () => makeRackLabelCanvas(`Rack ${r}`, isRackOut));
          drawMesh(quadZ, mat4TRS(rx, headY, zFront + 0.002, rackW * 0.86, headerH * 0.76, 1), [1, 1, 1, 1], { tex: rackTex });
          drawWireHandle(rx, rackBaseY + shelves * drawerH + headerH + 0.032, zFront - 0.09, rackW * 0.46, 0.065);

          const rackBoxes = st.unitBoxes.filter((b) => rackOf(b) === r);
          if (!isRackOut) {
            hits.push({
              kind: 'rack',
              rack: r,
              min: [rx - rackW / 2, rackBaseY, zFront - 0.28],
              max: [rx + rackW / 2, rackBaseY + rackH, zFront + 0.06],
              hint: `Rack ${r} · ${rackBoxes.length} ${rackBoxes.length === 1 ? 'box' : 'boxes'} — click to slide out`,
            });
          } else {
            // Depth slot markers along bottom-left of the pulled-out rack: "1 · front", "2", … (image.png)
            const slotPitch = (rackLen - 0.12) / bpd;
            for (let si = 0; si < bpd; si++) {
              // Slot 1 is frontmost (zFront - 0.5*slotPitch), Slot bpd is backmost
              const sz = zFront - 0.06 - (si + 0.5) * slotPitch;
              pills.push({
                pos: [rx - rackW / 2 - 0.08, rackBaseY - 0.06, sz],
                text: si === 0 ? '1 · front' : String(si + 1),
              });
            }
          }

          // ── Stacked Drawers 1 (top) … shelves (bottom) inside Rack r ──
          for (let d = 1; d <= shelves; d++) {
            const dKey = r * 32 + d;
            const isDrawerOut = isRackOut && st.stage === 'drawer' && st.openShelf === d;
            const drawerHov = anim.hoverKey === `drawer:${r}:${d}`;
            const targetDPull = isDrawerOut ? 1 : drawerHov && isRackOut ? 0.09 : 0;
            anim.drawerPull[dKey] = damp(anim.drawerPull[dKey] ?? 0, targetDPull, 11, dt);
            if (Math.abs(anim.drawerPull[dKey] - targetDPull) > 0.001) moving = true;

            const dyBottom = rackBaseY + (shelves - d) * drawerH + 0.018;
            const dFaceH = drawerH - 0.026;
            const dPullZ = anim.drawerPull[dKey] * Math.min(1.25, rackLen * 0.53);
            const dzBack = zBack + 0.03 + dPullZ;
            const dzFront = zFront + 0.012 + dPullZ;
            const dzMid = (dzBack + dzFront) / 2;
            const dLen = dzFront - dzBack;

            // Drawer sheet-metal bottom & low side walls
            if (isRackOut || anim.rackPull[r] > 0.03) {
              drawBoxWithEdges(rx, dyBottom + 0.008, dzMid, rackW - 0.045, 0.014, dLen, steelCol, steelEdge, 0.5);
              for (const sx of [-1, 1]) {
                drawBoxWithEdges(
                  rx + sx * ((rackW - 0.045) / 2 - 0.008),
                  dyBottom + dFaceH * 0.24,
                  dzMid,
                  0.014,
                  dFaceH * 0.42,
                  dLen,
                  steelCol,
                  steelEdge,
                  0.5,
                );
              }
            }

            // Drawer front faceplate + yellow label + lower wire handle
            const faceY = dyBottom + dFaceH / 2;
            drawBoxWithEdges(
              rx,
              faceY,
              dzFront - 0.012,
              rackW - 0.018,
              dFaceH,
              0.024,
              drawerHov ? [0.87, 0.91, 0.97, 1] : steelCol,
              steelEdge,
              0.6,
            );

            const dBoxes = rackBoxes.filter((b) => b.shelf === d);
            const slots = drawerSlots(dBoxes, bpd);
            const activeSlot = st.activeBox ? slots.findIndex((b) => b?.id === st.activeBox?.id) : -1;
            const occSig = slots.map((b) => (b ? '1' : '0')).join('');
            const dTex = getTex(`drawer:${d}:${occSig}:${activeSlot}`, () =>
              makeDrawerLabelCanvas(d, slots.map(Boolean), activeSlot),
            );
            drawMesh(quadZ, mat4TRS(rx, faceY + dFaceH * 0.08, dzFront + 0.002, (rackW - 0.03) * 0.85, dFaceH * 0.62, 1), [1, 1, 1, 1], {
              tex: dTex,
            });
            drawWireHandle(rx, dyBottom + dFaceH * 0.14, dzFront, (rackW - 0.04) * 0.52, 0.052);

            if (isRackOut) {
              hits.push({
                kind: 'drawer',
                rack: r,
                shelf: d,
                min: [rx - rackW / 2, dyBottom, dzFront - 0.05],
                max: [rx + rackW / 2, dyBottom + dFaceH, dzFront + 0.07],
                hint: isDrawerOut
                  ? `Drawer ${d} (Shelf ${d}) — click to push back in`
                  : `Drawer ${d} (Shelf ${d}) · ${dBoxes.length}/${bpd} boxes — click to pull out`,
              });
              // Side rail of an un-pulled drawer also pulls that drawer out when clicked
              if (!isDrawerOut) {
                hits.push({
                  kind: 'drawer',
                  rack: r,
                  shelf: d,
                  min: [rx - rackW / 2, dyBottom, zBack + 0.04],
                  max: [rx + rackW / 2, dyBottom + dFaceH, dzFront - 0.05],
                  hint: `Drawer ${d} (Shelf ${d}) · ${dBoxes.length}/${bpd} boxes — click to pull out`,
                });
              }
            }

            // ── Cryo Boxes (and Ghost Empty Slots) inside Drawer d ──
            if (isRackOut || anim.rackPull[r] > 0.04) {
              const slotCount = Math.min(12, slots.length);
              const pitch = (dLen - 0.08) / slotCount;
              const bw = rackW - 0.085;
              const bd = pitch - 0.032;
              const bh = dFaceH * 0.78;
              for (let si = 0; si < slotCount; si++) {
                // Slot 0 = frontmost (nearest dzFront), Slot 3 = backmost
                const bz = dzFront - 0.045 - (si + 0.5) * pitch;
                const by = dyBottom + 0.016 + bh / 2;
                const b = slots[si];
                if (b) {
                  const boxHov = anim.hoverKey === `box:${b.id}`;
                  const lift = boxHov && isDrawerOut ? 0.035 : 0;
                  const fillCol: [number, number, number, number] = boxHov ? [0.44, 0.68, 0.96, 1] : boxBlue;
                  drawBoxWithEdges(rx, by + lift, bz, bw, bh, bd, fillCol, boxEdge);

                  // Top cryo-box grid & white sticker
                  const topTex = getTex(`boxtop:${b.id}:${b.name}:${b.rows}x${b.cols}`, () => makeCryoBoxTopCanvas(b.name, b.rows, b.cols));
                  drawMesh(
                    quadZ,
                    mat4Mul(mat4Translate(rx, by + bh / 2 + 0.002 + lift, bz), mat4Mul(mat4RotateX(-Math.PI / 2), mat4TRS(0, 0, 0, bw * 0.96, bd * 0.96, 1))),
                    [1, 1, 1, 1],
                    { tex: topTex },
                  );

                  // Side white sticker ("Box 1" / "0/81") on -X face (visible to camera!) and +X face
                  const taken = filled(b);
                  const cap = capacity(b);
                  const sideTex = getTex(`boxside:${b.id}:${b.name}:${taken}/${cap}`, () => makeCryoBoxSideCanvas(b.name, taken, cap));
                  drawMesh(
                    quadZ,
                    mat4Mul(mat4Translate(rx - bw / 2 - 0.002, by + lift, bz), mat4Mul(mat4RotateY(-Math.PI / 2), mat4TRS(0, 0, 0, bd * 0.92, bh * 0.84, 1))),
                    [1, 1, 1, 1],
                    { tex: sideTex },
                  );

                  if (isDrawerOut) {
                    hits.push({
                      kind: 'box',
                      box: b,
                      rack: r,
                      shelf: d,
                      min: [rx - bw / 2, dyBottom, bz - bd / 2],
                      max: [rx + bw / 2, by + bh / 2 + 0.05, bz + bd / 2],
                      hint: `${b.name} (${taken}/${cap} tubes) — click to open box`,
                    });
                  }
                } else {
                  const slotHov = anim.hoverKey === `slot:${r}:${d}:${si + 1}`;
                  transparentQueue.push(() => {
                    const gm = mat4TRS(rx, by * 0.99, bz, bw * 0.96, bh * 0.88, bd * 0.94);
                    drawMesh(
                      unitBox.solid,
                      gm,
                      slotHov ? [0.38, 0.68, 0.98, 0.34] : [0.92, 0.96, 1.0, 0.16],
                    );
                    drawMesh(
                      unitBox.edges,
                      gm,
                      slotHov ? [0.15, 0.48, 0.94, 0.85] : [0.75, 0.82, 0.90, 0.42],
                      { mode: 2 },
                    );
                  });
                  if (isDrawerOut && !st.readOnly) {
                    hits.push({
                      kind: 'empty-slot',
                      rack: r,
                      shelf: d,
                      depth: si + 1,
                      min: [rx - bw / 2, dyBottom, bz - bd / 2],
                      max: [rx + bw / 2, by + bh / 2, bz + bd / 2],
                      hint: `Empty slot ${si === 0 ? '1 · front' : si + 1} in Drawer ${d} — click to add a cryo box here`,
                    });
                  }
                }
              }
            }
          }
        }
      }

      // Draw translucent ghost box slots last with depth read-only
      if (transparentQueue.length) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        for (const fn of transparentQueue) fn();
        gl.depthMask(true);
        gl.disable(gl.BLEND);
      }

      anim.hits = hits;

      // ── Draw crisp 2D Retina Callout Pills on HUD Canvas ──
      const ctx = hudCanvas.getContext('2d');
      if (ctx) {
        ctx.save();
        ctx.setTransform(hudDpr, 0, 0, hudDpr, 0, 0);
        ctx.clearRect(0, 0, cssW, cssH);

        for (const p of pills) {
          const sp = projectToScreen(vp, p.pos, cssW, cssH);
          if (!sp.visible || sp.x < -80 || sp.x > cssW + 80 || sp.y < -40 || sp.y > cssH + 40) continue;

          const fontPx = p.large ? 13.5 : 12;
          ctx.font = `${p.dark ? 700 : 650} ${fontPx}px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
          const tw = ctx.measureText(p.text).width;
          const padH = p.large ? 13 : p.text.length === 1 ? 8 : 10;
          const pw = Math.max(p.text.length === 1 ? 24 : 28, tw + padH * 2);
          const ph = p.large ? 30 : 24;
          const rx = sp.x - pw / 2;
          const ry = sp.y - ph / 2;

          ctx.save();
          ctx.shadowColor = 'rgba(15, 23, 42, 0.18)';
          ctx.shadowBlur = 8;
          ctx.shadowOffsetY = 2;
          ctx.fillStyle = p.dark ? '#23272f' : '#ffffff';
          ctx.beginPath();
          ctx.roundRect(rx, ry, pw, ph, p.large ? 9 : 7);
          ctx.fill();
          ctx.restore();

          if (!p.dark) {
            ctx.strokeStyle = 'rgba(15, 23, 42, 0.10)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(rx, ry, pw, ph, 7);
            ctx.stroke();
          }

          ctx.fillStyle = p.dark ? '#f8fafc' : '#1e293b';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(p.text, sp.x, sp.y + 0.5);
        }
        ctx.restore();
      }

      if (moving || anim.dragging || settleFrames > 0) {
        if (!moving && !anim.dragging) settleFrames--;
        raf = requestAnimationFrame(renderFrame);
      } else {
        running = false;
      }
    };

    const wake = () => {
      settleFrames = 6;
      if (!running) {
        running = true;
        prev = performance.now();
        raf = requestAnimationFrame(renderFrame);
      }
    };
    animRef.current.wake = wake;

    const ro = new ResizeObserver(() => wake());
    ro.observe(wrap);
    const mo = new MutationObserver(() => wake());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    wake();
    return () => {
      running = false;
      cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
      for (const tex of texCache.values()) gl.deleteTexture(tex);
      texCache.clear();
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, []);

  // ───────────── Raycast Pointer Interaction & Orbit Camera ─────────────

  const pickHit = (clientX: number, clientY: number): HitSpec | null => {
    const wrap = wrapRef.current;
    const anim = animRef.current;
    if (!wrap || !anim.invVP) return null;
    const rect = wrap.getBoundingClientRect();
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
    const nearP = unprojectPoint(anim.invVP, ndcX, ndcY, -1);
    const farP = unprojectPoint(anim.invVP, ndcX, ndcY, 1);
    let dx = farP[0] - nearP[0];
    let dy = farP[1] - nearP[1];
    let dz = farP[2] - nearP[2];
    const len = Math.hypot(dx, dy, dz) || 1;
    dx /= len;
    dy /= len;
    dz /= len;

    let best: HitSpec | null = null;
    let bestT = Infinity;
    for (const h of anim.hits) {
      const t = rayAABB(nearP, [dx, dy, dz], h.min, h.max);
      if (t !== null && t < bestT) {
        bestT = t;
        best = h;
      }
    }
    return best;
  };

  const hitKey = (h: HitSpec | null): string => {
    if (!h) return '';
    if (h.kind === 'rack') return `rack:${h.rack}`;
    if (h.kind === 'drawer') return `drawer:${h.rack}:${h.shelf}`;
    if (h.kind === 'box') return `box:${h.box.id}`;
    if (h.kind === 'empty-slot') return `slot:${h.rack}:${h.shelf}:${h.depth}`;
    if (h.kind === 'well') return `well:${h.pos}`;
    return h.kind;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    animRef.current.dragging = true;
    animRef.current.moved = false;
    animRef.current.downX = e.clientX;
    animRef.current.downY = e.clientY;
    animRef.current.wake();
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const anim = animRef.current;
    if (anim.dragging) {
      const dx = e.clientX - anim.downX;
      const dy = e.clientY - anim.downY;
      if (Math.hypot(dx, dy) > 5) anim.moved = true;
      if (anim.moved) {
        anim.yawOffset = Math.min(1.15, Math.max(-1.15, anim.yawOffset - dx * 0.0065));
        anim.pitchOffset = Math.min(0.65, Math.max(-0.32, anim.pitchOffset + dy * 0.0055));
        anim.downX = e.clientX;
        anim.downY = e.clientY;
        anim.wake();
        return;
      }
    }
    const h = pickHit(e.clientX, e.clientY);
    const nextKey = hitKey(h);
    if (anim.hoverKey !== nextKey) {
      anim.hoverKey = nextKey;
      anim.wake();
    }
    setHoverHint(h?.hint ?? null);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const anim = animRef.current;
    const wasDrag = anim.moved;
    anim.dragging = false;
    anim.moved = false;
    anim.wake();
    if (wasDrag) return;

    const h = pickHit(e.clientX, e.clientY);
    if (!h) return;
    const st = stateRef.current;
    if (h.kind === 'rack') {
      st.onChangeStage({ stage: 'rack', rack: h.rack });
    } else if (h.kind === 'drawer') {
      if (st.stage === 'drawer' && st.openRack === h.rack && st.openShelf === h.shelf) {
        st.onChangeStage({ stage: 'rack', rack: h.rack });
      } else {
        st.onChangeStage({ stage: 'drawer', rack: h.rack, shelf: h.shelf });
      }
    } else if (h.kind === 'box') {
      st.onChangeStage({ stage: 'box', rack: h.rack, shelf: h.shelf, box: h.box });
    } else if (h.kind === 'empty-slot') {
      st.onRequestNewBox({ freezer: st.activeFreezer.id, shelf: h.shelf, rack: h.rack, depth: h.depth });
    } else if (h.kind === 'well') {
      const now = performance.now();
      const isDouble = anim.lastClickWell === h.pos && now - anim.lastClickTime < 360;
      anim.lastClickWell = h.pos;
      anim.lastClickTime = now;
      st.onSelectPos(h.pos);
      if (isDouble && st.activeBox && !st.activeBox.slots[h.pos] && !st.readOnly) {
        st.onRequestPutTube(st.activeBox, h.pos);
      }
    }
  };

  const onWheel = (e: ReactWheelEvent<HTMLCanvasElement>) => {
    if (!e.ctrlKey && !e.metaKey && Math.abs(e.deltaY) < 40) return;
    e.preventDefault();
    const anim = animRef.current;
    anim.zoomScale = Math.min(1.55, Math.max(0.68, anim.zoomScale * (e.deltaY > 0 ? 1.07 : 0.93)));
    anim.wake();
  };

  return (
    <div ref={wrapRef} className={`gc-vf3d ${hoverHint ? 'is-hovering' : ''}`}>
      <canvas
        ref={glCanvasRef}
        className="gc-vf3d-gl"
        aria-label={`3D virtual freezer view of ${activeFreezer.name}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={() => {
          animRef.current.dragging = false;
          if (animRef.current.hoverKey) {
            animRef.current.hoverKey = '';
            animRef.current.wake();
          }
          setHoverHint(null);
        }}
        onWheel={onWheel}
      />
      <canvas ref={hudCanvasRef} className="gc-vf3d-hud" aria-hidden="true" />

      {/* Top-left floating pill toolbar matching reference screenshots */}
      <div className="gc-vf3d-pillbar">
        <button type="button" className="gc-vf3d-pillbtn" onClick={onToggle2D}>
          <Table2 /> 2D map
        </button>

        {stage === 'box' ? (
          <>
            <span className="gc-vf3d-sep" aria-hidden="true" />
            <button
              type="button"
              className="gc-vf3d-pillbtn"
              onClick={() => onChangeStage({ stage: 'drawer', rack: activeBox ? rackOf(activeBox) : openRack, shelf: activeBox?.shelf ?? openShelf })}
            >
              <ChevronLeft /> Close box
            </button>
            <span className="gc-vf3d-sep" aria-hidden="true" />
            <button
              type="button"
              className="gc-vf3d-pillbtn"
              onClick={() => onChangeStage({ stage: 'rack', rack: activeBox ? rackOf(activeBox) : openRack })}
            >
              <FreezerRackIcon /> View rack
            </button>
          </>
        ) : stage === 'drawer' ? (
          <>
            <span className="gc-vf3d-sep" aria-hidden="true" />
            <button type="button" className="gc-vf3d-pillbtn" onClick={() => onChangeStage({ stage: 'rack', rack: openRack })}>
              <ChevronLeft /> Close drawer
            </button>
            <span className="gc-vf3d-sep" aria-hidden="true" />
            <button
              type="button"
              className={`gc-vf3d-pillbtn ${rackOnly ? 'is-active' : ''}`}
              aria-pressed={rackOnly}
              onClick={() => setRackOnly((v) => !v)}
            >
              <FreezerRackIcon /> Rack only
            </button>
          </>
        ) : stage === 'rack' ? (
          <>
            <span className="gc-vf3d-sep" aria-hidden="true" />
            <button
              type="button"
              className="gc-vf3d-pillbtn"
              onClick={() => {
                setRackOnly(false);
                onChangeStage({ stage: 'freezer' });
              }}
            >
              <ChevronLeft /> Close rack
            </button>
            <span className="gc-vf3d-sep" aria-hidden="true" />
            <button
              type="button"
              className={`gc-vf3d-pillbtn ${rackOnly ? 'is-active' : ''}`}
              aria-pressed={rackOnly}
              onClick={() => setRackOnly((v) => !v)}
            >
              <FreezerRackIcon /> Rack only
            </button>
          </>
        ) : (
          <>
            <span className="gc-vf3d-sep" aria-hidden="true" />
            <button type="button" className="gc-vf3d-pillbtn" onClick={() => onChangeStage({ stage: 'rack', rack: openRack })}>
              <FreezerRackIcon /> Pull out Rack {openRack}
            </button>
          </>
        )}
      </div>

      {/* Multi-freezer quick switcher pill when notebook has >1 freezer */}
      {freezers.length > 1 && stage !== 'box' && (
        <div className="gc-vf3d-freezers" role="tablist" aria-label="Choose freezer">
          {freezers.map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={f.id === activeFreezer.id}
              className={`gc-vf3d-fztab ${f.id === activeFreezer.id ? 'is-active' : ''}`}
              onClick={() => onSelectFreezer(f.id)}
            >
              {f.name}
            </button>
          ))}
        </div>
      )}

      {/* Top-right floating help + camera reset pill */}
      <div className="gc-vf3d-pillbar is-right">
        <button
          type="button"
          className={`gc-vf3d-iconbtn ${showHelp ? 'is-active' : ''}`}
          aria-label="How to use 3D freezer"
          title="How to use 3D freezer"
          onClick={() => setShowHelp((v) => !v)}
        >
          <HelpCircle />
        </button>
        <button type="button" className="gc-vf3d-iconbtn" aria-label="Reset 3D view" title="Reset 3D view" onClick={resetCamera}>
          <RotateCcw />
        </button>
      </div>

      {showHelp && (
        <div className="gc-vf3d-help">
          <strong>3D Virtual Freezer</strong>
          <span>
            1. Click a <b>Rack</b> inside the freezer to slide it out. 2. Click a <b>Drawer</b> to pull it out. 3. Click a blue{' '}
            <b>Cryo Box</b> to flip open its lid (or click an empty slot to add a box). 4. Click any <b>well or tube</b> to inspect or place a stock. Drag anywhere to orbit.
          </span>
        </div>
      )}

      {/* Bottom caption & hover status */}
      <div className="gc-vf3d-caption">
        {hoverHint ? (
          <span>{hoverHint}</span>
        ) : stage === 'box' && activeBox ? (
          <span>
            <strong>{activeBox.name}</strong> · Rack {rackOf(activeBox)} › Drawer {activeBox.shelf}
          </span>
        ) : stage === 'drawer' ? (
          <span>
            <strong>{activeFreezer.name}</strong> · Rack {openRack} › Drawer {openShelf} pulled out
            {!readOnly && (
              <button
                type="button"
                className="gc-vf3d-inline-add"
                onClick={() => onRequestNewBox({ freezer: activeFreezer.id, shelf: openShelf, rack: openRack })}
              >
                <Plus /> New cryo box
              </button>
            )}
          </span>
        ) : stage === 'rack' ? (
          <span>
            <strong>{activeFreezer.name}</strong> · Rack {openRack} — click a drawer to pull it out
          </span>
        ) : (
          <span>
            <strong>{activeFreezer.name}</strong> — click a rack inside the doorway to slide it out
          </span>
        )}
      </div>

      {!webglReady && (
        <div className="gc-vf3d-fallback">
          <p>3D preview is unavailable in this browser. Switch to the 2D map below to manage your boxes and tubes.</p>
        </div>
      )}
    </div>
  );
}
