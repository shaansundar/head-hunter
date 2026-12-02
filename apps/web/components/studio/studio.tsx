"use client";

import type { FitCheck, Hunk } from "@hh/resume";
import { parseRmd } from "@hh/resume/rmd/parse";
import {
  CheckCircle2,
  Download,
  GitBranch,
  GitPullRequestArrow,
  History,
  Lock,
  Save,
  Unlock,
  XCircle,
} from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { cn, fmtDate } from "@/lib/utils";
import { Editor, type EditorHandle, type FactOption } from "./editor";

export interface StudioDoc {
  id: string;
  kind: string;
  title: string;
  templateName: string;
  pageBudget: number;
  locked: boolean;
  status: string;
  parentTitle: string | null;
  parentId: string | null;
}

export interface StudioProps {
  doc: StudioDoc;
  contentMd: string;
  templates: { name: string; label: string; atsSafe: boolean; kind: string }[];
  facts: FactOption[];
  revisions: { id: string; author: string; message: string; createdAt: string }[];
  lastCompile: {
    id: string;
    status: string;
    pdfArtifactId: string | null;
    pages: number | null;
    lint: LintSummary | null;
    fitStatus: string | null;
  } | null;
  templateSource: Record<string, string>;
}

interface LintSummary {
  ok: boolean;
  coverage: number;
  orderOk: boolean;
  issues: { severity: string; code: string; message: string }[];
}

type Preview = {
  ok: boolean;
  svgs: string[];
  fit: FitCheck | null;
  issues: { line: number; severity: string; message: string }[];
  error?: string;
  ms: number;
};

function Check({ ok, label }: { ok: boolean | null; label: string }) {
  return (
    <span
      className={cn(
        "flex items-center gap-1",
        ok === null ? "text-zinc-400" : ok ? "text-emerald-700" : "text-red-600",
      )}
    >
      {ok === false ? <XCircle size={12} /> : <CheckCircle2 size={12} />} {label}
    </span>
  );
}

export function Studio(props: StudioProps) {
  const router = useRouter();
  const editor = React.useRef<EditorHandle>(null);
  const [text, setText] = React.useState(props.contentMd);
  const [saved, setSaved] = React.useState(props.contentMd);
  const [template, setTemplate] = React.useState(props.doc.templateName);
  const [preview, setPreview] = React.useState<Preview | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<"preview" | "changes" | "history">("preview");
  const [mode, setMode] = React.useState<"rmd" | "typst">("rmd");
  const [compile, setCompile] = React.useState(props.lastCompile);
  const dirty = text !== saved;

  // New server content (push, rebase, restore, agent edits) replaces the editor text when there are no unsaved edits.
  const savedRef = React.useRef(saved);
  savedRef.current = saved;
  const textRef = React.useRef(text);
  textRef.current = text;
  React.useEffect(() => {
    if (props.contentMd === savedRef.current) return;
    if (textRef.current !== savedRef.current) return;
    setText(props.contentMd);
    setSaved(props.contentMd);
    editor.current?.setText(props.contentMd);
  }, [props.contentMd]);

  // Debounced live preview (server SVG).
  React.useEffect(() => {
    const t = setTimeout(async () => {
      const res = await fetch("/api/studio/preview", {
        method: "POST",
        body: JSON.stringify({ rmd: text, template, kind: props.doc.kind }),
      });
      if (res.ok) setPreview((await res.json()) as Preview);
    }, 250);
    return () => clearTimeout(t);
  }, [text, template, props.doc.kind]);

  const outline = React.useMemo(() => {
    try {
      return parseRmd(text).ast.sections;
    } catch {
      return [];
    }
  }, [text]);

  async function act(body: Record<string, unknown>, label: string) {
    setBusy(label);
    try {
      const res = await fetch(`/api/studio/docs/${props.doc.id}`, { method: "POST", body: JSON.stringify(body) });
      if (!res.ok) {
        toast.error(await res.text());
        return null;
      }
      return (await res.json()) as Record<string, unknown>;
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    const r = await act({ action: "save", contentMd: withTemplate(text, template), message: "edit" }, "save");
    if (r) {
      const normalized = String(r.contentMd);
      setSaved(normalized);
      setText(normalized);
      editor.current?.setText(normalized);
      toast.success("Revision saved");
      router.refresh();
    }
  }

  async function compilePdf() {
    if (dirty) await save();
    const r = await act({ action: "compile", templateName: template }, "compile");
    if (!r) return;
    const c = r.compilation as {
      id: string;
      status: string;
      pdfArtifactId: string | null;
      pages: number | null;
      lintReport: LintSummary | null;
      fitReport: { status: string } | null;
    };
    setCompile({
      id: c.id,
      status: c.status,
      pdfArtifactId: c.pdfArtifactId,
      pages: c.pages,
      lint: c.lintReport,
      fitStatus: c.fitReport?.status ?? null,
    });
    if (c.status === "ok") toast.success(`Compiled: ${c.pages} page(s)`);
    else
      toast.error(c.status === "fit_failed" ? "Fit failed: the content does not fit the page budget" : "Compile error");
  }

  function toggleLock(id: string) {
    const re = new RegExp(`\\{#${id.replace(/[-]/g, "\\-")}([^}]*)\\}`);
    const m = text.match(re);
    if (!m) return;
    const attrs = m[1] ?? "";
    const next = /\block=\w*/.test(attrs) ? attrs.replace(/\s*\block=\w*/, "") : `${attrs} lock=true`;
    const updated = text.replace(re, `{#${id}${next}}`);
    setText(updated);
    editor.current?.setText(updated);
  }

  const fit = preview?.fit;
  const lint = compile?.lint;
  return (
    <div className="flex h-[calc(100vh-7.5rem)] flex-col">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Select
          value={template}
          onChange={(e) => setTemplate(e.target.value)}
          className="w-48"
          data-testid="template-picker"
        >
          {props.templates.map((t) => (
            <option key={t.name} value={t.name}>
              {t.label}
              {t.atsSafe ? "" : " (not ATS-safe)"}
              {t.kind === "recreated" ? " · my design" : ""}
            </option>
          ))}
        </Select>
        <div className="flex rounded-md border border-zinc-300 text-xs">
          {(["rmd", "typst"] as const).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={cn("px-2.5 py-1", mode === m && "bg-zinc-900 text-white")}
            >
              {m === "rmd" ? "Markdown" : "Typst"}
            </button>
          ))}
        </div>
        <Button size="sm" onClick={save} disabled={!dirty || !!busy} data-testid="studio-save">
          <Save size={13} /> {busy === "save" ? "Saving…" : dirty ? "Save revision" : "Saved"}
        </Button>
        <Button size="sm" variant="outline" onClick={compilePdf} disabled={!!busy} data-testid="studio-compile">
          {busy === "compile" ? "Compiling…" : "Compile PDF (auto-fit + lint)"}
        </Button>
        {compile?.pdfArtifactId ? (
          <a
            className="text-xs underline"
            href={`/api/artifacts/${compile.pdfArtifactId}`}
            target="_blank"
            rel="noreferrer"
            data-testid="studio-pdf"
          >
            Open PDF
          </a>
        ) : null}
        <a
          className="flex items-center gap-1 text-xs text-zinc-600 underline"
          href={`/api/studio/docs/${props.doc.id}?export=rmd`}
        >
          <Download size={12} /> RMD
        </a>
        <a
          className="flex items-center gap-1 text-xs text-zinc-600 underline"
          href={`/api/studio/docs/${props.doc.id}?export=zip`}
        >
          <Download size={12} /> Typst zip
        </a>
        <ForkButton docId={props.doc.id} kind={props.doc.kind} />
        <Button
          size="sm"
          variant="ghost"
          onClick={async () => {
            if (await act({ action: "lock", locked: !props.doc.locked }, "lock")) router.refresh();
          }}
        >
          {props.doc.locked ? <Lock size={13} /> : <Unlock size={13} />}{" "}
          {props.doc.locked ? "Locked for agents" : "Lock"}
        </Button>
      </div>

      <div
        className="mb-2 flex flex-wrap items-center gap-3 rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-xs"
        data-testid="fit-status"
      >
        {fit ? (
          <>
            {fit.pageBudget === null ? (
              <span className="text-zinc-500" title="Masters are never sent, so they show everything (ADR 011)">
                {fit.pages} page{fit.pages > 1 ? "s" : ""}, no limit
              </span>
            ) : (
              <Check
                ok={fit.pages <= fit.pageBudget}
                label={`${fit.pages}/${fit.pageBudget} page${fit.pageBudget > 1 ? "s" : ""}`}
              />
            )}
            <Check ok={!fit.violations.some((v) => v.code === "orphan_heading")} label="no orphans" />
            <Check ok={!fit.violations.some((v) => v.code === "split_entry")} label="no split entries" />
            {fit.pageBudget === 2 && fit.lastPageFill !== null ? (
              <Check ok={fit.lastPageFill >= 0.35} label={`last page ${Math.round(fit.lastPageFill * 100)}%`} />
            ) : null}
            {fit.warnings.length ? <span className="text-amber-700">{fit.warnings.length} long bullet(s)</span> : null}
          </>
        ) : (
          <span className="text-zinc-400">
            {preview?.error ?? (preview?.issues.length ? preview.issues[0]!.message : "Rendering…")}
          </span>
        )}
        <span className="text-zinc-300">|</span>
        {lint ? (
          <Check
            ok={lint.ok}
            label={lint.ok ? "ATS ✓" : `ATS: ${lint.issues.find((i) => i.severity === "error")?.code ?? "issues"}`}
          />
        ) : (
          <span className="text-zinc-400">ATS: compile to lint</span>
        )}
        {compile ? <Badge tone={compile.status === "ok" ? "good" : "bad"}>{compile.status}</Badge> : null}
        {preview ? <span className="ml-auto text-zinc-400">{preview.ms} ms</span> : null}
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-[200px_minmax(0,1fr)_minmax(0,1fr)] gap-3">
        <div className="overflow-y-auto rounded-md border border-zinc-200 bg-white p-2 text-xs" data-testid="outline">
          <div className="mb-1 font-semibold text-zinc-700">Outline</div>
          {outline.map((s) => (
            <div key={s.id || s.title} className="mb-1.5">
              <button className="font-medium hover:underline" onClick={() => editor.current?.revealId(s.id)}>
                {s.title || "(untitled)"}
              </button>
              {s.blocks.map((b) =>
                b.type === "entry" ? (
                  <div key={b.id} className="ml-2 mt-0.5">
                    <div className="flex items-center gap-1">
                      <button
                        className="truncate text-left text-zinc-700 hover:underline"
                        onClick={() => editor.current?.revealId(b.id)}
                      >
                        {b.title}
                      </button>
                    </div>
                    {b.bullets.map((bl) => (
                      <div key={bl.id} className="ml-2 flex items-center gap-1 text-zinc-500">
                        {bl.attrs.prio ? (
                          <span className="rounded bg-zinc-100 px-1 text-[9px]">p{bl.attrs.prio}</span>
                        ) : null}
                        <button
                          className="flex-1 truncate text-left hover:underline"
                          onClick={() => editor.current?.revealId(bl.id)}
                          title={bl.text}
                        >
                          {bl.text}
                        </button>
                        {bl.id ? (
                          <button
                            onClick={() => toggleLock(bl.id)}
                            title="Lock for agents"
                            className={bl.attrs.lock ? "text-zinc-900" : "text-zinc-300"}
                          >
                            <Lock size={10} />
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null,
              )}
            </div>
          ))}
        </div>

        <div className="min-h-0 overflow-hidden rounded-md border border-zinc-200">
          {mode === "rmd" ? (
            <Editor ref={editor} value={text} onChange={setText} facts={props.facts} mode="rmd" />
          ) : (
            <Editor
              key={template}
              value={props.templateSource[template] ?? "// template source unavailable"}
              onChange={() => {}}
              mode="typst"
              readOnly
            />
          )}
        </div>

        <div className="flex min-h-0 flex-col">
          <div className="mb-1 flex gap-1 text-xs">
            {(["preview", "changes", "history"] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={cn(
                  "rounded px-2 py-0.5 capitalize",
                  tab === t ? "bg-zinc-900 text-white" : "text-zinc-600 hover:bg-zinc-100",
                )}
              >
                {t}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto rounded-md border border-zinc-200 bg-zinc-100 p-3">
            {tab === "preview" ? (
              <div className="space-y-3" data-testid="preview">
                {preview?.svgs.map((svg, i) => (
                  <div
                    key={i}
                    className="bg-white shadow-sm [&_svg]:h-auto [&_svg]:w-full"
                    dangerouslySetInnerHTML={{ __html: svg }}
                  />
                ))}
                {preview && !preview.ok ? (
                  <div className="rounded bg-red-50 p-2 text-xs text-red-700">
                    {preview.error ?? preview.issues.map((i) => `line ${i.line}: ${i.message}`).join("\n")}
                  </div>
                ) : null}
              </div>
            ) : tab === "changes" ? (
              <ChangesPanel
                docId={props.doc.id}
                parentTitle={props.doc.parentTitle}
                onText={(t) => {
                  setText(t);
                  setSaved(t);
                  editor.current?.setText(t);
                }}
              />
            ) : (
              <div className="space-y-1 text-xs">
                {props.revisions.map((r, i) => (
                  <div key={r.id} className="flex items-center gap-2 rounded bg-white px-2 py-1.5">
                    <History size={12} className="text-zinc-400" />
                    <span className="font-mono text-zinc-400">{r.id.slice(-6)}</span>
                    <span className="flex-1">{r.message || "(no message)"}</span>
                    <Badge>{r.author}</Badge>
                    <span className="text-zinc-400">{fmtDate(r.createdAt)}</span>
                    {i > 0 ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          const res = await act({ action: "restore", revisionId: r.id }, "restore");
                          if (res) {
                            const t = String(res.contentMd);
                            setText(t);
                            setSaved(t);
                            editor.current?.setText(t);
                            router.refresh();
                          }
                        }}
                      >
                        Restore
                      </Button>
                    ) : (
                      <span className="text-emerald-700">head</span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Keeps the template picker in the saved front matter. */
function withTemplate(text: string, template: string): string {
  if (!text.startsWith("---")) return text;
  return /^template:.*$/m.test(text)
    ? text.replace(/^template:.*$/m, `template: ${template}`)
    : text.replace(/^---\n/, `---\ntemplate: ${template}\n`);
}

function ForkButton({ docId, kind }: { docId: string; kind: string }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [title, setTitle] = React.useState("");
  const childKind = kind === "master" ? "track" : "job";
  if (kind === "job" || kind === "letter") return null;
  return open ? (
    <form
      className="flex items-center gap-1"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await fetch(`/api/studio/docs/${docId}`, {
          method: "POST",
          body: JSON.stringify({ action: "fork", kind: childKind, title }),
        });
        if (!res.ok) return toast.error(await res.text());
        const { id } = (await res.json()) as { id: string };
        router.push(`/studio?doc=${id}`);
      }}
    >
      <Input
        className="h-7 w-48"
        placeholder={childKind === "track" ? "Track name" : "Company — role"}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <Button size="sm" type="submit" disabled={!title}>
        Fork
      </Button>
    </form>
  ) : (
    <Button size="sm" variant="ghost" onClick={() => setOpen(true)} data-testid="studio-fork">
      <GitBranch size={13} /> Fork {childKind === "track" ? "track master" : "job version"}
    </Button>
  );
}

function ChangesPanel({
  docId,
  parentTitle,
  onText,
}: {
  docId: string;
  parentTitle: string | null;
  onText: (t: string) => void;
}) {
  const router = useRouter();
  const [data, setData] = React.useState<{ ours: Hunk[]; theirs: Hunk[]; behind: boolean } | null>(null);
  const [conflicts, setConflicts] = React.useState<
    { id: string; label: string; ours?: unknown; theirs?: unknown }[] | null
  >(null);
  const [choices, setChoices] = React.useState<Record<string, "ours" | "theirs">>({});
  const load = React.useCallback(async () => {
    const res = await fetch(`/api/studio/docs/${docId}`);
    setData((await res.json()) as typeof data);
  }, [docId]);
  React.useEffect(() => {
    void load();
  }, [load]);
  if (!parentTitle)
    return (
      <p className="text-xs text-zinc-500">
        This is the master document. Forks show their changes against their parent here.
      </p>
    );
  if (!data) return <p className="text-xs text-zinc-500">Loading…</p>;

  async function post(body: Record<string, unknown>) {
    const res = await fetch(`/api/studio/docs/${docId}`, { method: "POST", body: JSON.stringify(body) });
    if (!res.ok) {
      toast.error(await res.text());
      return null;
    }
    return (await res.json()) as Record<string, unknown>;
  }

  return (
    <div className="space-y-2 text-xs" data-testid="changes">
      <div className="flex items-center gap-2">
        <span className="text-zinc-600">
          {data.ours.length} change(s) against <b>{parentTitle}</b>
        </span>
        {data.behind ? (
          <Button
            size="sm"
            variant="outline"
            onClick={async () => {
              const r = await post({ action: "rebase" });
              if (!r) return;
              if (r.committed) {
                toast.success("Rebased onto the parent");
                onText(String(r.preview));
                router.refresh();
                void load();
              } else setConflicts(r.conflicts as typeof conflicts);
            }}
          >
            <GitPullRequestArrow size={12} /> Rebase on parent ({data.theirs.length} new)
          </Button>
        ) : (
          <Badge tone="good">up to date</Badge>
        )}
      </div>
      {conflicts ? (
        <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-2">
          <div className="font-semibold">Resolve {conflicts.length} conflict(s)</div>
          {conflicts.map((c) => (
            <div key={c.id} className="rounded bg-white p-2">
              <div className="mb-1">{c.label}</div>
              <div className="grid grid-cols-2 gap-2">
                {(["ours", "theirs"] as const).map((side) => (
                  <label
                    key={side}
                    className={cn(
                      "cursor-pointer rounded border p-1.5",
                      (choices[c.id] ?? "theirs") === side ? "border-zinc-900" : "border-zinc-200",
                    )}
                  >
                    <input
                      type="radio"
                      className="mr-1"
                      checked={(choices[c.id] ?? "theirs") === side}
                      onChange={() => setChoices({ ...choices, [c.id]: side })}
                    />
                    {side === "ours" ? "This version" : "Parent"}:{" "}
                    {typeof c[side] === "object" ? JSON.stringify(c[side]) : String(c[side] ?? "(removed)")}
                  </label>
                ))}
              </div>
            </div>
          ))}
          <Button
            size="sm"
            onClick={async () => {
              const r = await post({
                action: "rebase",
                choices: Object.fromEntries(conflicts.map((c) => [c.id, choices[c.id] ?? "theirs"])),
              });
              if (r?.committed) {
                setConflicts(null);
                onText(String(r.preview));
                router.refresh();
                void load();
              }
            }}
          >
            Apply resolution
          </Button>
        </div>
      ) : null}
      {data.ours.map((h) => (
        <div key={h.id} className="rounded bg-white p-2" data-testid="hunk">
          <div className="mb-1 flex items-center gap-2">
            <Badge tone={h.op === "add" ? "good" : h.op === "remove" ? "bad" : "info"}>{h.op}</Badge>
            <span className="font-mono text-zinc-400">{h.nodeId}</span>
            <span className="ml-auto flex gap-1">
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  if (await post({ action: "push", hunkIds: [h.id] })) {
                    toast.success("Pushed to parent");
                    void load();
                  }
                }}
              >
                Push to parent
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={async () => {
                  const r = await post({ action: "revert", hunkIds: [h.id] });
                  if (r) {
                    onText(String(r.contentMd));
                    void load();
                  }
                }}
              >
                Reject
              </Button>
            </span>
          </div>
          {h.words ? (
            <div className="leading-relaxed">
              {h.words.map((w, i) => (
                <span
                  key={i}
                  className={
                    w.type === "add"
                      ? "bg-emerald-100 text-emerald-900"
                      : w.type === "del"
                        ? "bg-red-100 text-red-800 line-through"
                        : ""
                  }
                >
                  {w.text}
                </span>
              ))}
            </div>
          ) : (
            <div className="text-zinc-600">{h.label}</div>
          )}
        </div>
      ))}
    </div>
  );
}
