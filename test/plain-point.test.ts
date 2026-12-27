import { describe, expect, it } from 'vitest';
import { plainPoint } from '../src/github/gate.js';

describe('a point of "What you approve" draws only inline code and bold', () => {
  it('an escaped backtick opens no code span, so a link between two cannot slip through', () => {
    expect(plainPoint('\\`[click](http://evil.example)\\`')).toBe('\\`\\[click](http:\u200b//evil.example)\\`');
    expect(plainPoint('\\``[a](b)')).toBe('\\``\\[a](b)');
    expect(plainPoint('``` ![x](y) ``')).toBe('``` !\\[x](y) ``');
  });
  it('a real code span stays as it is, also after an escaped backslash', () => {
    for (const s of ['`a[0]` and `http://x`', '\\\\`[a](b)`', '``x ` [y]``']) expect(plainPoint(s), s).toBe(s);
  });
  it('a # cannot start a heading, also behind quote or list markers', () => {
    for (const [from, to] of [['# x', '\\# x'], ['> # x', '> \\# x'], ['- * # x', '- * \\# x'], ['1. ## x', '1. \\## x'], ['+>#x', '+>\\#x']]) expect(plainPoint(from!), from).toBe(to);
    expect(plainPoint('see #5')).toBe('see #5');
  });
});
