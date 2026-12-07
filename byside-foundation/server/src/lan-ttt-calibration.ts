import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';

const id = 'default';
type Point = { x: number; y: number };
type Geometry = [number, number, number, number, number, boolean];
type Camera = { cameraId: string; cameraWidth: number; cameraHeight: number };
type Reference = Camera & { corners: Point[]; widthMm: number; heightMm: number; kind: 'q12' | 'rectangle' };
type Profile = Camera & {
  id: string; geometry: Geometry; mmToCamera: number[]; mmToProjector: number[];
  k1: number; rmsPx: number; matchedDots: number; refinedCorners: number; verified: boolean;
};
type CalibrationJob = { id: string; reference: Reference; expiresAt: number };
type Inspection = { phase: string; index?: number; frames: number; sequence: number; cells: { kind: string; darkFraction: number; centerOffset: number | null }[] };
type Renderer = {
  id: string; geometry: Geometry; camera: Camera | null; status: string; inspection: Inspection | null;
  stage: string | null; seen: number;
};

const finite = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d-]{36}$/.test(value);
function camera(value: unknown): Camera | null {
  const v = object(value);
  if (!v || typeof v.cameraId !== 'string' || !/^[0-9a-f]{16}$/.test(v.cameraId) ||
      !finite(v.cameraWidth, 160, 4096) || !finite(v.cameraHeight, 120, 2160) ||
      !Number.isInteger(v.cameraWidth) || !Number.isInteger(v.cameraHeight)) return null;
  return { cameraId: v.cameraId, cameraWidth: v.cameraWidth, cameraHeight: v.cameraHeight };
}

function geometry(value: unknown): Geometry | null {
  if (!Array.isArray(value) || value.length !== 6 || !finite(value[0], 200, 8192) || !finite(value[1], 150, 8192) ||
      !finite(value[2], .25, 5) || !finite(value[3], -40000, 40000) || !finite(value[4], -40000, 40000) ||
      typeof value[5] !== 'boolean') return null;
  return [...value] as Geometry;
}

function same(a: unknown, b: unknown) { return JSON.stringify(a) === JSON.stringify(b); }

function reference(value: Record<string, unknown>): Reference {
  const source = camera(value), { corners, widthMm, heightMm, kind } = value;
  if (!source || !Array.isArray(corners) || corners.length !== 4 || !corners.every(p => p && finite(p.x, 0, 1) && finite(p.y, 0, 1)) ||
      !finite(widthMm, 40, 650) || !finite(heightMm, 40, 650) ||
      (kind !== 'rectangle' && kind !== 'q12') || (kind === 'q12' && (widthMm !== 150 || heightMm !== 105))) {
    throw new BadRequestException('标定尺寸或相机四角无效');
  }
  const points = corners.map(p => ({ x: p.x as number, y: p.y as number }));
  const cross = points.map((a, i) => {
    const b = points[(i + 1) % 4], c = points[(i + 2) % 4];
    return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
  });
  if (!cross.every(n => n > .001) && !cross.every(n => n < -.001)) throw new BadRequestException('请沿矩形边依次选择四角');
  return { ...source, corners: points, widthMm, heightMm, kind };
}

function matrix(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === 9 && value.every(n => finite(n, -100000, 100000));
}

function inspection(value: unknown): Inspection | null {
  const v = object(value);
  if (!v || typeof v.phase !== 'string' || !finite(v.frames, 0, 3) || !finite(v.sequence, 1, Number.MAX_SAFE_INTEGER) ||
      !Array.isArray(v.cells) || v.cells.length !== 9) return null;
  const cells = v.cells.map(object);
  if (cells.some(c => !c || typeof c.kind !== 'string' || !['clear', 'stone', 'occluded'].includes(c.kind) ||
      !finite(c.darkFraction, 0, 1) || (c.centerOffset !== null && !finite(c.centerOffset, 0, 50)))) return null;
  return { phase: v.phase.slice(0, 30), frames: v.frames, sequence: v.sequence, index: finite(v.index, 0, 8) ? v.index : undefined,
    cells: cells as Inspection['cells'] };
}

export class LanTicTacToeCalibration {
  readonly changes = new Subject<void>();
  private job?: CalibrationJob;
  private profile?: Profile;
  private renderer?: Renderer;
  private trial = false;
  private notice = '';
  constructor(private readonly db: PrismaClient) {}

  async onModuleInit() {
    const record = await this.db.lanTicTacToeCalibration.findUnique({ where: { id } });
    if (record) this.profile = JSON.parse(record.profile);
  }

  private output() {
    return this.renderer && Date.now() - this.renderer.seen <= 5300 ? this.renderer : undefined;
  }

  private activeJob() {
    return this.job && this.job.expiresAt > Date.now() ? this.job : undefined;
  }

  state() {
    const renderer = this.output(), job = this.activeJob(), profile = this.profile;
    const applicable = Boolean(profile && renderer && same(camera(profile), renderer.camera) &&
      same(profile.geometry, renderer.geometry));
    return { renderer: renderer ? {
      id: renderer.id, fullscreen: renderer.geometry[5], camera: renderer.camera,
      status: renderer.status, inspection: renderer.inspection, stage: renderer.stage,
    } : null, profile: profile ?? null, applicable, job: job ?? null, trial: this.trial,
    notice: this.job && !job ? '校准等待超时，请重试' : this.notice };
  }

  begin(input: Record<string, unknown>) {
    const renderer = this.output();
    if (!renderer?.geometry[5]) throw new ServiceUnavailableException('请先打开 RDK 的全屏投影输出');
    if (this.activeJob()) throw new ConflictException('正在校准，请稍等');
    const source = reference(input);
    if (renderer.camera && !same(camera(source), renderer.camera)) throw new ConflictException('摄像头来源或分辨率已变化，请重取标定画面');
    this.job = { id: randomUUID(), reference: source, expiresAt: Date.now() + 24000 };
    this.notice = '';
    this.trial = false;
    this.changes.next();
  }

  setTrial(enabled: unknown) {
    if (typeof enabled !== 'boolean') throw new BadRequestException('识别测试开关无效');
    if (enabled && (!this.state().applicable || this.activeJob())) throw new ConflictException('请先完成当前摄像头和投影仪的标定');
    this.trial = enabled;
    this.changes.next();
  }

  async verify(profileId: unknown) {
    if (!this.profile || this.profile.id !== profileId || !this.state().applicable || this.activeJob()) {
      throw new ConflictException('标定档案不可用，请重新校准');
    }
    const profile = { ...this.profile, verified: true };
    await this.save(profile);
    this.trial = false;
    this.changes.next();
  }

  private async save(profile: Profile) {
    const data = { profile: JSON.stringify(profile) };
    await this.db.lanTicTacToeCalibration.upsert({ where: { id }, create: data, update: data });
    this.profile = profile;
  }

  async report(input: Record<string, unknown>) {
    const g = geometry(input.geometry);
    if (!g || !uuid(input.rendererId)) throw new BadRequestException('投影输出标识或尺寸无效');
    const current = this.output();
    if (current && current.id !== input.rendererId) return false;
    this.renderer = {
      id: input.rendererId, geometry: g, camera: camera(input.camera),
      status: typeof input.status === 'string' ? input.status.slice(0, 140) : '',
      stage: typeof input.stage === 'string' ? input.stage.slice(0, 35) : null,
      inspection: inspection(input.inspection), seen: Date.now(),
    };
    const job = this.activeJob();
    if (job && input.jobId === job.id) {
      if (typeof input.error === 'string') {
        this.notice = input.error.slice(0, 150);
        this.job = undefined;
      } else if (input.profile) {
        const p = object(input.profile);
        const source = camera(p);
        if (!p || !source || !g[5] || !same(camera(job.reference), source) || !same(p.geometry, g) ||
            !matrix(p.mmToCamera) || !matrix(p.mmToProjector) || !finite(p.k1, -.00001, .00001) ||
            !finite(p.rmsPx, 0, 3) || !finite(p.matchedDots, 24, 81) || !finite(p.refinedCorners, 0, 88)) {
          throw new BadRequestException('标定结果质量或设备几何不匹配');
        }
        await this.save({ ...source, id: job.id, geometry: g, mmToCamera: p.mmToCamera,
          mmToProjector: p.mmToProjector, k1: p.k1, rmsPx: p.rmsPx, matchedDots: p.matchedDots,
          refinedCorners: p.refinedCorners, verified: false });
        this.trial = true;
        this.notice = '已生成标定档案，请用尺核对棋盘边长并逐格试放黑子';
        this.job = undefined;
      }
    }
    this.changes.next();
    return true;
  }

  physicalReady(rendererId: unknown) {
    const state = this.state();
    return state.renderer?.id === rendererId && state.applicable && state.profile?.verified && !state.job && !state.trial;
  }
}
