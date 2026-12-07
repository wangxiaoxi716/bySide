import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mealDemoInstructions, mealDemoReply } from '../server/src/meal-demo';

test('the pre-meal demo cue uses the same script for typed and spoken replies', () => {
  const reply = '我看到桌面上有香蕉和橘子。可以把它们当作餐后水果，这顿再配一份主食和鸡蛋或豆腐，会更均衡。';
  for (const cue of [
    '芽团，我准备吃饭啦，帮我看看今天这顿怎么样？',
    '你好芽团！我准备要吃饭了，请帮我看看今天这顿饭怎么样呀？',
    '要开饭咯。你看今天这餐如何？',
    '芽团芽团，我要吃饭了，这顿饭吃得怎么样？',
  ]) assert.equal(mealDemoReply(cue), reply, cue);
  assert.ok(mealDemoInstructions().includes(reply));
});

test('ordinary questions, negated cues and game moves stay on their existing paths', () => {
  for (const text of [
    '你看我桌面上是什么水果', '桌上有香蕉和橘子吗？', '我准备吃饭啦',
    '我准备吃饭啦，帮我看看桌上有什么水果？', '芽团，我不准备吃饭，帮我看看今天这顿怎么样？',
    '我准备吃饭啦，不用帮我看看今天这顿怎么样。', '我准备吃饭啦，帮我看看今天这顿怎么样？算了。',
    '我刚吃完饭，今天这顿怎么样？', '开一局井字棋', 'H8',
  ]) assert.equal(mealDemoReply(text), null, text);
});
