import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(__dirname, '..');
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const envelope = (requestId: string, input: object) => ({ requestId, sessionId: 'default', input });

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function close(server: Server) {
  if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test('standard actions join game inputs, standalone presentation, and desk observation over HTTP', { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'byside-actions-http-'));
  const dbPath = join(dir, 'test.db');
  let forwarded = 0, visionCalls = 0;
  const provider = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/actions/echo') {
        forwarded++;
        assert.equal(body.sessionId, 'default');
        res.end(JSON.stringify({ count: body.input.value }));
      } else if (req.url === '/vision') {
        visionCalls++;
        assert.ok(body.messages.some((message: { content?: unknown }) => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url' && part.image_url.url === image)));
        const observation = {
          description: '桌上有火腿肠和水杯。', foodPresent: true,
          foods: [{ name: '火腿肠', group: '蛋白质', certain: true, colorTone: 'dark' }],
          objects: [{ name: '水杯', certain: true }],
        };
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(observation) } }] }));
      } else { res.statusCode = 404; res.end('{}'); }
    } catch { res.statusCode = 500; res.end('{}'); }
  });
  let app: ChildProcess | undefined;
  const streams = new AbortController();
  try {
    const sql = execFileSync(join(root, 'node_modules/.bin/prisma'), [
      'migrate', 'diff', '--from-empty', '--to-schema-datamodel', join(root, 'server/prisma/schema.prisma'), '--script',
    ], { cwd: dir });
    execFileSync('sqlite3', [dbPath], { input: sql });
    const providerPort = await listen(provider);
    const reserved = createServer();
    const port = await listen(reserved);
    await close(reserved);
    const base = `http://127.0.0.1:${port}/api/v1`;
    const request = async (path: string, body?: object) => {
      const response = await fetch(base + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
      return { status: response.status, body: await response.json() };
    };
    const presentationPath = '/sessions/default/presentation';
    const action = (plugin: string, name: string, id: string, input: object) => request(`/extensions/${plugin}/actions/${name}`, envelope(id, input));
    let output = '';
    app = spawn(process.execPath, ['server/dist/main.js'], {
      cwd: root,
      env: {
        ...process.env, HOST: '127.0.0.1', PORT: String(port), BYSIDE_DATABASE_URL: `file:${dbPath}`,
        YATUAN_AI_ENDPOINT: `http://127.0.0.1:${providerPort}/vision`, YATUAN_AI_MODEL: 'test', YATUAN_VISION_MODEL: 'test',
        YATUAN_AI_KEY: 'test-only', YATUAN_AI_THINKING: 'auto', BAILIAN_API_KEY: '', YATUAN_FOOD_DEMO: 'biscuit-sausage',
        VOLC_SPEECH_API_KEY: '', VOLC_REALTIME_API_KEY: '', YATUAN_TTS_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    app.stdout?.on('data', data => { output += data; });
    app.stderr?.on('data', data => { output += data; });
    let healthy = false;
    for (let i = 0; i < 100 && !healthy && app.exitCode === null; i++) {
      try { healthy = (await fetch(`${base}/health`)).ok; } catch {}
      if (!healthy) await delay(50);
    }
    assert.ok(healthy, output);

    const caps = (await request('/capabilities')).body;
    assert.deepEqual(caps.extensionProtocolVersions, ['1.0', '1.1']);
    assert.ok(caps.builtInActions.games.place.input.required.includes('expectedRevision'));
    assert.ok(caps.builtInActions['desk-observation'].analyze.output.required.includes('observation'));
    const schema = { type: 'object', required: ['value'], properties: { value: { type: 'integer' } }, additionalProperties: false };
    const definition = {
      protocolVersion: '1.1', id: 'test-echo', name: '测试动作', url: `http://127.0.0.1:${providerPort}`, permissions: [], actions: ['echo'],
      actionSchemas: { echo: { input: schema, output: { type: 'object', required: ['count'], properties: { count: { type: 'integer' } }, additionalProperties: false } } },
    };
    assert.equal((await request('/extensions', { ...definition, actionSchemas: {} })).status, 400);
    const registered = await request('/extensions', definition);
    assert.equal(registered.status, 201);
    assert.equal(registered.body.protocolVersion, '1.1');
    assert.equal((await action('test-echo', 'echo', 'invalid', { value: 'four' })).status, 400);
    assert.equal(forwarded, 0);
    assert.deepEqual((await action('test-echo', 'echo', 'good', { value: 4 })).body, { count: 4 });
    assert.equal(forwarded, 1);
    assert.equal((await request('/extensions', {
      ...definition, id: 'test-response', actionSchemas: { echo: { input: schema, output: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } } },
    })).status, 201);
    assert.equal((await action('test-response', 'echo', 'invalid-output', { value: 1 })).status, 502);

    const initial = (await request(presentationPath)).body;
    assert.equal(initial.game, null);
    assert.deepEqual(Object.keys(initial).sort(), ['companion', 'game', 'observation', 'revision', 'sessionId', 'voice']);
    const before = initial.companion.growth;
    const stream = await fetch(`${base}${presentationPath}/events`, { signal: AbortSignal.any([streams.signal, AbortSignal.timeout(12000)]) });
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader(), decoder = new TextDecoder();
    let buffered = '';
    const nextFrame = async () => {
      while (!buffered.includes('\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('展示事件流提前关闭');
        buffered += decoder.decode(chunk.value, { stream: true });
      }
      const boundary = buffered.indexOf('\n\n');
      const frame = buffered.slice(0, boundary);
      buffered = buffered.slice(boundary + 2);
      assert.match(frame, /^event: presentation\.updated$/m);
      return JSON.parse(frame.match(/^data: (.*)$/m)![1]);
    };
    const first = await nextFrame();
    assert.equal(first.game, null);
    const game = (await action('games', 'start', 'game-1', { game: 'tic-tac-toe' })).body;
    assert.equal(game.view.kind, 'tic-tac-toe');
    const newGameEvent = await nextFrame();
    assert.equal(newGameEvent.game.gameId, game.view.gameId);
    const move = { gameId: game.view.gameId, expectedRevision: game.revision, row: 2, column: 2, suggestion: null };
    const placed = (await action('games', 'place', 'move-1', move)).body;
    const moved = await nextFrame();
    assert.equal(moved.game.game.board[4], 1);
    assert.equal(moved.game.revision, placed.revision);
    assert.ok(moved.revision > newGameEvent.revision);
    assert.deepEqual((await request(presentationPath)).body.game, moved.game);

    const observation = await action('desk-observation', 'analyze', 'observe-1', { image, question: '桌上有什么？' });
    assert.equal(observation.status, 201, JSON.stringify(observation.body));
    assert.equal(observation.body.mode, 'model');
    assert.equal(observation.body.observation.foods[0].name, '火腿肠');
    assert.equal(observation.body.observation.objects[0].name, '水杯');
    assert.match(observation.body.advice, /钠/);
    assert.equal(visionCalls, 1);
    const observed = await nextFrame();
    assert.equal(observed.observation.advice, observation.body.advice);
    assert.ok(!JSON.stringify(observed).includes('data:image/'));
    const meal = { description: '火腿肠', groups: ['蛋白质'] };
    assert.equal((await action('desk-observation', 'confirm-meal', 'meal-1', meal)).body.duplicate, false);
    assert.equal((await action('desk-observation', 'confirm-meal', 'meal-1', meal)).body.duplicate, true);
    assert.equal((await request(presentationPath)).body.companion.growth, before + 3);
    await reader.cancel();

    const text = 'hello 芽团，我想玩五子棋';
    const chat = await request('/chat', { text, requestId: 'typed-game-start' });
    assert.equal(chat.status, 201, JSON.stringify(chat.body));
    const typedGame = (await request(presentationPath)).body.game;
    assert.equal(typedGame.kind, 'chess');
    assert.match(chat.body.message.text, /执黑棋.*H8/);
    const replay = await request('/chat', { text, requestId: 'typed-game-start' });
    assert.equal(replay.body.message.id, chat.body.message.id);
    assert.equal((await request(presentationPath)).body.game.gameId, typedGame.gameId);
    const typedMove = await request('/chat', { text: 'H8', requestId: 'typed-game-place' });
    assert.equal(typedMove.status, 201);
    assert.equal((await request(presentationPath)).body.game.game.board[112], 1);
    const end = await request('/chat', { text: '退出桌游', requestId: 'typed-game-end' });
    assert.match(end.body.message.text, /结束/);
    assert.equal((await request(presentationPath)).body.game, null);
  } finally {
    streams.abort();
    if (app && app.exitCode === null && app.signalCode === null) {
      app.kill('SIGTERM');
      await once(app, 'exit');
    }
    await close(provider);
    await rm(dir, { recursive: true, force: true });
  }
});
