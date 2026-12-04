import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Bundle the real Worker and helpers, including their extensionless TS imports.
const built = await build({
  stdin: {
    contents: `export { parseLlmAnswer } from './src/parse';
      export { resolveCompletionAnswers, fillCompletion, readCompletionReview } from './src/completion';
      export { buildSystemPrompt, buildCompletionReviewMessages } from './src/llm';
      export { buildOcsConfig } from './src/ocs-config';
      export { default as worker } from './src/index';`,
    resolveDir: process.cwd(),
    loader: 'ts'
  },
  bundle: true, write: false, platform: 'neutral', format: 'esm', target: 'es2022'
});
const { parseLlmAnswer, resolveCompletionAnswers, fillCompletion, readCompletionReview, buildSystemPrompt, buildCompletionReviewMessages, buildOcsConfig, worker } =
  await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
const parse = (answers, extra = {}) => parseLlmAnswer(JSON.stringify({ answers, ...extra }), 'completion');

test('completion preserves repeated JSON answers and order', () => {
  assert.deepEqual(parse(['甲', '甲', '乙']).answers, ['甲', '甲', '乙']);
});
test('completion preserves repeated plain-text answers', () => {
  assert.deepEqual(parseLlmAnswer('甲|甲', 'completion').answers, ['甲', '甲']);
});
test('choice deduplication is unchanged', () => {
  assert.deepEqual(parseLlmAnswer('{"answers":["A","A","C"]}', 'multiple').answers, ['A', 'C']);
});
test('screenshot suffix 性 is recovered from the completed question', () => {
  const title = '人工智能系统能够说明其决策依据的性质称为____性。';
  assert.deepEqual(resolveCompletionAnswers(title, parse(['可解释性'], {
    filledQuestion: '人工智能系统能够说明其决策依据的性质称为可解释性。'
  })), ['可解释']);
});
test('full term does not duplicate fixed 人工智能', () => {
  assert.deepEqual(resolveCompletionAnswers('称为____人工智能。', parse(['专用人工智能'], {
    filledQuestion: '称为专用人工智能。'
  })), ['专用']);
});
test('fixed prefixes are excluded too', () => {
  assert.deepEqual(resolveCompletionAnswers('机器____用于分类。', parse(['机器学习'], {
    filledQuestion: '机器学习用于分类。'
  })), ['学习']);
});
test('legitimate repeated characters are retained', () => {
  assert.deepEqual(resolveCompletionAnswers('人____平等', parse(['人'], { filledQuestion: '人人平等' })), ['人']);
  assert.deepEqual(resolveCompletionAnswers('____性', parse(['惯性'], { filledQuestion: '惯性性' })), ['惯性']);
});
test('visible blanks require a filledQuestion even if the raw answer appears complete', () => {
  assert.throws(() => resolveCompletionAnswers('____性', parse(['惯性'])), /缺少 filledQuestion/);
});
test('repeated answers survive multi-blank alignment', () => {
  assert.deepEqual(resolveCompletionAnswers('甲为____,乙为____。', parse(['相同', '相同'], {
    filledQuestion: '甲为相同,乙为相同。'
  })), ['相同', '相同']);
});
test('fullwidth underscores and empty parentheses are supported', () => {
  for (const title of ['称为＿＿性', '称为（ ）性', '称为( )性']) {
    assert.deepEqual(resolveCompletionAnswers(title, parse(['可解释性'], { filledQuestion: '称为可解释性' })), ['可解释']);
  }
});
test('empty, invalid and missing answer slots are reported, not shifted', () => {
  for (const answers of [['甲', '', '乙'], ['甲', null, '乙'], ['甲', {}, '乙']]) {
    assert.equal(parse(answers).answers.length, 3);
    assert.throws(() => resolveCompletionAnswers('____、____、____', parse(answers)), /空项或格式错误/);
  }
  assert.throws(() => resolveCompletionAnswers('____和____', parse(['甲'])), /数量不匹配/);
  assert.throws(() => resolveCompletionAnswers('____和____和____', parseLlmAnswer('甲||乙', 'completion')), /空项/);
});
test('completed question must preserve all fixed text', () => {
  assert.throws(() => resolveCompletionAnswers('称为____性。', parse(['可解释性'], {
    filledQuestion: '答案是可解释性。'
  })), /不一致/);
});
test('ambiguous alignment is rejected instead of arbitrarily cropping', () => {
  assert.throws(() => resolveCompletionAnswers('____和____。', parse(['甲', '乙和丙'], {
    filledQuestion: '甲和乙和丙。'
  })), /歧义/);
});
test('single-blank answer punctuation is preserved', () => {
  assert.deepEqual(resolveCompletionAnswers('表达式____。', parse(['a|b'], { filledQuestion: '表达式a|b。' })), ['a|b']);
});
test('identifiers and questions without visible blanks retain legacy behavior', () => {
  assert.deepEqual(resolveCompletionAnswers('说明 __init__ 的用途', parse(['初始化'])), ['初始化']);
  assert.deepEqual(resolveCompletionAnswers('图片中的空', parse(['甲', '甲'])), ['甲', '甲']);
});
test('adjacent blanks still validate answer count and matching filled question', () => {
  assert.throws(() => resolveCompletionAnswers('____ ____', parse(['甲'])), /数量不匹配/);
  assert.deepEqual(resolveCompletionAnswers('____ ____', parse(['甲', '甲'], { filledQuestion: '甲 甲' })), ['甲', '甲']);
  assert.throws(() => resolveCompletionAnswers('____ ____', parse(['甲', '乙'], { filledQuestion: '乙 甲' })), /答案与回填后的题干不一致/);
});
test('empty function-call parentheses are not treated as a blank', () => {
  assert.deepEqual(resolveCompletionAnswers('调用 f() 的结果是____。', parse(['1'], {
    filledQuestion: '调用 f() 的结果是1。'
  })), ['1']);
});
test('an explicit abstention cannot become a literal placeholder answer', () => {
  assert.deepEqual(resolveCompletionAnswers('____性', parse([], { filledQuestion: '____性' })), []);
  assert.throws(() => resolveCompletionAnswers('____性', parse(['可解释'], { filledQuestion: '____性' })), /未替换/);
});
test('invalid scalar completion answers report format errors', () => {
  for (const value of [false, { x: 1 }]) {
    assert.throws(() => resolveCompletionAnswers('____性', parse(value)), /格式错误/);
  }
});
test('excessive blank counts fail explicitly', () => {
  assert.throws(() => resolveCompletionAnswers(Array(51).fill('____').join('和'), parse(['甲'])), /超过 50/);
});
test('prompt specifies missing fragments, repeated slots and filledQuestion', () => {
  const prompt = buildSystemPrompt();
  for (const part of ['缺失片段', '不要去重', 'filledQuestion', '可解释', '人工智能']) assert.ok(prompt.includes(part));
});

async function search(t, title, answers, extra = {}, type = 'completion', options = '', config = {}) {
  const responses = [{ answers, ...extra }, ...(config.reviewContent !== undefined ? [config.reviewContent] : [])];
  let callCount = 0;
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://llm.example/v1/chat/completions');
    const requestBody = JSON.parse(init.body);
    assert.ok(JSON.stringify(requestBody.messages).includes('filledQuestion'));
    const content = responses[callCount++];
    if (typeof content !== 'string') return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    return Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 7, completion_tokens: 4 } });
  });
  const response = await worker.fetch(new Request('https://quiz.example/api/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, type, options, apiKey: 'test-key', baseUrl: 'https://llm.example/v1', model: 'test-model' })
  }), { LOG_ENABLED: 'false', COMPLETION_REVIEW_ENABLED: config.reviewEnabled === true ? 'true' : 'false' });
  assert.equal(response.status, 200);
  return { ...await response.json(), _callCount: fetchMock.mock.calls.length };
}

function reviewPayload(title, answers, extras = {}) {
  return JSON.stringify({
    verified: true,
    answers,
    filledQuestion: fillCompletion(title, answers),
    checks: answers.map((_, i) => ({ blank: i + 1, fits: true, reason: '与本空上下文及概念定义一致' })),
    reason: '逐空核对上下文与知识点',
    ...extras
  });
}
test('review helper sends numbered fixed contexts and exact normalized final answers', () => {
  const title = '采样率表示每秒采集的____数量，量化位数影响采样值的____精度。';
  const messages = buildCompletionReviewMessages(title, '', [], true, ['样本', '量化']);
  const reviewPrompt = messages[0].content;
  assert.match(reviewPrompt, /独立上下文/);
  assert.match(messages[1].content, /before.*after/);
  assert.match(messages[2].content, /样本/);
  const result = readCompletionReview(title, reviewPayload(title, ['样本', '量化']));
  assert.deepEqual(resolveCompletionAnswers(title, result), ['样本', '量化']);
});
test('review protocol requires explicit verification and a filled sentence matching every answer', () => {
  const title = '____和____';
  for (const raw of ['not json', JSON.stringify({ answers: ['甲', '乙'] }), JSON.stringify({ verified: 'yes', answers: ['甲', '乙'] })]) {
    assert.throws(() => readCompletionReview(title, raw), /无效 JSON|verified/);
  }
  assert.deepEqual(readCompletionReview(title, JSON.stringify({ verified: false, answers: ['甲', '乙'], reason: '不确定' })).answers, []);
  assert.throws(() => readCompletionReview(title, reviewPayload(title, ['甲', '乙'], { checks: [{ blank: 1, fits: true, reason: 'ok' }] })), /逐空确认/);
  assert.throws(() => readCompletionReview(title, JSON.stringify({ ...JSON.parse(reviewPayload(title, ['甲', '乙'])), filledQuestion: '甲和丙' })), /不一致/);
  assert.throws(() => readCompletionReview(title, reviewPayload(title, ['甲', ''])), /答案含缺项/);
});
test('review keeps the screenshot sample/quantization answers when they fit the question', async (t) => {
  const title = '数字语音信号的采样率表示每秒采集的____数量，量化位数影响采样值的____精度。';
  const response = await search(t, title, ['样本', '量化'], {
    filledQuestion: '数字语音信号的采样率表示每秒采集的样本数量，量化位数影响采样值的量化精度。'
  }, 'completion', '', { reviewEnabled: true, reviewContent: reviewPayload(title, ['样本', '量化']) });
  assert.equal(response.code, 0);
  assert.deepEqual(response.data.answers, ['样本', '量化']);
  assert.equal(response._callCount, 2);
});
test('semantic review corrects a mismatched draft before Worker returns answers', async (t) => {
  const title = '数字语音信号的采样率表示每秒采集的____数量，量化位数影响采样值的____精度。';
  const draft = { answers: ['样本', '频率'], filledQuestion: '数字语音信号的采样率表示每秒采集的样本数量，量化位数影响采样值的频率精度。' };
  const response = await search(t, title, draft.answers, { filledQuestion: draft.filledQuestion }, 'completion', '', {
    reviewEnabled: true,
    reviewContent: reviewPayload(title, ['样本', '量化'])
  });
  assert.equal(response.code, 0);
  assert.deepEqual(response.data.answers, ['样本', '量化']);
  assert.equal(response.data.reason, '逐空核对上下文与知识点');
  assert.deepEqual(response.data.usage, { prompt_tokens: 17, completion_tokens: 9, cached_tokens: 0 });
  assert.equal(response._callCount, 2);
});
test('review abstention and malformed review never release the first draft', async (t) => {
  const title = '____性';
  for (const reviewContent of [
    JSON.stringify({ verified: false, answers: [], reason: '上下文不足' }),
    'invalid review json',
    JSON.stringify({ verified: true, answers: ['可解释'], filledQuestion: '可解释性', checks: [] })
  ]) {
    const response = await search(t, title, ['可解释'], { filledQuestion: '可解释性' }, 'completion', '', { reviewEnabled: true, reviewContent });
    assert.equal(response.code, 1);
    assert.equal(response.data, undefined);
    assert.equal(response._callCount, 2);
  }
});
test('review timeout fails closed and invalid drafts skip review', async (t) => {
  const title = '____性';
  let calls = 0;
  let mode = 'timeout';
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (mode === 'timeout' && calls === 1) await new Promise((resolve) => setTimeout(resolve, 30));
    const content = mode === 'timeout'
      ? { answers: ['可解释'], filledQuestion: '可解释性' }
      : { answers: ['甲', '乙'], filledQuestion: '甲性' };
    return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
  });
  const timeoutResponse = await worker.fetch(new Request('https://quiz.example/api/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, type: 'completion', apiKey: 'k', baseUrl: 'https://llm.example/v1', model: 'm' })
  }), { LOG_ENABLED: 'false', LLM_TIMEOUT_MS: '15' });
  const timeoutBody = await timeoutResponse.json();
  assert.equal(timeoutBody.code, 1);
  assert.equal(timeoutBody.data, undefined);
  assert.equal(calls, 1);

  calls = 0;
  mode = 'bad-draft';
  const badDraft = await worker.fetch(new Request('https://quiz.example/api/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, type: 'completion', apiKey: 'k', baseUrl: 'https://llm.example/v1', model: 'm' })
  }), { LOG_ENABLED: 'false' });
  assert.equal((await badDraft.json()).code, 1);
  assert.equal(calls, 1);
});
test('real Worker returns no answer for a visible blank without filledQuestion', async (t) => {
  const response = await search(t, '____性', ['可解释']);
  assert.equal(response.code, 1);
  assert.match(response.msg, /缺少 filledQuestion/);
  assert.equal(response.data, undefined);
});
test('real Worker API returns only the fragment and OCS handler preserves it', async (t) => {
  const response = await search(t, '称为____性。', ['可解释性'], { filledQuestion: '称为可解释性。' });
  assert.equal(response.code, 0);
  assert.deepEqual(response.data.answers, ['可解释']);
  const handler = new Function(buildOcsConfig('https://quiz.example')[0].handler)();
  assert.equal(handler(response)[1], '可解释');
});
test('real Worker API and OCS keep identical answers for two blanks', async (t) => {
  const response = await search(t, '____和____', ['甲', '甲'], { filledQuestion: '甲和甲' });
  assert.deepEqual(response.data.answers, ['甲', '甲']);
  const handler = new Function(buildOcsConfig('https://quiz.example')[0].handler)();
  assert.equal(handler(response)[1], '甲#甲');
});
test('real Worker reports slot errors without returning shifted answers', async (t) => {
  const response = await search(t, '____和____', ['甲']);
  assert.equal(response.code, 1);
  assert.match(response.msg, /数量不匹配/);
  assert.equal(response.data, undefined);
});
test('real Worker single-choice behavior remains intact', async (t) => {
  const response = await search(t, '哪个选项', ['B'], {}, 'single', '甲');
  assert.equal(response.code, 0);
  assert.deepEqual(response.data.answers, ['B']);
});
