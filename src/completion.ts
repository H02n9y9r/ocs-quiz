import type { ParsedAnswer } from './parse';

/** Only visible, explicit blanks. Do not treat identifiers such as __init__ as blanks. */
function questionParts(title: string): string[] | undefined {
  const parts = title.split(/(?<![\w])(?:_{2,}|＿{2,}|﹏{2,})(?![\w])|(?<![\w$])(?:\([\s\u3000]*\)|（[\s\u3000]*）)/u);
  if (parts.length < 2) return undefined;
  if (parts.length > 51) throw new Error('填空数量超过 50 个, 请拆分题目后重试');
  return parts;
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
  if (parts && canExtract && parsed.filledQuestion !== undefined) {
    if (parsed.filledQuestion === title) throw new Error('填空回填题干仍含未替换的空位');
    return extractFragments(parts, parsed.filledQuestion);
  }
  return answers;
}
