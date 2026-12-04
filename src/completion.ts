import type { ParsedAnswer } from './parse';

/** Only visible, explicit blanks. Do not treat identifiers such as __init__ as blanks. */
function questionParts(title: string): string[] | undefined {
  const parts = title.split(/(?<![\w])(?:_{2,}|＿{2,}|﹏{2,})(?![\w])|(?<![\w$])(?:\([\s\u3000]*\)|（[\s\u3000]*）)/u);
  return parts.length > 1 ? parts : undefined;
}

/** Give the model the fixed context of each slot without treating it as part of the answer. */
export function completionSlots(title: string): Array<{ blank: number; before: string; after: string }> {
  const parts = questionParts(title);
  return parts?.slice(0, -1).slice(0, 50).map((before, i) => ({
    blank: i + 1,
    before: before.slice(-120),
    after: parts[i + 1].slice(0, 120)
  })) ?? [];
}

/** Substitute by slot order, preserving every fixed character of the question. */
export function fillCompletion(title: string, answers: string[]): string | undefined {
  const parts = questionParts(title);
  if (!parts || parts.length - 1 !== answers.length) return undefined;
  return parts.reduce((text, part, i) => text + (i ? answers[i - 1] : '') + part, '');
}

/**
 * Recover the inserted fragments from a completed question, rather than guessing
 * whether a shared prefix/suffix belongs to the answer. All fixed text must match
 * exactly and there must be precisely one nonempty alignment.
 */
function extractFragments(parts: string[], filled: string): string[] {
  if (filled.length > 9000 || !filled.startsWith(parts[0])) {
    throw new Error('填空回填题干与原题固定文字不一致');
  }
  const matches: string[][] = [];
  let steps = 0;
  const visit = (index: number, cursor: number, answers: string[]): void => {
    if (++steps > 512 || matches.length > 1) return;
    const anchor = parts[index + 1];
    if (index === parts.length - 2) {
      if (!filled.endsWith(anchor)) return;
      const end = filled.length - anchor.length;
      const answer = filled.slice(cursor, end).trim();
      if (end > cursor && answer) matches.push([...answers, answer]);
      return;
    }
    let end = filled.indexOf(anchor, cursor + 1);
    while (end !== -1 && steps <= 512 && matches.length < 2) {
      const answer = filled.slice(cursor, end).trim();
      if (answer) visit(index + 1, end + anchor.length, [...answers, answer]);
      end = filled.indexOf(anchor, end + 1);
    }
  };
  visit(0, parts[0].length, []);
  if (steps > 512 || matches.length !== 1) {
    throw new Error('填空回填题干存在歧义或缺少空内内容, 请重试');
  }
  return matches[0];
}

export function resolveCompletionAnswers(title: string, parsed: ParsedAnswer): string[] {
  const parts = questionParts(title);
  if (parts && parts.length > 51) throw new Error('填空数量超过 50 个, 请拆分题目后重试');
  const answers = parsed.answers;
  // Respect an explicit abstention even when the model echoes the unchanged title.
  if (!answers.length) return answers;
  if (answers.some((answer) => !answer.trim())) {
    throw new Error('填空答案含空项或格式错误, 为避免空位错配已停止回填');
  }
  if (parts && answers.length !== parts.length - 1) {
    throw new Error(`填空答案数量不匹配: 题干有 ${parts.length - 1} 个空, 收到 ${answers.length} 个答案`);
  }
  // Adjacent blanks still have a known count, but no unique extraction anchor.
  const canExtract = parts && parts.slice(1, -1).every((part) => part.trim());
  if (parts) {
    if (parsed.filledQuestion === undefined) {
      throw new Error('可见填空题缺少 filledQuestion 回填校验, 已停止自动回填');
    }
    if (parsed.filledQuestion === title) throw new Error('填空回填题干仍含未替换的空位');
    if (canExtract) return extractFragments(parts, parsed.filledQuestion);
    const expected = fillCompletion(title, answers);
    if (parsed.filledQuestion !== expected) {
      throw new Error('填空答案与回填后的题干不一致, 已停止自动回填');
    }
  }
  return answers;
}

export interface CompletionReviewInfo {
  status: 'confirmed' | 'corrected' | 'abstained' | 'failed' | 'disabled';
  draftAnswers: string[];
  filledQuestion?: string;
  detail?: string;
}

/**
 * A review is a strict protocol, not a loose answer fallback. It must explicitly
 * approve its final answers and the exact substitution must agree with them.
 * This checks consistency of the model's review, not objective subject knowledge.
 */
export function readCompletionReview(title: string, raw: string): ParsedAnswer {
  let obj: Record<string, unknown>;
  try {
    const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    obj = parsed as Record<string, unknown>;
  } catch {
    throw new Error('填空复核返回了无效 JSON, 已停止自动回填');
  }
  const reason = typeof obj.reason === 'string' ? obj.reason.slice(0, 500) : '';
  if (obj.verified === false) return { answers: [], reason: reason || '复核未确认所有空的答案' };
  if (obj.verified !== true) throw new Error('填空复核缺少明确的 verified 确认, 已停止自动回填');
  if (!Array.isArray(obj.answers) || !obj.answers.length || obj.answers.length > 50 ||
      obj.answers.some((answer) => typeof answer !== 'string' || !answer.trim() || answer.length > 1000)) {
    throw new Error('填空复核答案含缺项或格式错误, 已停止自动回填');
  }
  const answers = obj.answers.map((answer: string) => answer.trim());
  if (!Array.isArray(obj.checks) || obj.checks.length !== answers.length || obj.checks.some((check, i) =>
    !check || typeof check !== 'object' || check.blank !== i + 1 || check.fits !== true ||
    typeof check.reason !== 'string' || !check.reason.trim()
  )) {
    throw new Error('填空复核未逐空确认知识含义, 已停止自动回填');
  }
  const expected = fillCompletion(title, answers);
  if (questionParts(title) && expected === undefined) {
    throw new Error('填空复核答案数量不匹配, 已停止自动回填');
  }
  if (expected !== undefined && obj.filledQuestion !== expected) {
    throw new Error('填空复核答案与回填后的题干不一致, 已停止自动回填');
  }
  return { answers, reason, ...(expected !== undefined ? { filledQuestion: expected } : {}) };
}
