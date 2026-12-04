import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Bundle the real Worker and helpers, including their extensionless TS imports.
const built = await build({
  stdin: {
    contents: `export { parseLlmAnswer } from './src/parse';
      export { resolveCompletionAnswers } from './src/completion';
      export { buildSystemPrompt } from './src/llm';
      export { buildOcsConfig } from './src/ocs-config';
      export { default as worker } from './src/index';`,
    resolveDir: process.cwd(),
    loader: 'ts'
  },
  bundle: true, write: false, platform: 'neutral', format: 'esm', target: 'es2022'
});
const { parseLlmAnswer, resolveCompletionAnswers, buildSystemPrompt, buildOcsConfig, worker } =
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
test('answers are never blindly stripped for a shared suffix', () => {
  assert.deepEqual(resolveCompletionAnswers('____性', parse(['惯性'])), ['惯性']);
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
  assert.deepEqual(resolveCompletionAnswers('表达式____。', parse(['a|b'])), ['a|b']);
});
test('identifiers and questions without visible blanks retain legacy behavior', () => {
  assert.deepEqual(resolveCompletionAnswers('说明 __init__ 的用途', parse(['初始化'])), ['初始化']);
  assert.deepEqual(resolveCompletionAnswers('图片中的空', parse(['甲', '甲'])), ['甲', '甲']);
});
test('adjacent blanks still validate answer count', () => {
  assert.throws(() => resolveCompletionAnswers('____ ____', parse(['甲'])), /数量不匹配/);
  assert.deepEqual(resolveCompletionAnswers('____ ____', parse(['甲', '甲'], { filledQuestion: '甲 甲' })), ['甲', '甲']);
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

async function search(t, title, answers, extra = {}, type = 'completion', options = '') {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://llm.example/v1/chat/completions');
    const requestBody = JSON.parse(init.body);
    assert.ok(requestBody.messages[0].content.includes('filledQuestion'));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ answers, ...extra }) } }] });
  });
  const response = await worker.fetch(new Request('https://quiz.example/api/search', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, type, options, apiKey: 'test-key', baseUrl: 'https://llm.example/v1', model: 'test-model' })
  }), { LOG_ENABLED: 'false' });
  assert.equal(response.status, 200);
  return response.json();
}
test('real Worker API returns only the fragment and OCS handler preserves it', async (t) => {
  const response = await search(t, '称为____性。', ['可解释性'], { filledQuestion: '称为可解释性。' });
  assert.equal(response.code, 0);
  assert.deepEqual(response.data.answers, ['可解释']);
  const handler = new Function(buildOcsConfig('https://quiz.example')[0].handler)();
  assert.equal(handler(response)[1], '可解释');
});
test('real Worker API and OCS keep identical answers for two blanks', async (t) => {
  const response = await search(t, '____和____', ['甲', '甲']);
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
