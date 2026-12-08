import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { json } from '@codemirror/lang-json';
import { liquid } from '@codemirror/lang-liquid';
import {
  bracketMatching,
  defaultHighlightStyle,
  indentOnInput,
  syntaxHighlighting,
  type LanguageSupport,
} from '@codemirror/language';
import { lintGutter, setDiagnostics, type Diagnostic as LintDiagnostic } from '@codemirror/lint';
import { EditorState, type Extension } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import type { Diagnostic } from '@vibelog/engine';

function language(path: string): LanguageSupport | null {
  if (path.endsWith('.liquid')) return liquid();
  if (path.endsWith('.css')) return css();
  if (path.endsWith('.json')) return json();
  if (path.endsWith('.html')) return html();
  return null;
}

/** A fresh editor state for one file; each file keeps its own state and undo history. */
export function fileState(
  path: string,
  text: string,
  onChange: (text: string) => void,
): EditorState {
  const extensions: Extension[] = [
    lineNumbers(),
    highlightActiveLineGutter(),
    history(),
    drawSelection(),
    indentOnInput(),
    bracketMatching(),
    highlightActiveLine(),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    lintGutter(),
    keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
    EditorView.lineWrapping,
    EditorView.updateListener.of((update) => {
      if (update.docChanged) onChange(update.state.doc.toString());
    }),
  ];
  const support = language(path);
  if (support) extensions.push(support);
  return EditorState.create({ doc: text, extensions });
}

/** Shows the engine's diagnostics for this file in the editor, at their line and column. */
export function showDiagnostics(view: EditorView, diagnostics: readonly Diagnostic[]): void {
  const { doc } = view.state;
  const items: LintDiagnostic[] = diagnostics.map((item) => {
    const line = doc.line(Math.min(Math.max(item.line ?? 1, 1), doc.lines));
    const from = Math.min(line.from + Math.max((item.column ?? 1) - 1, 0), line.to);
    return {
      from,
      to: item.column ? Math.min(from + 1, line.to) : line.to,
      severity: item.severity,
      message: `${item.message} (${item.code})`,
    };
  });
  view.dispatch(setDiagnostics(view.state, items));
}

export function goToLine(view: EditorView, line: number): void {
  const target = view.state.doc.line(Math.min(Math.max(line, 1), view.state.doc.lines));
  view.dispatch({ selection: { anchor: target.from }, scrollIntoView: true });
  view.focus();
}
