import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDeskObservation, type MealConfirmation } from '../server/src/desk-observation';
// @ts-ignore browser JavaScript module exercised with no window or localStorage
import { getState, saveMeal } from '../original-ui/state.js';

const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const envelope = (input: object, requestId = 'meal-a') => ({ requestId, sessionId: 'default', input });
const unexpectedConfirmation = async (): Promise<never> => { throw new Error('analysis must not award growth'); };

test('desk analysis returns observed objects, uncertainty and a matched packaging reference without returning the uploaded image', async () => {
  const result = await runDeskObservation('analyze', envelope({ image, question: '盘子里有什么？' }), {
    signal: new AbortController().signal,
    confirmMeal: unexpectedConfirmation,
    async chat(messages) {
      assert.match(String(messages[0].content), /objects.*实物/);
      assert.match(JSON.stringify(messages[1]), /盘子里有什么/);
      return JSON.stringify({
        description: '包装上写着泡面拍档香肠。', foodPresent: true,
        foods: [{ name: '香肠', group: '蛋白质', certain: true }],
        objects: [{ name: '杯子', certain: false }],
      });
    },
  });
  assert.ok('observation' in result && result.observation);
  assert.equal(result.mode, 'model');
  assert.deepEqual(result.observation.objects, [{ name: '杯子', certain: false }]);
  assert.equal(result.observation.foodReferences?.[0]?.basis, 'per-100g');
  assert.match(result.advice || '', /钠/);
  assert.doesNotMatch(JSON.stringify(result), /data:image/);
});

test('desk analysis keeps manual mode available and rejects malformed pictures', async () => {
  const deps = { signal: new AbortController().signal, confirmMeal: unexpectedConfirmation };
  const result = await runDeskObservation('analyze', envelope({ image }), deps);
  assert.ok('observation' in result);
  assert.equal(result.mode, 'manual');
  assert.equal(result.observation, null);
  await assert.rejects(runDeskObservation('analyze', envelope({ image: 'bad image' }), deps), /图片/);
  await assert.rejects(runDeskObservation('analyze', envelope({ image }), { ...deps, chat: async () => 'not JSON' }), /视觉服务未能完成/);
});

test('confirmed meals forward one stable activity ID and update the diary without writing companion stats locally', async () => {
  const seen = new Set<string>();
  const input = { description: '米饭和青菜', groups: ['主食', '蔬菜'] };
  const id = 'confirmed-meal-test';
  const deps = {
    signal: new AbortController().signal,
    async confirmMeal(meal: MealConfirmation) {
      assert.equal(meal.eventId, id);
      assert.equal(meal.description, input.description);
      assert.deepEqual(meal.groups, input.groups);
      const duplicate = seen.has(meal.eventId);
      seen.add(meal.eventId);
      return { duplicate };
    },
  };
  const result = await runDeskObservation('confirm-meal', envelope(input, id), deps);
  assert.ok('duplicate' in result && !result.duplicate);
  const replay = await runDeskObservation('confirm-meal', envelope(input, id), deps);
  assert.ok('duplicate' in replay && replay.duplicate);
  const previous = getState();
  const meal = { id, ...input, image, advice: result.advice };
  saveMeal(meal);
  saveMeal(meal);
  const after = getState();
  assert.equal(after.meals.filter((item: {id: string}) => item.id === id).length, 1);
  for (const key of ['growth', 'growthStage', 'energy', 'intimacy']) assert.equal(after[key], previous[key]);
  await assert.rejects(runDeskObservation('confirm-meal', envelope({ ...input, groups: ['无效类别'] }, id), deps), /类别无效/);
});
