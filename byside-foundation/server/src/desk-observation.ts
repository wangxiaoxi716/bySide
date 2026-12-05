import { BadGatewayException, BadRequestException, GatewayTimeoutException, NotFoundException } from '@nestjs/common';
import { analyzeDesktop, validateDesktopImage, type DesktopChat, type DesktopObservation } from './desktop-vision';

export interface MealConfirmation {
  eventId: string;
  description: string;
  groups: string[];
  speech: string;
}

export interface DeskObservationDependencies {
  chat?: DesktopChat;
  signal: AbortSignal;
  confirmMeal: (meal: MealConfirmation) => Promise<{ duplicate: boolean }>;
}

export type DeskObservationResult =
  | { ok: true; observation: DesktopObservation | null; message: string; advice: string | null; mode: 'model' | 'manual' }
  | { ok: true; duplicate: boolean; message: string; advice: string };

const foodGroups = new Set(['主食', '蔬菜', '蛋白质', '水果', '奶类', '饮品']);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validatedText(value: unknown, label: string, limit: number, required = false) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string') throw new BadRequestException(`${label}必须为文字`);
  const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (cleaned.length > limit) throw new BadRequestException(`${label}不得超过 ${limit} 字`);
  if (required && !cleaned) throw new BadRequestException(`请填写${label}`);
  return cleaned;
}

function pairingAdvice(groups: string[]) {
  if (!groups.length) return '可以补充确认食物类别，我们再一起看看搭配。';
  const missing = [!groups.includes('蔬菜') && '蔬菜', !groups.includes('蛋白质') && '蛋白质来源', !groups.includes('主食') && '主食'].filter(Boolean);
  if (missing.length) return `按已确认的类别，可以看看是否还有${missing.join('、')}。也可以按自己的食量丰富搭配。`;
  return '你确认的记录里有主食、蔬菜和蛋白质来源，搭配很丰富。吃得舒服、慢慢享用就好。';
}

function observationAdvice(observation: DesktopObservation) {
  if (!observation.foodPresent || !observation.foods.length) return null;
  const confirmed = observation.foods.filter(food => food.visualCertain ?? food.certain);
  const notes: string[] = [];
  const refs = observation.foodReferences || [];
  if (refs.some(ref => /蛋糕/.test(ref.product))) notes.push('这类点心可以留意包装上的糖和脂肪');
  if (refs.some(ref => /香肠/.test(ref.product))) notes.push('火腿肠可以留意包装上的钠');
  if (notes.length) return `${notes.join('，')}。参考数值按每 100 克标注，请以实际包装为准。`;
  if (!confirmed.length) return '可以先确认食物名称，再看看怎么搭配。';
  return pairingAdvice([...new Set(confirmed.map(food => food.group).filter(Boolean))]);
}

function observationMessage(observation: DesktopObservation) {
  if (process.env.YATUAN_FOOD_DEMO !== 'biscuit-sausage' ||
      !observation.foods.some(food => food.classificationBasis === 'user-specified-test')) return observation.description;
  const names = [...new Set(observation.foods.map(food => food.name))];
  return `看起来有${names.join('、')}。`;
}

export async function runDeskObservation(action: string, body: unknown, deps: DeskObservationDependencies): Promise<DeskObservationResult> {
  if (!['analyze', 'confirm-meal'].includes(action)) throw new NotFoundException('桌面观察动作不存在');
  if (!record(body) || !record(body.input) || typeof body.sessionId !== 'string' ||
      typeof body.requestId !== 'string' || !/^[\w-]{1,100}$/.test(body.requestId)) {
    throw new BadRequestException('请提供会话 ID、请求 ID 和动作参数');
  }
  if (body.sessionId !== 'default') throw new NotFoundException('陪伴会话不存在');
  const input = body.input;
  deps.signal.throwIfAborted();

  if (action === 'confirm-meal') {
    const description = validatedText(input.description, '餐食描述', 600, true);
    const selected = input.groups === undefined ? [] : input.groups;
    if (!Array.isArray(selected) || selected.length > foodGroups.size || selected.some(group => typeof group !== 'string' || !foodGroups.has(group))) {
      throw new BadRequestException('餐食类别无效');
    }
    const groups: string[] = [...new Set(selected)];
    const message = groups.length ? '这顿饭记好啦，谢谢你认真照顾自己。我陪你，慢慢吃。' : '这顿饭记好啦，之后也可以补充食材类别。我陪你，慢慢吃。';
    const { duplicate } = await deps.confirmMeal({ eventId: body.requestId, description, groups, speech: message });
    return { ok: true, duplicate, message, advice: pairingAdvice(groups) };
  }

  const question = validatedText(input.question, '观察问题', 500) || '请简短描述桌面上的实物与食物。';
  const image = input.image;
  try { validateDesktopImage(image); }
  catch (error) {
    throw error instanceof BadRequestException ? error : new BadRequestException(error instanceof Error ? error.message : '桌面图片无效');
  }
  if (!deps.chat) return { ok: true, observation: null, message: '视觉服务尚未配置。你可以手动确认食物内容。', advice: null, mode: 'manual' };

  const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(18000)]);
  let observation: DesktopObservation;
  try {
    observation = await analyzeDesktop(deps.chat, image, question, signal, { includeObjects: true });
    signal.throwIfAborted();
  } catch {
    if (signal.aborted && signal.reason?.name === 'TimeoutError') throw new GatewayTimeoutException('桌面识别超时。你可以稍后重试或手动确认。');
    deps.signal.throwIfAborted();
    throw new BadGatewayException('已收到图片，视觉服务未能完成识别。你可以重试或手动确认。');
  }
  return { ok: true, observation, message: observationMessage(observation), advice: observationAdvice(observation), mode: 'model' };
}
