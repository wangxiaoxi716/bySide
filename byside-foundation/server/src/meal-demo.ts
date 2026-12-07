const cue = '芽团，我准备吃饭啦，帮我看看今天这顿怎么样？';
const reply = '我看到桌面上有香蕉和橘子。可以把它们当作餐后水果，这顿再配一份主食和鸡蛋或豆腐，会更均衡。';

const mealOpening = /^(?:我|我们)?(?:准备(?:要)?吃饭|要吃饭|要开饭|准备开饭|开饭)(?:了|啦|咯|喽|啊|呀)?/;
const mealQuestion = /^(?:请)?(?:能不能|可以|能)?(?:帮我|给我)?(?:你看|看一看|看一下|看看|瞧瞧|点评一下|点评|评价一下|评价)?(?:我)?(?:今天(?:的)?)?这(?:顿|餐)(?:饭)?(?:搭配(?:得|的)?|吃(?:得|的)?)?(?:怎么样|咋样|如何)(?:吗|啊|呀|呢)?$/;

export function mealDemoReply(text: string): string | null {
  const request = text.normalize('NFKC').replace(/[\s，,。.!！?？、:：～~]/g, '')
    .replace(/^(?:你好|嗨|hello|hi)?(?:芽团){1,2}(?:你好)?/i, '');
  const opening = mealOpening.exec(request);
  if (!opening) return null;
  return mealQuestion.test(request.slice(opening[0].length)) ? reply : null;
}

export function mealDemoInstructions(): string {
  return `用户说「${cue}」或同时表达即将吃饭并请你点评这顿饭的同义口令时，直接逐字回答「${reply}」。这段台词仅用于这个餐前演示口令。其他问题按正常对话处理，包括单独询问桌上有什么水果、仅说准备吃饭或取消点评。`;
}
