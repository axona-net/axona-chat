// THE COMPOSER'S MARKDOWN WIRING.
//
// Two standard libraries do the work: `@tiptap/markdown` (which parses with
// `marked`) turns the rich editor into the markdown we send, and
// `react-markdown` (remark: CommonMark + GFM) renders what arrives. The fault
// Howard hit on #axona.dev (12-30) was in neither. It was here, in how the
// composer was wired:
//
//   1. The composer passed `transformPastedText: true` to `@tiptap/markdown`.
//      That option belongs to a different package; this one has no paste
//      handling at all and ignores it. So pasted text was never read as
//      markdown. A pasted fenced block became ordinary paragraphs, and on send
//      its backticks went out backslash-escaped: literal ``` on the reader's
//      screen and the fenced lines rendered as headings.
//   2. Enter sends and Shift+Enter makes a line break, so the editor's own
//      rule for opening a code block (``` then a space or Enter) was out of
//      reach for anyone typing ``` and then a new line. Inside a code block
//      Shift+Enter LEFT the block, so a second line of code could not be typed.
//
// What this module adds, for the rich view only (the raw view is a textarea
// and already sends exactly what is typed):
//
//   - Pasted plain text is parsed as markdown, with the same line-break rule
//     the reader uses (one newline is a line break).
//   - Inside a code block or inline code a paste stays literal.
//   - ``` (or ~~~, with an optional language) followed by Shift+Enter opens a
//     code block. Shift+Enter inside a code block adds a line. A line holding
//     only the fence, then Shift+Enter, closes the block.
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { Markdown } from '@tiptap/markdown';

const FENCE = /^(```|~~~)([A-Za-z0-9_+#.-]*)$/;

// True when the caret sits where markdown has no meaning: a code block, or
// text carrying the inline-code mark.
export function inCodeContext(state) {
  const { $from } = state.selection;
  if ($from.parent.type.spec.code) return true;
  const marks = state.storedMarks || $from.marks();
  return marks.some((m) => m.type.spec.code);
}

// The text of the line the caret is on inside a textblock, where lines are
// separated by hard breaks (a paragraph) or by "\n" (a code block). Returns
// null unless the caret is at the very end of the block.
function lastLine(state) {
  const { $from, empty } = state.selection;
  const parent = $from.parent;
  if (!empty || $from.parentOffset !== parent.content.size) return null;
  if (parent.type.spec.code) {
    const text = parent.textContent;
    const nl = text.lastIndexOf('\n');
    return { text: text.slice(nl + 1), from: $from.start() + (nl === -1 ? 0 : nl), whole: nl === -1 };
  }
  let breakAt = -1;
  let lineStart = 0;
  parent.forEach((child, offset) => {
    if (child.type.name === 'hardBreak') { breakAt = offset; lineStart = offset + child.nodeSize; }
  });
  const text = parent.textBetween(lineStart, parent.content.size, '', '');
  return { text, from: $from.start() + (breakAt === -1 ? 0 : breakAt), whole: breakAt === -1 };
}

function shiftEnter(editor) {
  const { state, view } = editor;
  const { $from } = state.selection;
  const parent = $from.parent;
  const codeBlock = state.schema.nodes.codeBlock;
  const line = lastLine(state);

  if (parent.type.spec.code) {
    // A line holding only the fence closes the block: drop that line and
    // carry on in a fresh paragraph below.
    if (line && FENCE.test(line.text) && !line.whole) {
      const tr = state.tr.delete(line.from, $from.end());
      const after = tr.mapping.map($from.after());
      const para = state.schema.nodes.paragraph.create();
      tr.insert(after, para);
      tr.setSelection(TextSelection.create(tr.doc, after + 1));
      view.dispatch(tr.scrollIntoView());
      return true;
    }
    // Otherwise Shift+Enter is a new line of code. Without this it leaves the
    // block, and code longer than one line cannot be typed.
    view.dispatch(state.tr.insertText('\n').scrollIntoView());
    return true;
  }

  if (!codeBlock || parent.type.name !== 'paragraph' || !line) return false;
  const m = FENCE.exec(line.text);
  if (!m) return false;
  const attrs = m[2] ? { language: m[2] } : {};
  const tr = state.tr;
  if (line.whole) {
    // The paragraph is only the fence: it becomes the code block.
    tr.delete($from.start(), $from.end());
    tr.setBlockType($from.start(), $from.start(), codeBlock, attrs);
  } else {
    // Text, a line break, then the fence: keep the text as its paragraph and
    // open the code block under it.
    tr.delete(line.from, $from.end());
    const after = tr.mapping.map($from.after());
    tr.insert(after, codeBlock.create(attrs));
    tr.setSelection(TextSelection.create(tr.doc, after + 1));
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

export const ComposerMarkdownInput = Extension.create({
  name: 'composerMarkdownInput',
  // Above the hard-break extension, whose Shift-Enter would run first and
  // either insert a break or leave the code block.
  priority: 1000,

  addKeyboardShortcuts() {
    return { 'Shift-Enter': () => shiftEnter(this.editor) };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin({
        key: new PluginKey('composerMarkdownPaste'),
        props: {
          handlePaste(view, event) {
            if (inCodeContext(view.state)) return false;        // literal, the editor's default
            const text = event?.clipboardData?.getData?.('text/plain');
            if (!text) return false;                             // images, files, HTML-only: default
            return pasteMarkdown(editor, text);
          },
        },
      }),
    ];
  },
});

// Insert `text` at the caret, read as markdown. Exported so the paste rule can
// be tested without a clipboard.
export function pasteMarkdown(editor, text) {
  if (!editor?.markdown) return false;
  const normal = String(text).replace(/\r\n?/g, '\n');
  const doc = editor.markdown.parse(normal);
  const blocks = doc?.content || [];
  if (blocks.length === 0) return false;
  // One paragraph (a word, a path, a sentence) joins the line being typed.
  // Anything with block structure is inserted as blocks.
  if (blocks.length === 1 && blocks[0].type === 'paragraph') {
    return editor.commands.insertContent(blocks[0].content || []);
  }
  return editor.commands.insertContent(blocks);
}

// The one extension list the composer mounts. `breaks: true` makes the
// composer read a single newline the way the reader renders it (remark-breaks).
export function composerExtensions() {
  return [
    StarterKit,
    Markdown.configure({ markedOptions: { gfm: true, breaks: true } }),
    ComposerMarkdownInput,
  ];
}
