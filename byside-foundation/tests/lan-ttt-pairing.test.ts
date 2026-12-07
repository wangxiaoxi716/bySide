import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { LanTicTacToeCalibration } from '../server/src/lan-ttt-calibration';
import { LanTicTacToeController } from '../server/src/lan-ttt-controller';
import { LanTicTacToePairing } from '../server/src/lan-ttt-pairing';
import { LanTicTacToeAuthority } from '../server/src/lan-ttt-room';
import { LanTicTacToeSession, lanRoomRoute } from '../server/src/lan-ttt-session';

test('paired boards preflight, recover lost join response, preserve moves on retry and reopen after closure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'byside-pair-'));
  const root = resolve(__dirname, '..');
  const schema = execFileSync(join(root, 'node_modules/.bin/prisma'), ['migrate', 'diff', '--from-empty',
    '--to-schema-datamodel', join(root, 'server/prisma/schema.prisma'), '--script']);
  const camera = { cameraId: '0123456789abcdef', cameraWidth: 1280, cameraHeight: 720 };
  const geometry = [1920, 1080, 1, 0, 0, true], rendererId = '1'.repeat(36);
  const host = '10.10.34.10', guest = '10.10.34.12';
  const hostOrigin = 'http://' + host + ':4173';
  const machines = [];
  for (const id of ['a', 'b']) {
    const file = join(dir, id + '.db');
    execFileSync('sqlite3', [file], { input: schema });
    const db = new PrismaClient({ datasourceUrl: 'file:' + file });
    const authority = new LanTicTacToeAuthority(db), calibration = new LanTicTacToeCalibration(db);
    const session = new LanTicTacToeSession(db, authority, () => hostOrigin);
    const controller = new LanTicTacToeController(authority, session, calibration);
    const profile = { id, geometry, ...camera, verified: true };
    await db.lanTicTacToeCalibration.create({ data: { profile: JSON.stringify(profile) } });
    await calibration.onModuleInit();
    machines.push({ db, authority, session, calibration, controller });
  }
  const [a, b] = machines;
  try {
    await a.calibration.report({ geometry, rendererId, camera });
    a.calibration.setTrial(true);
    t.mock.method(global, 'fetch', async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname, key = (init.headers as Record<string, string>)['X-BySide-Room-Key'];
      const [, id, action] = path.match(/^\/api\/v1\/rooms\/([^/]+)(?:\/(join|events|moves))?$/)!;
      if (action === 'events') return new Response(null, { status: 503 });
      const data = init.body ? JSON.parse(String(init.body)) : null;
      const value = action === 'join' ? await a.authority.join(id, data.code, key) :
        action === 'moves' ? await a.authority.move(id, key, data) : await a.authority.read(id, key);
      return Response.json(value);
    });
    const route = () => ({ origin: 'http://' + guest + ':4173', localAddress: host });
    let dropJoinReply = true;
    const pairing = new LanTicTacToePairing(a.session, a.calibration, route, async (_origin, path, body) => {
      if (path === '/current') return b.controller.local();
      const joined = await b.controller.connect(body as Record<string, unknown>);
      if (dropJoinReply) { dropJoinReply = false; throw new Error('lost response'); }
      return joined;
    });
    await assert.rejects(pairing.start(guest), /第二台 RDK尚未收到投影端心跳，请等待投影恢复后重试/);
    await b.calibration.report({ geometry: [...geometry.slice(0, 5), false], rendererId, camera });
    await assert.rejects(pairing.start(guest), /第二台 RDK的投影已连接，请在投影端进入全屏后重试/);
    assert.equal(a.session.state(), null);
    assert.equal(a.calibration.state().trial, true);
    await b.calibration.report({ geometry, rendererId, camera });
    b.calibration.setTrial(true);
    await assert.rejects(pairing.start(guest), /lost response/);
    await Promise.all([pairing.start(guest), pairing.start(guest)]);
    const start = a.session.state()!.snapshot!;
    assert.equal(a.session.state()!.connected, true);
    assert.equal(a.calibration.state().trial, false);
    assert.equal(b.calibration.state().trial, false);
    const play = (snap: typeof start, index: number) => ({ row: Math.floor(index / 3) + 1, column: index % 3 + 1,
      source: 'physical' as const, roundId: snap.roundId, expectedRevision: snap.revision, requestId: 'move-' + index });
    await a.session.move(play(start, 4));
    await pairing.start(guest);
    const center = b.session.state()!.snapshot!;
    assert.equal(center.game.board[4], 1);
    assert.equal(center.roundId, start.roundId);
    await b.session.move(play(center, 0));
    await a.session.refresh();
    const latest = a.session.state()!.snapshot!;
    assert.deepEqual(latest.physicalCells, [4, 0]);
    assert.equal(latest.game.board[0], 2);
    await a.session.leave({ requestId: 'close', expectedRevision: latest.revision, roundId: latest.roundId });
    await b.session.refresh();
    await pairing.start(guest);
    assert.notEqual(b.session.state()!.snapshot!.roomId, start.roomId);
    assert.equal(a.session.state()!.snapshot!.game.moves.length, 0);
  } finally {
    for (const { db, session } of machines) { session.onModuleDestroy(); await db.$disconnect(); }
    await rm(dir, { recursive: true, force: true });
  }
});

test('one-click host advertises its LAN address on the peer subnet', () => {
  const address = (ip: string, prefix: number) => ({ family: 'IPv4' as const, address: ip, cidr: ip + '/' + prefix,
    netmask: '', mac: '', internal: false });
  const nics = { usb: [address('192.168.127.10', 24)], lan: [address('10.10.34.10', 28)] };
  assert.deepEqual(lanRoomRoute('10.10.34.12', nics), { origin: 'http://10.10.34.12:4173', localAddress: '10.10.34.10' });
  assert.throws(() => lanRoomRoute('10.11.34.12', nics));
  assert.throws(() => lanRoomRoute('10.10.34.10', nics));
});
