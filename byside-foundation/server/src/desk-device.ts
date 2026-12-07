import { BadRequestException, Body, Controller, ForbiddenException, Get, Inject, Injectable, Module, OnModuleDestroy, Patch, Post, Req, Res, ServiceUnavailableException, Sse } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { distinctUntilChanged, map, merge, Subject, timer } from 'rxjs';

const MAX_FRAME_BYTES = 2_000_000;
const CAMERA_IDLE_MS = 8000;
const FRAME_AGE_MS = 1500;
const CAPTURE_TIMEOUT_MS = 6000;
const OUTPUT_LEASE_MS = 6000;
const FRAME_HEADER_END = Buffer.from('\r\n\r\n');
const TARGETS = ['marker', 'blue-tag', 'stone'] as const;
type Target = typeof TARGETS[number];
type Point = { x: number; y: number };
type OutputReport = {
  revision: number;
  status: string;
  point: Point | null;
  calibrated: boolean;
  calibrationActive?: boolean;
  dot?: Point | null;
  handledCalibration?: number;
};

// FFmpeg's multipart format gives the exact length, including any embedded JPEG thumbnail.
export function readMjpeg(onFrame: (jpeg: Buffer) => void) {
  let pending: Buffer = Buffer.alloc(0);
  return (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length) {
      const headerEnd = pending.indexOf(FRAME_HEADER_END);
      if (headerEnd < 0 || headerEnd > 1024) {
        if (pending.length >= 1024) pending = Buffer.alloc(0);
        return;
      }
      const size = Number(/(?:^|\r\n)content-length:\s*(\d+)/i.exec(pending.toString('ascii', 0, headerEnd))?.[1]);
      if (!Number.isSafeInteger(size) || size < 4 || size > MAX_FRAME_BYTES) {
        pending = Buffer.alloc(0);
        return;
      }
      const start = headerEnd + FRAME_HEADER_END.length;
      if (pending.length < start + size) return;
      const frame = pending.subarray(start, start + size);
      pending = pending.subarray(start + size);
      if (frame.readUInt16BE(0) === 0xffd8 && frame.readUInt16BE(frame.length - 2) === 0xffd9) onFrame(frame);
    }
  };
}

@Injectable()
class DeskCamera implements OnModuleDestroy {
  private readonly device = process.platform === 'linux' ? process.env.BYSIDE_DESK_CAMERA_DEVICE : undefined;
  readonly configured = Boolean(this.device?.startsWith('/dev/'));
  readonly cameraId = createHash('sha256').update(this.device || 'unconfigured').digest('hex').slice(0, 16);
  readonly label = process.env.BYSIDE_DESK_CAMERA_LABEL || 'RDK 摄像头';
  private child?: ChildProcess;
  private idle?: NodeJS.Timeout;
  private seq = 0;
  private lastCapture = 0;
  private retryAt = 0;
  private frame?: { jpeg: Buffer; sequence: number; received: number };

  read() {
    if (!this.configured) return;
    const now = performance.now();
    if (this.child && now - this.lastCapture > CAPTURE_TIMEOUT_MS && !this.child.killed) this.child.kill('SIGKILL');
    if (!this.child && now >= this.retryAt) this.start();
    if (this.idle) this.idle.refresh();
    else this.idle = setTimeout(() => this.stop(), CAMERA_IDLE_MS).unref();
    if (this.frame && now - this.frame.received <= FRAME_AGE_MS) return this.frame;
  }

  private start() {
    const capture = spawn('ffmpeg', [
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'v4l2', '-input_format', 'mjpeg',
      '-video_size', '1280x720', '-framerate', '30', '-i', this.device!, '-an', '-c:v', 'copy', '-f', 'mpjpeg', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    this.child = capture;
    this.lastCapture = performance.now();
    capture.stdout.on('data', readMjpeg(jpeg => {
      if (this.child !== capture || !this.idle) return;
      this.lastCapture = performance.now();
      this.frame = { jpeg, sequence: ++this.seq, received: this.lastCapture };
    }));
    const ended = () => {
      if (this.child !== capture) return;
      this.child = undefined;
      this.frame = undefined;
      this.retryAt = performance.now() + 1200;
    };
    capture.once('close', ended);
    capture.once('error', ended);
  }

  private stop() {
    clearTimeout(this.idle);
    this.idle = undefined;
    this.frame = undefined;
    this.child?.kill('SIGTERM');
  }

  onModuleDestroy() { this.stop(); }
}

export class DeskTracking {
  private settings = { enabled: false, target: 'marker' as Target, revision: 0, calibration: 0 };
  private calibrationSequence = 0;
  private lastRenderer = -Infinity;
  private output?: OutputReport;
  readonly changes = new Subject<void>();

  snapshot() {
    const online = performance.now() - this.lastRenderer < OUTPUT_LEASE_MS;
    const report = online ? this.output : undefined;
    return {
      settings: { ...this.settings },
      output: {
        online,
        status: report?.status || '',
        calibrated: Boolean(report?.calibrated),
        point: this.settings.enabled ? report?.point ?? null : null,
        calibrationActive: this.settings.enabled && Boolean(report?.calibrationActive),
        dot: this.settings.enabled ? report?.dot ?? null : null,
      },
    };
  }

  configure(update: { enabled?: boolean; target?: Target }) {
    const { enabled = this.settings.enabled, target = this.settings.target } = update;
    if (enabled !== this.settings.enabled || target !== this.settings.target) {
      this.settings = { enabled, target, revision: this.settings.revision + 1, calibration: 0 };
      this.output = undefined;
      this.changes.next();
    }
    return this.snapshot();
  }

  calibrate() {
    this.settings = { ...this.settings, enabled: true, revision: this.settings.revision + 1, calibration: ++this.calibrationSequence };
    this.output = undefined;
    this.changes.next();
    return this.snapshot();
  }

  report(report: OutputReport) {
    if (report.revision !== this.settings.revision) return false;
    this.output = report;
    this.lastRenderer = performance.now();
    if (this.settings.calibration && report.handledCalibration === this.settings.calibration) {
      this.settings = { ...this.settings, calibration: 0 };
    }
    this.changes.next();
    return true;
  }
}

function point(value: unknown): Point | null {
  if (value == null) return null;
  const candidate = value as Point;
  if ([candidate.x, candidate.y].some(entry => !Number.isFinite(entry) || entry < 0 || entry > 1)) {
    throw new BadRequestException('投影坐标无效');
  }
  return { x: candidate.x, y: candidate.y };
}

@ApiTags('桌面设备')
@Controller('desk-device')
class DeskDeviceController {
  private readonly tracking = new DeskTracking();
  constructor(@Inject(DeskCamera) private readonly camera: DeskCamera) {}

  @Get('state')
  @ApiOperation({ summary: '查询板端摄像头和投影跟踪状态' })
  state() {
    const output = process.env.BYSIDE_GAME_AUDIO_OUTPUT;
    const gameAudio = output === 'browser' || output === 'board' ? output : null;
    return { camera: { configured: this.camera.configured, label: this.camera.label }, gameAudio, ...this.tracking.snapshot() };
  }

  @Sse('events')
  @ApiOperation({ summary: '订阅板端投影位置、校准和跟踪状态' })
  events() {
    return merge(this.tracking.changes, timer(0, 2000)).pipe(
      map(() => this.state()),
      distinctUntilChanged((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      map(data => ({ type: 'desk-device.updated', data })),
    );
  }

  @Get('camera.jpg')
  @ApiOperation({ summary: '获取板端摄像头最近的一帧 JPEG' })
  frame(@Res() res: Response) {
    res.set({ 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin' });
    const frame = this.camera.read();
    if (!frame) throw new ServiceUnavailableException(this.camera.configured ? '摄像头正在连接或暂时离线' : '此端未配置板载摄像头');
    res.type('jpeg').set({ 'X-Frame-Sequence': String(frame.sequence), 'X-Camera-Id': this.camera.cameraId }).send(frame.jpeg);
  }

  @Patch('tracking')
  @ApiOperation({ summary: '开关角色跟踪或切换目标' })
  configure(@Body() body: Record<string, unknown>) {
    if (!this.camera.configured) throw new ServiceUnavailableException('此端未配置板载摄像头');
    const { enabled, target } = body;
    if ((enabled !== undefined && typeof enabled !== 'boolean') || (target !== undefined && !TARGETS.includes(target as Target))) {
      throw new BadRequestException('跟踪开关或目标无效');
    }
    this.tracking.configure({ enabled: enabled as boolean | undefined, target: target as Target | undefined });
    return this.state();
  }

  @Post('calibration')
  @ApiOperation({ summary: '在板端投影启动四点校准' })
  calibrate() {
    if (!this.camera.configured || !this.tracking.snapshot().output.online) throw new ServiceUnavailableException('板端投影或摄像头尚未连接');
    if (this.tracking.snapshot().output.calibrationActive || this.tracking.snapshot().settings.calibration) {
      throw new BadRequestException('正在校准，请稍候');
    }
    this.tracking.calibrate();
    return this.state();
  }

  @Post('renderer')
  @ApiOperation({ summary: '由 RDK 本机投影窗口汇报跟踪状态' })
  renderer(@Req() req: Request, @Body() body: Record<string, unknown>) {
    if (req.get('X-BySide-LAN') === '1') throw new ForbiddenException('只有 RDK 本机投影可以提交位置');
    if (!this.camera.configured) throw new ServiceUnavailableException('此端未配置板载摄像头');
    const { revision, status, calibrated, calibrationActive, handledCalibration } = body;
    if (!Number.isSafeInteger(revision) || typeof status !== 'string' || typeof calibrated !== 'boolean') {
      throw new BadRequestException('投影状态无效');
    }
    const accepted = this.tracking.report({
      revision: revision as number, status: status.slice(0, 160), calibrated, point: point(body.point),
      calibrationActive: calibrationActive === true, dot: point(body.dot),
      handledCalibration: Number.isSafeInteger(handledCalibration) ? handledCalibration as number : undefined,
    });
    return { accepted };
  }
}

@Module({ controllers: [DeskDeviceController], providers: [DeskCamera] })
export class DeskDeviceModule {}
