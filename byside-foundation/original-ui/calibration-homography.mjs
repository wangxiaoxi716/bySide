// Adapted from the project’s 视觉标定 reference implementation.
// 3x3 单应矩阵工具。矩阵一律行主序 [h00,h01,h02, h10,h11,h12, h20,h21,h22]。
// 命名约定：H_目标←源，即 H 把「源」坐标映射为「目标」坐标。

export function applyH(h, x, y) {
  const w = h[6] * x + h[7] * y + h[8];
  const iw = Math.abs(w) > 1e-12 ? 1 / w : 0;
  return [(h[0] * x + h[1] * y + h[2]) * iw, (h[3] * x + h[4] * y + h[5]) * iw];
}

export function applyHW(h, x, y) {
  return [
    h[0] * x + h[1] * y + h[2],
    h[3] * x + h[4] * y + h[5],
    h[6] * x + h[7] * y + h[8],
  ];
}

export function mulH(A, B) {
  const r = new Array(9);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      r[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j];
    }
  }
  return r;
}

// 左乘 diag(sx, sy, 1)
export function scaleH(h, sx, sy = 1) {
  return [
    h[0] * sx, h[1] * sx, h[2] * sx,
    h[3] * sy, h[4] * sy, h[5] * sy,
    h[6], h[7], h[8],
  ];
}

export function invertH(h) {
  const a = h[0], b = h[1], c = h[2];
  const d = h[3], e = h[4], f = h[5];
  const g = h[6], k = h[7], l = h[8];
  const A = e * l - f * k;
  const B = f * g - d * l;
  const C = d * k - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-14 || !Number.isFinite(det)) return null;
  const id = 1 / det;
  return [
    A * id, (c * k - b * l) * id, (b * f - c * e) * id,
    B * id, (a * l - c * g) * id, (c * d - a * f) * id,
    C * id, (b * g - a * k) * id, (a * e - b * d) * id,
  ];
}

function normalizePoints(pts) {
  const n = pts.length;
  let mx = 0, my = 0;
  for (const p of pts) { mx += p.x; my += p.y; }
  mx /= n; my /= n;
  let md = 0;
  for (const p of pts) md += Math.hypot(p.x - mx, p.y - my);
  md /= n;
  const s = md > 1e-9 ? Math.SQRT2 / md : 1;
  return {
    T: [s, 0, -s * mx, 0, s, -s * my, 0, 0, 1],
    Ti: [1 / s, 0, mx, 0, 1 / s, my, 0, 0, 1],
    pts: pts.map((p) => ({ x: (p.x - mx) * s, y: (p.y - my) * s })),
  };
}

// 循环 Jacobi：求对称矩阵特征分解。A 为 n*n（会被修改）。
function jacobiEigen(A, n) {
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i++) V[i * n + i] = 1;
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) off += A[p * n + q] * A[p * n + q];
    }
    if (off < 1e-26) break;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = A[p * n + q];
        if (Math.abs(apq) < 1e-16) continue;
        const app = A[p * n + p];
        const aqq = A[q * n + q];
        const theta = (aqq - app) / (2 * apq);
        const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = A[k * n + p];
          const akq = A[k * n + q];
          A[k * n + p] = c * akp - s * akq;
          A[k * n + q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = A[p * n + k];
          const aqk = A[q * n + k];
          A[p * n + k] = c * apk - s * aqk;
          A[q * n + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = V[k * n + p];
          const vkq = V[k * n + q];
          V[k * n + p] = c * vkp - s * vkq;
          V[k * n + q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const values = new Float64Array(n);
  for (let i = 0; i < n; i++) values[i] = A[i * n + i];
  return { values, V };
}

export function evalResiduals(H, src, dst) {
  const residuals = new Array(src.length);
  let ss = 0;
  for (let i = 0; i < src.length; i++) {
    const [x, y] = applyH(H, src[i].x, src[i].y);
    const dx = x - dst[i].x;
    const dy = y - dst[i].y;
    const d = Math.hypot(dx, dy);
    residuals[i] = d;
    ss += d * d;
  }
  return { residuals, rms: Math.sqrt(ss / Math.max(1, src.length)) };
}

function canonicalScale(h) {
  let maxAbs = 0;
  for (let i = 0; i < 9; i++) maxAbs = Math.max(maxAbs, Math.abs(h[i]));
  if (maxAbs < 1e-16 || !Number.isFinite(maxAbs)) return null;
  const out = h.map((v) => v / maxAbs);
  return out;
}

function ensureFiniteH(h) {
  if (!h || h.some((v) => !Number.isFinite(v))) return null;
  return canonicalScale(h);
}

// 归一化 DLT 最小二乘。src/dst: [{x,y}...]，n≥4。
export function solveHomography(src, dst, { prune = false } = {}) {
  if (!src || !dst || src.length < 4 || src.length !== dst.length) {
    throw new Error('单应矩阵至少需要 4 对点');
  }
  const ns = normalizePoints(src);
  const nd = normalizePoints(dst);
  const n = src.length;
  const A = new Float64Array(2 * n * 9);
  for (let k = 0; k < n; k++) {
    const x = ns.pts[k].x, y = ns.pts[k].y;
    const u = nd.pts[k].x, v = nd.pts[k].y;
    let r = 2 * k * 9;
    A[r] = x; A[r + 1] = y; A[r + 2] = 1;
    A[r + 6] = -u * x; A[r + 7] = -u * y; A[r + 8] = -u;
    r += 9;
    A[r + 3] = x; A[r + 4] = y; A[r + 5] = 1;
    A[r + 6] = -v * x; A[r + 7] = -v * y; A[r + 8] = -v;
  }
  const N = new Float64Array(81);
  for (let r = 0; r < 2 * n; r++) {
    const o = r * 9;
    for (let i = 0; i < 9; i++) {
      const a = A[o + i];
      if (a === 0) continue;
      for (let j = i; j < 9; j++) N[i * 9 + j] += a * A[o + j];
    }
  }
  for (let i = 0; i < 9; i++) for (let j = 0; j < i; j++) N[i * 9 + j] = N[j * 9 + i];
  const { values, V } = jacobiEigen(N, 9);
  let mi = 0;
  for (let i = 1; i < 9; i++) if (values[i] < values[mi]) mi = i;
  const hn = new Float64Array(9);
  for (let i = 0; i < 9; i++) hn[i] = V[i * 9 + mi];
  let H = mulH(nd.Ti, mulH(Array.from(hn), ns.T));
  H = ensureFiniteH(H);
  if (!H) throw new Error('单应矩阵求解失败（点共线或退化）');
  let { residuals, rms } = evalResiduals(H, src, dst);
  if (prune && n > 6) {
    const sorted = [...residuals].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const limit = Math.max(1e-6, median * 2.5);
    const keepSrc = [], keepDst = [];
    for (let i = 0; i < n; i++) {
      if (residuals[i] <= limit) {
        keepSrc.push(src[i]);
        keepDst.push(dst[i]);
      }
    }
    if (keepSrc.length >= 4 && keepSrc.length < n) {
      const out = solveHomography(keepSrc, keepDst);
      return { ...out, pruned: n - keepSrc.length };
    }
  }
  return { H, residuals, rms };
}

// 确保在给定角点处齐次坐标 w>0（CSS matrix3d 会裁掉 w≤0 的部分）。
