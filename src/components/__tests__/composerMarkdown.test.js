// @vitest-environment jsdom
//
// WHAT A READER SEES AFTER A PASTE.
//
// Howard pasted a settings file into the composer on 12-30. Its `#` comment
// lines arrived as headings. He wrapped it in a fenced block and pasted again:
// the backticks arrived as literal text and the lines were still headings.
//
// Every check here goes the whole way round: what the composer SENDS is parsed
// by remark (the reader's parser, with the reader's plugins) and the assertion
// is on what the reader would be shown. A check on the sent string alone would
// have passed on the old code for the wrong reason more than once.
import { describe, it, expect } from 'vitest';
import { Editor } from '@tiptap/core';
import { remark } from 'remark';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import { composerExtensions, pasteMarkdown } from '../composerMarkdown.js';

// A made-up settings file. No real value appears in this repository.
const ENV = [
  '# Docker Compose env — copy to .env',
  '#   cp .env.example .env',
  '#',
  'DOMAIN=example.test',
  'TURN_AUTH_SECRET=not_a_real_value',
].join('\n');

const mk = () => new Editor({ element: document.createElement('div'), extensions: composerExtensions(), content: '' });

// The reader's view of a sent message: the top-level node types, and the
// value of every fenced block.
function rendered(md) {
  const tree = remark().use(remarkGfm).use(remarkBreaks).parse(md);
  return {
    types: tree.children.map((n) => n.type),
    code: tree.children.filter((n) => n.type === 'code').map((n) => n.value),
    langs: tree.children.filter((n) => n.type === 'code').map((n) => n.lang),
  };
}

// A paste, as the browser delivers it: an event whose clipboard holds text.
function paste(editor, text) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  event.clipboardData = { getData: (t) => (t === 'text/plain' ? text : ''), types: ['text/plain'], files: [], items: [] };
  let handled = false;
  editor.view.someProp('handlePaste', (f) => { handled = f(editor.view, event, null) || handled; return handled; });
  return handled;
}

const key = (editor, name, mods = {}) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...mods });
  let handled = false;
  editor.view.someProp('handleKeyDown', (f) => { handled = f(editor.view, event) || handled; return handled; });
  return handled;
};
const type = (editor, text) => editor.view.dispatch(editor.state.tr.insertText(text));
// The editor keeps an empty paragraph under a closing code block so the caret
// has somewhere to go. It is not content and sends nothing.
const blocks = (editor) => {
  const c = editor.getJSON().content.slice();
  while (c.length > 1 && c[c.length - 1].type === 'paragraph' && !c[c.length - 1].content) c.pop();
  return c.map((n) => n.type);
};

describe('composer: pasted markdown', () => {
  it('a pasted fenced block reaches the reader as ONE code block, text intact', () => {
    const e = mk();
    expect(paste(e, '```\n' + ENV + '\n```')).toBe(true);
    const out = rendered(e.getMarkdown());
    expect(out.types).toEqual(['code']);
    expect(out.code[0]).toBe(ENV);
    expect(e.getMarkdown()).not.toMatch(/\\`/);          // no escaped backticks on the wire
    expect(e.getMarkdown()).not.toMatch(/\\_/);          // names keep their underscores
  });

  it('the fence may sit under a line of prose, as Howard wrote it', () => {
    const e = mk();
    paste(e, 'Should have been:\n```\n' + ENV + '\n```');
    const out = rendered(e.getMarkdown());
    expect(out.types).toEqual(['paragraph', 'code']);
    expect(out.code[0]).toBe(ENV);
  });

  it('a paste INSIDE a code block stays literal', () => {
    const e = mk();
    e.commands.setCodeBlock();
    expect(paste(e, ENV)).toBe(false);                   // left to the editor's literal paste
    e.view.pasteText(ENV, new Event('paste'));
    const out = rendered(e.getMarkdown());
    expect(out.types).toEqual(['code']);
    expect(out.code[0].trimEnd()).toBe(ENV);
  });

  it('a one-line paste lands inline, in the paragraph being typed', () => {
    const e = mk();
    type(e, 'see ');
    paste(e, 'the_file.md');
    expect(e.getJSON().content.length).toBe(1);
    expect(e.getText()).toBe('see the_file.md');
  });

  it('CRLF text from Windows parses the same as LF text', () => {
    const e = mk();
    pasteMarkdown(e, ('```\n' + ENV + '\n```').replace(/\n/g, '\r\n'));
    expect(rendered(e.getMarkdown()).code[0]).toBe(ENV);
  });

  it('a single newline in pasted prose is a line break for the reader, as typed', () => {
    const e = mk();
    paste(e, 'first line\nsecond line');
    const tree = remark().use(remarkGfm).use(remarkBreaks).parse(e.getMarkdown());
    expect(tree.children.length).toBe(1);
    expect(tree.children[0].children.map((n) => n.type)).toEqual(['text', 'break', 'text']);
  });
});

describe('composer: typing a fenced block with Shift+Enter', () => {
  it('``` then Shift+Enter opens a code block; Shift+Enter inside adds a line', () => {
    const e = mk();
    type(e, '```');
    expect(key(e, 'Enter', { shiftKey: true })).toBe(true);
    expect(blocks(e)).toEqual(['codeBlock']);
    type(e, '# a comment');
    expect(key(e, 'Enter', { shiftKey: true })).toBe(true);
    type(e, 'A_B=1');
    const out = rendered(e.getMarkdown());
    expect(out.types).toEqual(['code']);
    expect(out.code[0]).toBe('# a comment\nA_B=1');
  });

  it('a language after the fence is kept', () => {
    const e = mk();
    type(e, '```bash');
    key(e, 'Enter', { shiftKey: true });
    type(e, 'ls');
    expect(rendered(e.getMarkdown()).langs).toEqual(['bash']);
  });

  it('prose, Shift+Enter, ```, Shift+Enter keeps the prose and opens the block under it', () => {
    const e = mk();
    type(e, 'Should have been:');
    key(e, 'Enter', { shiftKey: true });                 // an ordinary line break
    type(e, '```');
    key(e, 'Enter', { shiftKey: true });
    expect(blocks(e)).toEqual(['paragraph', 'codeBlock']);
    type(e, ENV.split('\n')[0]);
    const out = rendered(e.getMarkdown());
    expect(out.types).toEqual(['paragraph', 'code']);
    expect(out.code[0]).toBe(ENV.split('\n')[0]);
  });

  it('a line holding only the fence, then Shift+Enter, closes the block', () => {
    const e = mk();
    type(e, '```');
    key(e, 'Enter', { shiftKey: true });
    type(e, 'A=1');
    key(e, 'Enter', { shiftKey: true });
    type(e, '```');
    key(e, 'Enter', { shiftKey: true });
    type(e, 'after');
    const out = rendered(e.getMarkdown());
    expect(out.types).toEqual(['code', 'paragraph']);
    expect(out.code[0]).toBe('A=1');
  });

  it('Shift+Enter in ordinary prose is still a line break', () => {
    const e = mk();
    type(e, 'one');
    key(e, 'Enter', { shiftKey: true });
    type(e, 'two');
    expect(e.getJSON().content[0].content.map((n) => n.type)).toEqual(['text', 'hardBreak', 'text']);
  });
});

describe('composer: the wiring itself', () => {
  it('Composer.jsx mounts composerExtensions and passes no option the library ignores', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/components/Composer.jsx', 'utf8');
    expect(src).toMatch(/extensions:\s*composerExtensions\(\)/);
    expect(src).not.toMatch(/transformPastedText|transformCopiedText/);
  });
});
