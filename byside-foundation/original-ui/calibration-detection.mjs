// Adapted from the project’s 视觉标定 reference implementation.
// 图像检测：投影绿点（帧差分 + 连通域）、棋盘格 X 角点局部鞍点细化。
import { applyH, solveHomography, evalResiduals } from './calibration-homography.mjs';

let _stack = new Int32Array(1024);
let _raw = new Float32Array(0);
let _tmp = new Float32Array(0);
let _score = new Float32Array(0);
let _mask = new Uint8Array(0);

export function findDots(frame, blank, opts = {}) {
  const {
    threshold = 28,
    minArea = 20,
    maxAreaRatio = 0.01,
    minFill = 0.55,
    minAspect = 0.5,
    maxAspect = 1.9,
    roi = null,
  } = opts;
  const w = frame.width, h = frame.height;
  if (!blank || blank.width !== w || blank.height !== h) return [];
  const f = frame.data, b = blank.data;
  const n = w * h;
  if (_raw.length < n) {
    _raw = new Float32Array(n);
    _tmp = new Float32Array(n);
    _score = new Float32Array(n);
    _mask = new Uint8Array(n);
  }
  // 投影光是加色的：取 R/G/B 三通道增量的最大值。绿色纯度（G-max(R,B)）在
  // 饱和白纸（G 已封顶）和暖色木面（R 占优）上都会失效；最大通道增量不挑背景。
  // 先统计整帧中位增量，抵消相机自动曝光的整体漂移。
  const hist = [new Int32Array(511), new Int32Array(511), new Int32Array(511)];
  let samples = 0;
  for (let y = 0; y < h; y += 8) {
    const row = y * w;
    for (let x = 0; x < w; x += 8) {
      const o = (row + x) * 4;
      hist[0][f[o] - b[o] + 255]++;
      hist[1][f[o + 1] - b[o + 1] + 255]++;
      hist[2][f[o + 2] - b[o + 2] + 255]++;
      samples++;
    }
  }
  const med = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    let acc = 0;
    for (let k = 0; k < 511; k++) {
      acc += hist[ch][k];
      if (acc * 2 >= samples) { med[ch] = k - 255; break; }
    }
  }
  const raw = _raw, tmp = _tmp, score = _score, mask = _mask;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const s0 = f[o] - b[o] - med[0];
    const s1 = f[o + 1] - b[o + 1] - med[1];
    const s2 = f[o + 2] - b[o + 2] - med[2];
    raw[i] = s0 > s1 ? (s0 > s2 ? s0 : s2) : (s1 > s2 ? s1 : s2);
  }
  // 3×3 盒式平滑：抑制 JPEG 压缩/自动曝光抖动在棋盘黑白边缘的亮斑
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      tmp[i] = (raw[x > 0 ? i - 1 : i] + raw[i] + raw[x < w - 1 ? i + 1 : i]) / 3;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const i = y * w + x;
      score[i] = (tmp[y > 0 ? i - w : i] + tmp[i] + tmp[y < h - 1 ? i + w : i]) / 3;
    }
  }
  mask.fill(0, 0, n);
  const rx0 = roi ? Math.max(0, Math.floor(roi.x0)) : 0;
  const ry0 = roi ? Math.max(0, Math.floor(roi.y0)) : 0;
  const rx1 = roi ? Math.min(w - 1, Math.ceil(roi.x1)) : w - 1;
  const ry1 = roi ? Math.min(h - 1, Math.ceil(roi.y1)) : h - 1;
  for (let y = ry0; y <= ry1; y++) {
    const row = y * w;
    for (let x = rx0; x <= rx1; x++) {
      const i = row + x;
      if (score[i] > threshold) mask[i] = 1;
    }
  }
  if (_stack.length < n) _stack = new Int32Array(n);
  const maxArea = Math.max(64, n * maxAreaRatio);
  const dots = [];
  for (let start = 0; start < n; start++) {
    if (mask[start] !== 1) continue;
    let sp = 0;
    _stack[sp++] = start;
    mask[start] = 0;
    let area = 0, sx = 0, sy = 0;
    let minX = w, maxX = 0, minY = h, maxY = 0;
    while (sp > 0) {
      const idx = _stack[--sp];
      const x = idx % w, y = (idx / w) | 0;
      area++; sx += x; sy += y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0 && mask[idx - 1] === 1) { mask[idx - 1] = 0; _stack[sp++] = idx - 1; }
      if (x + 1 < w && mask[idx + 1] === 1) { mask[idx + 1] = 0; _stack[sp++] = idx + 1; }
      if (y > 0 && mask[idx - w] === 1) { mask[idx - w] = 0; _stack[sp++] = idx - w; }
      if (y + 1 < h && mask[idx + w] === 1) { mask[idx + w] = 0; _stack[sp++] = idx + w; }
    }
    if (area < minArea || area > maxArea) continue;
    const bw = maxX - minX + 1, bh = maxY - minY + 1;
    const fill = area / (bw * bh);
    if (fill < minFill) continue;
    const aspect = bw / bh;
    if (aspect < minAspect || aspect > maxAspect) continue;
    // 用亮度增量加权质心：二值掩膜在亮背景边缘的取舍不对称，
    // 权重正比于投影光覆盖度，与背景明暗/颜色无关。
    let wsum = 0, wx = 0, wy = 0;
    const px0 = Math.max(0, minX - 2), px1 = Math.min(w - 1, maxX + 2);
    const py0 = Math.max(0, minY - 2), py1 = Math.min(h - 1, maxY + 2);
    for (let yy = py0; yy <= py1; yy++) {
      const row = yy * w;
      for (let xx = px0; xx <= px1; xx++) {
        const wt = score[row + xx] - threshold * 0.3;
        if (wt > 0) { wsum += wt; wx += wt * (xx + 0.5); wy += wt * (yy + 0.5); }
      }
    }
    dots.push({
      x: wsum > 0 ? wx / wsum : sx / area,
      y: wsum > 0 ? wy / wsum : sy / area,
      area,
      bw,
      bh,
      fill,
      aspect,
    });
  }
  return dots;
}

function lineIntersect(a, b, c, d) {
  const rx = b[0] - a[0], ry = b[1] - a[1];
  const sx = d[0] - c[0], sy = d[1] - c[1];
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-9) return null;
  const t = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / den;
  return { x: a[0] + t * rx, y: a[1] + t * ry };
}

// 棋盘格 X 角点亚像素细化：四象限灰度质心的两条对角线交点。
export function refineCorner(gray, W, H, cx, cy, radius = 10, minContrast = 10) {
  let x = cx, y = cy;
  let lastScore = 0;
  for (let pass = 0; pass < 3; pass++) {
    const r = Math.max(3, Math.round(radius * (1 - pass * 0.22)));
    // 偶数宽窗口（左右各 r 列）在整数角点上严格对称；奇数宽会因一侧多一列引入 0.25px 系统偏置。
    const xc = Math.round(x), yc = Math.round(y);
    const x0 = Math.max(1, xc - r);
    const x1 = Math.min(W - 2, xc + r - 1);
    const y0 = Math.max(1, yc - r);
    const y1 = Math.min(H - 2, yc + r - 1);
    if (x1 - x0 + 1 < 6 || y1 - y0 + 1 < 6) return null;
    const qSum = [0, 0, 0, 0], qCnt = [0, 0, 0, 0];
    for (let yy = y0; yy <= y1; yy++) {
      const row = yy * W;
      for (let xx = x0; xx <= x1; xx++) {
        const q = (xx + 0.5 < x ? 0 : 1) + (yy + 0.5 < y ? 0 : 2);
        qSum[q] += gray[row + xx];
        qCnt[q]++;
      }
    }
    for (let q = 0; q < 4; q++) {
      if (!qCnt[q]) return null;
      qSum[q] /= qCnt[q];
    }
    const diagA = qSum[0] + qSum[3];
    const diagB = qSum[1] + qSum[2];
    const bright = diagA >= diagB ? [0, 3] : [1, 2];
    const dark = diagA >= diagB ? [1, 2] : [0, 3];
    const score = Math.min(qSum[bright[0]], qSum[bright[1]]) - Math.max(qSum[dark[0]], qSum[dark[1]]);
    if (score < minContrast) return null;
    const mid = (qSum[0] + qSum[1] + qSum[2] + qSum[3]) / 4;
    const cent = [[0, 0], [0, 0], [0, 0], [0, 0]];
    const wsum = [0, 0, 0, 0];
    for (let yy = y0; yy <= y1; yy++) {
      const row = yy * W;
      for (let xx = x0; xx <= x1; xx++) {
        const q = (xx + 0.5 < x ? 0 : 1) + (yy + 0.5 < y ? 0 : 2);
        const g = gray[row + xx];
        const isBright = q === bright[0] || q === bright[1];
        const wgt = isBright ? Math.max(0, g - mid) : Math.max(0, mid - g);
        cent[q][0] += wgt * (xx + 0.5);
        cent[q][1] += wgt * (yy + 0.5);
        wsum[q] += wgt;
      }
    }
    for (let q = 0; q < 4; q++) {
      if (wsum[q] < 1e-6) return null;
      cent[q][0] /= wsum[q];
      cent[q][1] /= wsum[q];
    }
    const p = lineIntersect(cent[bright[0]], cent[bright[1]], cent[dark[0]], cent[dark[1]]);
    if (!p) return null;
    if (Math.hypot(p.x - x, p.y - y) > r * 1.6) return null;
    x = p.x;
    y = p.y;
    lastScore = score;
  }
  return { x, y, score: lastScore };
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// 由 4 个点选的极值内角点生成的粗略 H，自动细化整块棋盘格内角点并最小二乘重拟合。
// mm 原点 = 左上极值内角点，y 向下，x 向右，格距 squareMm。
export function refineBoardLattice(gray, W, H, H0, colsInner, rowsInner, squareMm, opts = {}) {
  const minKept = opts.minKept || Math.max(6, (colsInner * rowsInner) * 0.4);
  const mmPts = [];
  for (let j = 0; j < rowsInner; j++) {
    for (let i = 0; i < colsInner; i++) {
      mmPts.push({ x: i * squareMm, y: j * squareMm });
    }
  }
  let cur = H0;
  let kept = [];
  for (let pass = 0; pass < 2; pass++) {
    const pred = mmPts.map((p) => applyH(cur, p.x, p.y));
    const dists = [];
    for (let j = 0; j < rowsInner; j++) {
      for (let i = 0; i + 1 < colsInner; i++) {
        const a = pred[j * colsInner + i], b = pred[j * colsInner + i + 1];
        dists.push(Math.hypot(b[0] - a[0], b[1] - a[1]));
      }
    }
    for (let i = 0; i < colsInner; i++) {
      for (let j = 0; j + 1 < rowsInner; j++) {
        const a = pred[j * colsInner + i], b = pred[(j + 1) * colsInner + i];
        dists.push(Math.hypot(b[0] - a[0], b[1] - a[1]));
      }
    }
    const spacing = median(dists);
    if (!Number.isFinite(spacing) || spacing < 2) return null;
    const radius = Math.max(4, Math.min(20, spacing * (pass === 0 ? 0.45 : 0.32)));
    kept = [];
    for (let k = 0; k < mmPts.length; k++) {
      const [px, py] = pred[k];
      if (px < 2 || py < 2 || px >= W - 2 || py >= H - 2) continue;
      const r = refineCorner(gray, W, H, px, py, radius);
      if (!r) continue;
      if (Math.hypot(r.x - px, r.y - py) > radius * 1.5) continue;
      kept.push({ x: mmPts[k].x, y: mmPts[k].y, cx: r.x, cy: r.y, score: r.score });
    }
    if (kept.length < minKept) return null;
    let fit = solveHomography(
      kept.map((p) => ({ x: p.x, y: p.y })),
      kept.map((p) => ({ x: p.cx, y: p.cy }))
    );
    let Hcur = fit.H;
    const { residuals } = evalResiduals(
      Hcur,
      kept.map((p) => ({ x: p.x, y: p.y })),
      kept.map((p) => ({ x: p.cx, y: p.cy }))
    );
    const limit = Math.max(1.0, median(residuals) * 3);
    const filt = kept.filter((_, idx) => residuals[idx] <= limit);
    if (filt.length >= 6 && filt.length < kept.length) {
      fit = solveHomography(
        filt.map((p) => ({ x: p.x, y: p.y })),
        filt.map((p) => ({ x: p.cx, y: p.cy }))
      );
      Hcur = fit.H;
      kept = filt;
    }
    cur = Hcur;
  }
  const fit = solveHomography(
    kept.map((p) => ({ x: p.x, y: p.y })),
    kept.map((p) => ({ x: p.cx, y: p.cy }))
  );
  return {
    H: fit.H,
    rms: fit.rms,
    used: kept.length,
    total: mmPts.length,
    points: kept,
  };
}
