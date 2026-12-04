import { fillCompletion, readCompletionReview, resolveCompletionAnswers, type CompletionReviewInfo } from './completion';
import type { Env } from './index';
import { buildCompletionReviewMessages, callLlm, type LlmConfig, type LlmUsage } from './llm';

interface ReviewOutcome {
  answers: string[];
  reason: string;
  error: string;
  usage: LlmUsage;
  review: CompletionReviewInfo;
}

/** One separate-context review, using the selected BYOK candidate and the same total deadline. */
export async function reviewCompletion(
  env: Env,
  title: string,
  options: string,
  images: string[],
  visionEnabled: boolean,
  draftAnswers: string[],
  candidate: LlmConfig,
  deadline: number
): Promise<ReviewOutcome> {
  let usage: LlmUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  try {
    if (Date.now() >= deadline) throw new Error('总时限 LLM_TIMEOUT_MS 已用完');
    if (images.length && !visionEnabled) throw new Error('图片题复核需要开启 VISION_ENABLED');
    const result = await callLlm(env,
      buildCompletionReviewMessages(title, options, images, visionEnabled, draftAnswers),
      candidate, deadline, { requireVision: true });
    usage = result.usage;
    if (Date.now() >= deadline) throw new Error('总时限 LLM_TIMEOUT_MS 已用完');
    const parsed = readCompletionReview(title, result.content);
    const answers = resolveCompletionAnswers(title, parsed);
    const status = !answers.length ? 'abstained' :
      JSON.stringify(answers) === JSON.stringify(draftAnswers) ? 'confirmed' : 'corrected';
    return {
      answers, reason: parsed.reason, error: '', usage,
      review: { status, draftAnswers, filledQuestion: answers.length ? fillCompletion(title, answers) : undefined, detail: parsed.reason }
    };
  } catch (err) {
    const error = `填空复核失败, 已停止自动回填: ${err instanceof Error ? err.message : String(err)}`;
    return { answers: [], reason: '', error, usage, review: { status: 'failed', draftAnswers, detail: error } };
  }
}
