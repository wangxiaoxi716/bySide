import { planeTransform, transformPoint, validQuad } from './plane-geometry.mjs';
import { mulH } from './calibration-homography.mjs';
import { findDots, refineBoardLattice } from './calibration-detection.mjs';
import { calibrateProjector, composeMappings, labelCoarse, matchFine, undistortPoint } from './calibration-projector.mjs';
import { BOARD_CORNERS, LAN_BOARD_MM, createCellSampler } from './lan-ttt-vision.mjs';

export function fitLanBoard(reference, geometry, blank, coarseDots, fineDots) {
  const { cameraId, cameraWidth, cameraHeight, widthMm, heightMm } = reference;
  if (blank.width !== cameraWidth || blank.height !== cameraHeight) throw new Error('摄像头画幅已变化，请重新取图');
  const fit = calibrateProjector(coarseDots, fineDots, { camW: cameraWidth, camH: cameraHeight });
  if (fit.fineCount < 24 || fit.rmsPx > 3) throw new Error('投影点阵拟合残差过大，请减少反光或调整相机');
  const raw = reference.corners.map(({ x, y }) => ({ x: x * cameraWidth, y: y * cameraHeight }));
  const mm = [{x: 0, y: 0}, {x: widthMm, y: 0}, {x: widthMm, y: heightMm}, {x: 0, y: heightMm}];
  let refinedCorners = 0;
  if (reference.kind === 'q12') {
    const gray = new Uint8Array(cameraWidth * cameraHeight);
    for (let i = 0; i < gray.length; i++) {
      const offset = i * 4;
      gray[i] = (77 * blank.data[offset] + 150 * blank.data[offset + 1] + 29 * blank.data[offset + 2]) >> 8;
    }
    const refinement = refineBoardLattice(gray, cameraWidth, cameraHeight, planeTransform(mm, raw), 11, 8, 15);
    if (refinement && refinement.rms <= 2.5) {
      for (let i = 0; i < mm.length; i++) raw[i] = transformPoint(refinement.H, mm[i]);
      refinedCorners = refinement.used;
    }
  }
  const mmToReference = planeTransform(mm, raw.map(p => undistortPoint(p, cameraWidth / 2, cameraHeight / 2, fit.k1)));
  const centerOffset = [1, 0, (widthMm - LAN_BOARD_MM) / 2, 0, 1, (heightMm - LAN_BOARD_MM) / 2, 0, 0, 1];
  const mmToCamera = mulH(mmToReference, centerOffset);
  const mmToProjector = composeMappings(mmToCamera, fit.H_cam_proj);
  const projected = BOARD_CORNERS.map(point => transformPoint(mmToProjector, point));
  if (!validQuad(projected, .012) || projected.some(p => p.x < .01 || p.x > .99 || p.y < .01 || p.y > .99)) {
    throw new Error('180 mm 棋盘超出投影范围，请把标定板移到投影中部');
  }
  const profile = { cameraId, cameraWidth, cameraHeight, geometry, mmToCamera, mmToProjector,
    k1: fit.k1, rmsPx: fit.rmsPx, matchedDots: fit.fineCount, refinedCorners };
  createCellSampler(profile);
  return profile;
}

export function stableFineDots(previous, current, coarseTransform) {
  const a = matchFine(previous, coarseTransform).pairs;
  const b = matchFine(current, coarseTransform).pairs;
  const byIndex = new Map(a.map(pair => [pair.idx, pair.cam]));
  const stable = b.filter(({ idx, cam }) => {
    const prior = byIndex.get(idx);
    return prior && Math.hypot(cam.x - prior.x, cam.y - prior.y) <= 2;
  });
  if (stable.length < Math.max(24, Math.ceil(.85 * Math.min(a.length, b.length)))) return null;
  return stable.map(pair => pair.cam);
}

export async function captureLanCalibration({ reference, geometry, takeFrame, setStage, check }) {
  setStage('blank');
  const blank = await takeFrame(650);
  async function dots(stage, coarseTransform) {
    setStage(stage);
    let previous;
    for (let attempt = 0; attempt < 5; attempt++) {
      check();
      const frame = await takeFrame(attempt === 0 ? 540 : 285);
      const observed = findDots(frame, blank);
      if (previous && coarseTransform) {
        const matched = stableFineDots(previous, observed, coarseTransform);
        if (matched) return matched;
      } else if (previous?.length === 9 && observed.length === 9 &&
          observed.every(p => previous.some(q => Math.hypot(p.x - q.x, p.y - q.y) <= 2))) {
        return observed;
      }
      previous = observed;
    }
    throw new Error(stage === 'coarse'
      ? `粗点阵找到 ${previous?.length || 0}/9 个光点。请让点阵落在同一平整桌面且避开反光后重试。`
      : `细点阵检测到 ${previous?.length || 0} 个光斑，稳定匹配不足。请检查投影范围与室内光线。`);
  }
  const coarse = await dots('coarse');
  const fine = await dots('fine', labelCoarse(coarse).H);
  return fitLanBoard(reference, geometry, blank, coarse, fine);
}
