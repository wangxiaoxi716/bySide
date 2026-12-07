// Adapted from the project’s 视觉标定 reference implementation.
// 标定管线：粗/细点阵匹配、单应拟合、k1 径向畸变、标定档存取。
// 区块内的纯函数不依赖 DOM，便于仿真测试。
import {
  applyH, solveHomography, evalResiduals, invertH, mulH,
} from './calibration-homography.mjs';


// 点阵规格（投影仪归一化坐标，0..1）。粗点阵用于定方向，细点阵用于精度。
export const COARSE_SPEC = { n: 3, margin: 0.22 };
export const FINE_SPEC = { n: 9, margin: 0.055 };

export function gridPoints(spec, axis = 1) {
  const { n, margin } = spec;
  const pts = [];
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const u = margin + (i * (1 - 2 * margin)) / (n - 1);
      const v = margin + (j * (1 - 2 * margin)) / (n - 1);
      // 粗点阵角点尺寸编码：(0,0) 双倍半径，(2,0) 1.45 倍
      let mul = 1;
      if (spec === COARSE_SPEC) {
        if (i === 0 && j === 0) mul = 2.0;
        else if (i === 2 && j === 0) mul = 1.45;
      }
      pts.push({ i, j, u, v, mul });
    }
  }
  return pts;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// 3×3 粗点阵定标：用面积最大的两个点（(0,0) 双倍、(2,0) 1.45 倍）确定方向。
// 不依赖凸包（噪声下外框点数不稳定）：以 AB 为第一行方向，取最远侧两点作底行角点，
// 两种左右次序各拟合一次，取 9 点匹配残差更小的解。
export function labelCoarse(dots) {
  if (!dots || dots.length !== 9) {
    throw new Error(`粗点阵应检测到 9 个点，实际 ${dots ? dots.length : 0} 个。请确认投影窗口全屏、摄像头能看到整个投影画面。`);
  }
  const sorted = [...dots].sort((a, b) => b.area - a.area);
  const A = sorted[0];
  const B = sorted[1];
  const restMedian = median(sorted.slice(2).map((d) => d.area));
  if (!(A.area > B.area * 1.25 && B.area > restMedian * 1.3)) {
    throw new Error('粗点阵标记点识别失败（点面积差异不明显），请调低环境光或靠近投影面后重试。');
  }
  const ux = B.x - A.x, uy = B.y - A.y;
  const abLen = Math.hypot(ux, uy);
  if (abLen < 2) {
    throw new Error('两个标记点距离过近，粗点阵识别失败，请调整摄像头视角后重试。');
  }
  const dx = ux / abLen, dy = uy / abLen;
  const sideOf = (p) => dx * (p.y - A.y) - dy * (p.x - A.x);
  const alongOf = (p) => dx * (p.x - A.x) + dy * (p.y - A.y);
  const others = dots.filter((d) => d !== A && d !== B);
  const side = median(others.map(sideOf)) >= 0 ? 1 : -1;
  // 远侧 3 点即底行；底行两端才是角点（透视下最远的两点不一定是角点）
  const bottom = others
    .map((p) => ({ p, s: sideOf(p) * side, t: alongOf(p) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, 3)
    .sort((a, b) => a.t - b.t);
  const left = bottom[0].p;
  const right = bottom[bottom.length - 1].p;
  const coarseGrid = gridPoints(COARSE_SPEC);
  const corner = [coarseGrid[0], coarseGrid[2], coarseGrid[8], coarseGrid[6]];

  function tryOrder(C, D) {
    const src = corner.map((g) => ({ x: g.u, y: g.v }));
    const dst = [A, B, C, D].map((p) => ({ x: p.x, y: p.y }));
    const { H } = solveHomography(src, dst);
    const pred = coarseGrid.map((g) => ({ u: g.u, v: g.v, p: applyH(H, g.u, g.v) }));
    const pairs = [];
    const used = new Set();
    for (const d of dots) {
      let best = -1, bestD = Infinity;
      for (let k = 0; k < pred.length; k++) {
        const dd = Math.hypot(pred[k].p[0] - d.x, pred[k].p[1] - d.y);
        if (dd < bestD) { bestD = dd; best = k; }
      }
      if (best < 0 || used.has(best)) return null;
      used.add(best);
      pairs.push({ idx: best, proj: { x: pred[best].u, y: pred[best].v }, cam: { x: d.x, y: d.y }, dist: bestD });
    }
    if (pairs.length !== 9) return null;
    const fit = solveHomography(pairs.map((p) => p.proj), pairs.map((p) => p.cam));
    return { fit, pairs };
  }

  const cands = [tryOrder(right, left), tryOrder(left, right)].filter(Boolean);
  if (!cands.length) {
    throw new Error('粗点阵匹配失败（点位置无法对应 3×3 网格），请调整摄像头视角后重试。');
  }
  cands.sort((a, b) => a.fit.rms - b.fit.rms);
  const best = cands[0];
  const cams = best.pairs.map((p) => p.cam);
  const nn = cams.map((p, i) => {
    let m = Infinity;
    for (let j = 0; j < cams.length; j++) {
      if (j !== i) m = Math.min(m, Math.hypot(cams[j].x - p.x, cams[j].y - p.y));
    }
    return m;
  });
  const spacing = median(nn);
  if (!(spacing > 0) || best.fit.rms > spacing * 0.25) {
    throw new Error('粗点阵匹配残差过大，请确认摄像头画面完整后重试。');
  }
  return { H: best.fit.H, pairs: best.pairs, rms: best.fit.rms };
}

// 9×9 细点阵：按粗点阵预测位置做贪心最近邻匹配。
export function matchFine(dots, H0) {
  const grid = gridPoints(FINE_SPEC);
  const pred = grid.map((g) => applyH(H0, g.u, g.v));
  const dists = [];
  for (let j = 0; j < 9; j++) {
    for (let i = 0; i < 8; i++) {
      const a = pred[j * 9 + i], b = pred[j * 9 + i + 1];
      dists.push(Math.hypot(b[0] - a[0], b[1] - a[1]));
    }
  }
  for (let i = 0; i < 9; i++) {
    for (let j = 0; j < 8; j++) {
      const a = pred[j * 9 + i], b = pred[(j + 1) * 9 + i];
      dists.push(Math.hypot(b[0] - a[0], b[1] - a[1]));
    }
  }
  const spacing = median(dists);
  const maxDist = spacing * 0.35;
  const cand = [];
  for (let di = 0; di < dots.length; di++) {
    for (let pi = 0; pi < pred.length; pi++) {
      const d = Math.hypot(pred[pi][0] - dots[di].x, pred[pi][1] - dots[di].y);
      if (d <= maxDist) cand.push({ di, pi, d });
    }
  }
  cand.sort((a, b) => a.d - b.d);
  const usedD = new Set(), usedP = new Set();
  const pairs = [];
  for (const c of cand) {
    if (usedD.has(c.di) || usedP.has(c.pi)) continue;
    usedD.add(c.di);
    usedP.add(c.pi);
    const g = grid[c.pi];
    pairs.push({
      proj: { x: g.u, y: g.v },
      cam: { x: dots[c.di].x, y: dots[c.di].y },
      idx: c.pi,
      dist: c.d,
    });
  }
  return { pairs, spacing, gridCount: pred.length };
}

// 由粗+细点阵计算 H_cam←proj（归一化→相机像素），并估计 k1。
export function calibrateProjector(coarseDots, fineDots, opts = {}) {
  const coarse = labelCoarse(coarseDots);
  const fine = matchFine(fineDots, coarse.H);
  if (fine.pairs.length < 24) {
    throw new Error(`细点阵匹配点太少（${fine.pairs.length}/81）。请确认摄像头能看到投影画面的四角。`);
  }
  // 覆盖度：匹配点在投影坐标系中的分布范围
  const xs = fine.pairs.map((p) => p.proj.x);
  const ys = fine.pairs.map((p) => p.proj.y);
  const coverX = (Math.max(...xs) - Math.min(...xs)) / (1 - 2 * FINE_SPEC.margin);
  const coverY = (Math.max(...ys) - Math.min(...ys)) / (1 - 2 * FINE_SPEC.margin);
  if (coverX < 0.4 || coverY < 0.4) {
    throw new Error('摄像头只看到了部分投影画面，标定精度不可靠。请调整摄像头，使预览中能看到整个投影范围。');
  }
  let pairs = fine.pairs;
  let fit = solveHomography(pairs.map((p) => p.proj), pairs.map((p) => p.cam));
  // 两轮离群剔除
  for (let round = 0; round < 2; round++) {
    const { residuals } = evalResiduals(
      fit.H,
      pairs.map((p) => p.proj),
      pairs.map((p) => p.cam)
    );
    const limit = Math.max(1.0, median(residuals) * 2.5);
    const kept = pairs.filter((_, i) => residuals[i] <= limit);
    if (kept.length >= 12 && kept.length < pairs.length) {
      pairs = kept;
      fit = solveHomography(pairs.map((p) => p.proj), pairs.map((p) => p.cam));
    } else {
      break;
    }
  }
  // 单参数径向畸变：与单应矩阵交替迭代（单应会吸收部分畸变，一次性估计会明显偏小）
  let k1 = 0;
  const camW = opts.camW, camH = opts.camH;
  if (camW && camH) {
    const cx = camW / 2, cy = camH / 2;
    const rawPairs = pairs;
    const maxR2 = Math.max(...rawPairs.map((p) => {
      const dx = p.cam.x - cx, dy = p.cam.y - cy;
      return dx * dx + dy * dy;
    }));
    let kAcc = 0;
    let trialFit = fit;
    let trialPairs = rawPairs;
    for (let round = 0; round < 4; round++) {
      const k = estimateK1(trialPairs, trialFit.H, cx, cy);
      if (!Number.isFinite(k) || Math.abs(k) < 1e-12) break;
      const candK = kAcc + k;
      if (Math.abs(candK) * maxR2 >= 0.5) break;
      const up = rawPairs.map((p) => ({
        proj: p.proj,
        cam: undistortPoint(p.cam, cx, cy, candK),
      }));
      const fitU = solveHomography(up.map((p) => p.proj), up.map((p) => p.cam));
      if (!(fitU.rms < trialFit.rms)) break;
      kAcc = candK;
      trialFit = fitU;
      trialPairs = up;
    }
    if (Math.abs(kAcc) > 0 && trialFit.rms < fit.rms * 0.92) {
      k1 = kAcc;
      pairs = trialPairs;
      fit = trialFit;
    }
  }
  return {
    H_cam_proj: fit.H,
    rmsPx: fit.rms,
    k1,
    pairs,
    coverage: { x: Math.min(1, coverX), y: Math.min(1, coverY) },
    coarseRms: coarse.rms,
    fineCount: pairs.length,
  };
}

export function estimateK1(pairs, H, cx, cy) {
  let num = 0, den = 0;
  for (const p of pairs) {
    const [px, py] = applyH(H, p.proj.x, p.proj.y);
    const dxp = px - cx, dyp = py - cy;
    const rp = Math.hypot(dxp, dyp);
    if (rp < 1) continue;
    const radialRes = ((p.cam.x - px) * dxp + (p.cam.y - py) * dyp) / rp;
    num += radialRes * rp ** 3;
    den += rp ** 6;
  }
  if (den < 1e-9) return 0;
  return num / den;
}

export function undistortPoint(p, cx, cy, k1) {
  if (!k1) return { x: p.x, y: p.y };
  const dx = p.x - cx, dy = p.y - cy;
  const s = 1 / (1 + k1 * (dx * dx + dy * dy));
  return { x: cx + dx * s, y: cy + dy * s };
}

// 合成毫米→投影仪归一化坐标的单应矩阵
export function composeMappings(H_cam_mm, H_cam_proj) {
  const inv = invertH(H_cam_proj);
  if (!inv) throw new Error('投影→相机单应矩阵不可逆');
  return mulH(inv, H_cam_mm);
}
