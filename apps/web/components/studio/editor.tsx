"use client";

import { autocompletion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
  MatchDecorator,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import * as React from "react";

export interface FactOption {
  ref: string;
  subject: string;
  kind: string;
}

/** Dims `{#id k=v}` attribute blocks (SPEC §9.9). */
const attrMatcher = new MatchDecorator({
  regexp: /\{#[^}\n]*\}|\{(?:fact|prio|lock)=[^}\n]*\}/g,
  decoration: Decoration.mark({ class: "cm-hh-attr" }),
});
const attrDimmer = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = attrMatcher.createDeco(view);
    }
    update(u: ViewUpdate) {
      this.decorations = attrMatcher.updateDeco(u, this.decorations);
    }
  },
  { decorations: (v) => v.decorations },
);

/** Minimal Typst highlighting for the Typst mode (code, comments, strings, headings). */
const typstLang = StreamLanguage.define<{ inBlock: boolean }>({
  startState: () => ({ inBlock: false }),
  token(stream, state) {
    if (state.inBlock) {
      if (stream.skipTo("*/")) {
        stream.pos += 2;
        state.inBlock = false;
      } else stream.skipToEnd();
      return "comment";
    }
    if (stream.match("//")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match("/*")) {
      state.inBlock = true;
      return "comment";
    }
    if (stream.match(/^"(?:[^"\\]|\\.)*"/)) return "string";
    if (stream.match(/^#[A-Za-z_][\w-]*/)) return "keyword";
    if (stream.match(/^=+ /)) return "heading";
    if (stream.match(/^\d+(\.\d+)?(pt|em|in|mm|cm|%)?/)) return "number";
    stream.next();
    return null;
  },
});

const hl = HighlightStyle.define([
  { tag: tags.heading, fontWeight: "600", color: "#111" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.link, color: "#0f5e6e" },
  { tag: tags.url, color: "#0f5e6e" },
  { tag: tags.list, color: "#71717a" },
  { tag: tags.comment, color: "#a1a1aa" },
  { tag: tags.string, color: "#047857" },
  { tag: tags.keyword, color: "#7c3aed" },
  { tag: tags.number, color: "#b45309" },
  { tag: tags.meta, color: "#a1a1aa" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "12.5px", backgroundColor: "white" },
  ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", lineHeight: "1.55" },
  ".cm-content": { padding: "8px 0" },
  ".cm-gutters": { backgroundColor: "#fafafa", color: "#a1a1aa", border: "none" },
  ".cm-hh-attr": { color: "#b4b4bb" },
  ".cm-activeLine": { backgroundColor: "#f4f4f5" },
});

export interface EditorHandle {
  setText(text: string): void;
  revealId(id: string): void;
}

export const Editor = React.forwardRef<
  EditorHandle,
  { value: string; onChange: (v: string) => void; facts?: FactOption[]; mode?: "rmd" | "typst"; readOnly?: boolean }
>(function Editor({ value, onChange, facts = [], mode = "rmd", readOnly = false }, ref) {
  const host = React.useRef<HTMLDivElement>(null);
  const view = React.useRef<EditorView | null>(null);
  const onChangeRef = React.useRef(onChange);
  onChangeRef.current = onChange;
  const factsRef = React.useRef(facts);
  factsRef.current = facts;

  React.useImperativeHandle(ref, () => ({
    setText(text: string) {
      const v = view.current;
      if (!v || v.state.doc.toString() === text) return;
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text } });
    },
    revealId(id: string) {
      const v = view.current;
      if (!v) return;
      const idx = v.state.doc.toString().indexOf(`{#${id}`);
      if (idx < 0) return;
      const line = v.state.doc.lineAt(idx);
      v.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
      v.focus();
    },
  }));

  React.useEffect(() => {
    const factCompletion = (ctx: CompletionContext): CompletionResult | null => {
      const m = ctx.matchBefore(/fact=(?:[\w]+,)*[\w]*$/);
      if (!m) return null;
      const lastComma = m.text.lastIndexOf(",");
      const from = m.from + (lastComma >= 0 ? lastComma + 1 : "fact=".length);
      return {
        from,
        options: factsRef.current.map((f) => ({
          label: f.ref,
          detail: `${f.kind}: ${f.subject.slice(0, 60)}`,
          type: "variable",
        })),
        validFor: /^\w*$/,
      };
    };
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        history(),
        highlightActiveLine(),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        mode === "rmd" ? markdown() : typstLang,
        syntaxHighlighting(hl),
        attrDimmer,
        autocompletion({ override: [factCompletion] }),
        EditorView.lineWrapping,
        EditorState.readOnly.of(readOnly),
        theme,
        EditorView.updateListener.of((u) => {
          if (u.docChanged) onChangeRef.current(u.state.doc.toString());
        }),
      ],
    });
    view.current = new EditorView({ state, parent: host.current! });
    return () => {
      view.current?.destroy();
      view.current = null;
    };
    // The editor owns its document after mount; external changes go through setText().
  }, [mode, readOnly]);

  return <div ref={host} className="h-full overflow-hidden" data-testid={`editor-${mode}`} />;
});
