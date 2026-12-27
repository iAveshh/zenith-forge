import { describe, expect, it } from 'vitest';
import { box, cell, fold, stopText, tameFences } from '../src/github/layout.js';

describe('layout', () => {
  it('box: every line behind the quote mark, an empty line as a bare mark', () => {
    expect(box('IMPORTANT', '**Your turn: approve.**\n\nReply `/zforge approve`.')).toBe(
      '> [!IMPORTANT]\n> **Your turn: approve.**\n>\n> Reply `/zforge approve`.',
    );
    expect(box('WARNING', 'a\r\n\r\nb\rc')).toBe('> [!WARNING]\n> a\n>\n> b\n> c');
  });

  it('fold: summary, blank lines around the trimmed body', () => {
    expect(fold('<b>Cost</b>', '\n\none\n\n')).toBe('<details>\n<summary><b>Cost</b></summary>\n\none\n\n</details>');
  });

  it('fold: a fence left open is broken, a balanced one stays, also with CRLF', () => {
    expect(fold('s', '```sh\nls')).toBe('<details>\n<summary>s</summary>\n\n``\u200b`sh\nls\n\n</details>');
    expect(fold('s', '```\r\nx\r\n```\r\ny')).toBe('<details>\n<summary>s</summary>\n\n```\nx\n```\ny\n\n</details>');
  });

  it('tameFences: balanced fences stay, in text and in lists', () => {
    for (const t of ['```\nx\n```', '~~~~\nls\n~~~~', '- ```\n  code\n  ```\ntext', '1. a\n   ```sh\n   ls\n\n   ```', 'inline ``` a` b']) {
      expect(tameFences(t), t).toBe(t);
    }
    expect(tameFences('```\r\nx\r\n```')).toBe('```\nx\n```');
  });

  it('tameFences: any doubt breaks every fence, so nothing after it is swallowed', () => {
    for (const t of ['- a\n  ```\n  code\ntext\n```\nmore', '```\nunclosed', '~~~\ncode', '```\r\nunclosed\r\n', '- ```\ncode\n```', '  ```\n  x\n```', '```\nx\n    ```', '`````md\n```\ncode']) {
      expect(tameFences(t), t).not.toMatch(/```|~~~/);
      expect(tameFences(t).replace(/\u200b/g, ''), t).toBe(t.replace(/\r\n?/g, '\n'));
    }
  });

  it('tameFences: a closing line at another indent than the opening one breaks every fence', () => {
    for (const t of ['Text\n\n  ```\n  code\n\n     ```', '```\n  ```\n```', '```\nx\n  ```']) expect(tameFences(t), t).not.toMatch(/```|~~~/);
  });

  it('cell: one line, pipes escaped, also inside a code span', () => {
    expect(cell(' a\r\nb\t\u2028c ')).toBe('a b c');
    expect(cell('a|b')).toBe('a\\|b');
    expect(cell('`x || y`')).toBe('`x \\|\\| y`');
  });

  it('cell: backslashes before a pipe or at the end cannot undo an escape', () => {
    expect(cell('a\\|b')).toBe('a\\\\\\|b');
    expect(cell('a\\\\|b')).toBe('a\\\\\\\\\\|b');
    expect(cell('a\\')).toBe('a\\\\');
    expect(cell('a\\b')).toBe('a\\b');
  });

  it('stopText: why, what to do, the rest', () => {
    expect(stopText({ why: 'the tests failed', todo: 'Comment `/zforge retry`.' })).toBe(
      '**zforge stopped: the tests failed.**\n\n> [!WARNING]\n> **What to do:** Comment `/zforge retry`.',
    );
    expect(stopText({ why: 'w', todo: 't', more: 'Log: x' })).toBe('**zforge stopped: w.**\n\n> [!WARNING]\n> **What to do:** t\n\nLog: x');
  });
});
