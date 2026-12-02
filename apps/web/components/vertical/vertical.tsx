"use client";

// Client code imports only the pure schema module, never the @hh/core index (it pulls in node:fs).
import {
  answerText,
  formatMoney,
  type TrackSearch,
  type VerticalQuestion,
  type VerticalState,
  type WidgetAnswer,
} from "@hh/core/schemas/index";
import { AlertCircle, Check, CornerDownLeft, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { useLive } from "@/components/live";
import { QuestionScreen } from "@/components/questionnaire/question";
import { Frame, fmtTime, StepIcon, StepNumber, useElapsed } from "@/components/questionnaire/questionnaire";
import { cn } from "@/lib/utils";
import type { VerticalView } from "@/lib/vertical";

const LINKS = [
  { href: "/tracks", label: "Tracks" },
  { href: "/", label: "Exit" },
];

/** A step that has been running this long probably died with the worker: offer to try again. */
const STUCK_SEC = 8 * 60;

/**
 * A new vertical on request (ADR 010), full screen: 1 → describe the role, a thinking screen that shows what the
 * planner is looking at, one question per screen (the overlap choice and a weak-fit check first), at most one round of
 * follow-ups, then the drafted track to review and confirm. Confirming starts the hunt at once.
 */
export function VerticalFlow({
  initial,
  tracks,
}: {
  initial: VerticalView | null;
  tracks: { title: string; status: string }[];
}) {
  const router = useRouter();
  const [view, setView] = React.useState<VerticalView | null>(initial);
  const [viewing, setViewing] = React.useState<string | null>(null);
  const [dir, setDir] = React.useState<"forward" | "back">("forward");
  const seq = React.useRef(0);
  const applied = React.useRef(0);
  const apply = React.useCallback((n: number, v: VerticalView | null) => {
    if (n < applied.current) return;
    applied.current = n;
    setView(v);
  }, []);

  const post = React.useCallback(
    async (body: Record<string, unknown>) => {
      const n = ++seq.current;
      const r = await fetch("/api/verticals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        toast.error(await r.text());
        return null;
      }
      const v = (await r.json()) as VerticalView | null;
      apply(n, v);
      return v;
    },
    [apply],
  );
  const refresh = React.useCallback(async () => {
    if (!view) return;
    const n = ++seq.current;
    const r = await fetch(`/api/verticals?id=${encodeURIComponent(view.id)}`, { cache: "no-store" });
    if (r.ok) apply(n, (await r.json()) as VerticalView | null);
  }, [apply, view]);

  useLive(
    (e) => {
      if (!view) return;
      if (e.type === "vertical.changed" && e.id === view.id) void refresh();
      if (e.type === "run.step" && e.agent === "vertical_planner") void refresh();
    },
    [view?.id, refresh],
  );
  const s = view?.state;
  const waiting = !!s && (s.phase === "thinking" || s.phase === "drafting" || s.phase === "saving");
  React.useEffect(() => {
    if (!waiting) return;
    const t = window.setInterval(() => void refresh(), 4000); // in case a live event is missed
    return () => window.clearInterval(t);
  }, [waiting, refresh]);

  const answer = React.useCallback(
    (q: VerticalQuestion, a: WidgetAnswer) => {
      if (!view) return;
      // Optimistic: the next question (or the drafting screen) shows now; the server's state replaces this.
      setView({
        ...view,
        state: {
          ...view.state,
          questions: view.state.questions.map((x) =>
            x.id === q.id
              ? {
                  ...x,
                  answer: a,
                  status: a.kind === "skip" ? "skipped" : "answered",
                  answeredAt: new Date().toISOString(),
                }
              : x,
          ),
        },
      });
      setDir("forward");
      setViewing(null);
      void post({ action: "answer", id: view.id, questionId: q.id, answer: a });
    },
    [post, view],
  );

  const fresh = !view || view.status === "archived";
  if (fresh || !s) {
    return (
      <Frame progress={0.02} section="New vertical" links={LINKS} testId="vertical">
        <Body>
          <Describe tracks={tracks} onStart={(request) => post({ action: "start", request })} />
        </Body>
      </Frame>
    );
  }

  const questions = s.questions;
  const closed = questions.filter((q) => q.status !== "open").length;
  const current =
    s.phase === "asking"
      ? ((viewing ? questions.find((q) => q.id === viewing) : null) ?? questions.find((q) => q.status === "open"))
      : undefined;
  const idx = current ? questions.indexOf(current) : questions.length;
  const prev = [...questions.slice(0, idx)].reverse().find((q) => q.status !== "open");
  const back = () => {
    if (!prev) return;
    setDir("back");
    setViewing(prev.id);
  };
  const startOver = () => {
    if (view.status === "active") void post({ action: "discard", id: view.id });
    setView(null);
    setViewing(null);
  };

  let body: React.ReactNode;
  let progress = 1;
  if (s.phase === "thinking") {
    progress = 0.1;
    body = <Working view={view} step="plan" post={post} onStartOver={startOver} />;
  } else if (s.phase === "asking" && current) {
    progress = 0.15 + 0.55 * (closed / Math.max(1, questions.length));
    body = (
      <div className="w-full">
        {s.findings?.understood ? (
          <p className="mb-8 text-sm text-zinc-500" data-testid="v-understood">
            New vertical: <span className="text-zinc-700">{s.findings.understood}</span>
          </p>
        ) : null}
        <QuestionScreen
          key={`${current.id}:${current.answeredAt ?? ""}`}
          q={current}
          number={idx + 2}
          dir={dir}
          canBack={!!prev}
          onAnswer={(a) => answer(current, a)}
          onBack={back}
        />
      </div>
    );
  } else if (s.phase === "asking" || s.phase === "drafting") {
    // All answered: the draft is (about to be) written.
    progress = 0.75;
    body = <Working view={view} step="draft" post={post} onStartOver={startOver} />;
  } else if (s.phase === "review" && s.result) {
    progress = 0.88;
    body = (
      <Review
        view={view}
        onConfirm={async (edits) => {
          if (edits && !(await post({ action: "edit", id: view.id, ...edits }))) return;
          await post({ action: "confirm", id: view.id });
        }}
        onChange={() => {
          const last = [...questions].reverse().find((q) => q.status !== "open");
          if (!last) return;
          setDir("back");
          void post({ action: "reopen", id: view.id, questionId: last.id });
        }}
        onDiscard={startOver}
      />
    );
  } else if (s.phase === "saving") {
    progress = 0.95;
    body = <Saving result={s.result} />;
  } else if (s.phase === "stopped") {
    body = <Stopped onAgain={startOver} onTracks={() => router.push("/tracks")} />;
  } else {
    body = <Done state={s} onAgain={startOver} onTracks={() => router.push("/tracks")} />;
  }
  return (
    <Frame progress={progress} section="New vertical" links={LINKS} testId="vertical">
      <Body>{body}</Body>
    </Frame>
  );
}

const Body = ({ children }: { children: React.ReactNode }) => (
  <div className="mx-auto flex min-h-full w-full max-w-2xl items-center px-6 py-16">{children}</div>
);

// ---------------------------------------------------------------------------------------------------------------
// 1 → describe the role

function Describe({
  tracks,
  onStart,
}: {
  tracks: { title: string; status: string }[];
  onStart: (request: string) => Promise<unknown>;
}) {
  const [text, setText] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [hint, setHint] = React.useState<string | null>(null);
  const ref = React.useRef<HTMLTextAreaElement>(null);
  React.useEffect(() => ref.current?.focus({ preventScroll: true }), []);
  const submit = async () => {
    if (busy) return;
    if (text.trim().length < 3) return setHint("Describe the role first.");
    setBusy(true);
    const v = await onStart(text.trim());
    if (!v) setBusy(false);
  };
  const live = tracks.filter((t) => t.status !== "proposed");
  return (
    <div className="q-screen w-full" data-testid="v-describe">
      <div className="flex gap-3">
        <StepNumber n={1} />
        <div className="min-w-0 flex-1">
          <h2 className="text-2xl leading-snug font-medium text-zinc-900">What kind of role should I hunt for?</h2>
          <p className="mt-1.5 text-base text-zinc-500">
            Describe it in your own words: the role, the kind of company, anything that matters to you. I'll check the
            market and your experience, then ask a few questions.
          </p>
          <textarea
            ref={ref}
            data-testid="v-request"
            value={text}
            rows={3}
            maxLength={1000}
            disabled={busy}
            onChange={(e) => {
              setText(e.target.value);
              setHint(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder="e.g. Solutions engineer at developer-tools startups, remote for a European company"
            className="mt-7 w-full resize-none border-0 border-b-2 border-zinc-300 bg-transparent px-0 py-2 text-xl outline-none placeholder:text-zinc-300 focus:border-zinc-900"
          />
          <div className="mt-7 flex items-center gap-3">
            <button
              type="button"
              data-testid="v-start"
              disabled={busy}
              onClick={() => void submit()}
              className="flex items-center gap-1.5 rounded-md bg-zinc-900 px-4 py-2 text-base font-medium text-white disabled:opacity-60"
            >
              {busy ? <Loader2 size={16} className="animate-spin" /> : null} OK <Check size={16} />
            </button>
            <span className="flex items-center gap-1 text-sm text-zinc-500">
              press <kbd>Enter</kbd>
              <CornerDownLeft size={12} />
            </span>
          </div>
          {hint ? (
            <p className="mt-3 text-sm text-amber-700" role="status">
              {hint}
            </p>
          ) : null}
          {live.length ? (
            <p className="mt-10 text-sm text-zinc-500" data-testid="v-existing">
              Already hunting: {live.map((t) => t.title).join(" · ")}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Thinking and drafting: what the planner is actually doing

function Working({
  view,
  step,
  post,
  onStartOver,
}: {
  view: VerticalView;
  step: "plan" | "draft";
  post: (b: Record<string, unknown>) => Promise<unknown>;
  onStartOver: () => void;
}) {
  const s = view.state;
  const st = step === "plan" ? s.plan : s.draft;
  const elapsed = useElapsed(st.startedAt ?? s.startedAt);
  const failed = st.status === "failed";
  const stuck = !failed && (elapsed?.sec ?? 0) > STUCK_SEC;
  const answered = s.questions.filter((q) => q.status === "answered").length;
  const first =
    step === "plan"
      ? "Reading your profile and your tracks"
      : answered
        ? `Reading your ${answered === 1 ? "answer" : `${answered} answers`}`
        : "Reading what I found";
  const lines = [first, ...view.activity];
  const widening =
    step === "draft" &&
    s.questions.some((q) => q.id === "overlap" && q.answer?.kind === "value" && q.answer.value === "widen");
  return (
    <div className="q-screen w-full" data-testid={step === "plan" ? "v-thinking" : "v-drafting"}>
      <h2 className="text-2xl font-medium text-zinc-900">
        {step === "plan" ? "Thinking it through" : widening ? "Working out what to add" : "Drafting your track"}
      </h2>
      <blockquote
        className="mt-3 border-l-2 border-zinc-200 pl-3 text-base text-zinc-600"
        data-testid="v-request-shown"
      >
        {s.request}
      </blockquote>
      <ol className="mt-8 space-y-3" data-testid="v-activity">
        {lines.map((line, i) => {
          const last = i === lines.length - 1;
          const status = failed && last ? "failed" : last ? "running" : "done";
          return (
            <li key={`${i}:${line}`} className="v-line flex gap-3" data-status={status}>
              <div className="pt-1">
                <StepIcon status={status} />
              </div>
              <div className={cn("min-w-0 flex-1 text-lg", last ? "text-zinc-900" : "text-zinc-500")}>{line}</div>
            </li>
          );
        })}
      </ol>
      {failed && st.error ? (
        <p className="mt-4 flex items-start gap-2 text-sm text-red-700">
          <AlertCircle size={16} className="mt-0.5 shrink-0" /> {st.error}
        </p>
      ) : null}
      {view.llmPausedUntil ? (
        <p className="mt-6 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Claude's usage limit is reached. This continues by itself at {fmtTime(view.llmPausedUntil)}.
        </p>
      ) : null}
      <div className="mt-8 flex items-center gap-4 text-sm text-zinc-500">
        {elapsed && !failed ? <span className="tabular-nums">{elapsed.label}</span> : null}
        {!failed && !stuck ? <span>This usually takes a minute or two. You can leave; it keeps going.</span> : null}
        {failed || stuck ? (
          <button
            type="button"
            data-testid="v-retry"
            className="rounded-md bg-zinc-900 px-3 py-1.5 text-white"
            onClick={() => void post({ action: "retry", id: view.id })}
          >
            Try again
          </button>
        ) : null}
        {failed || stuck ? (
          <button type="button" className="underline underline-offset-2 hover:text-zinc-900" onClick={onStartOver}>
            Start over
          </button>
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Review: the drafted track (or what widening adds), editable, then confirm

function cite(text: string) {
  return text.split(/(\[f_[a-z0-9]+\])/gi).map((part, i) =>
    /^\[f_[a-z0-9]+\]$/i.test(part) ? (
      <span key={i} className="rounded bg-zinc-100 px-1 font-mono text-[10px] text-zinc-500">
        {part.slice(1, -1)}
      </span>
    ) : (
      part
    ),
  );
}

const SEARCH_FIELDS: { key: keyof TrackSearch; label: string; hint: string }[] = [
  { key: "titles", label: "Job titles to search", hint: "LinkedIn uses the first three" },
  { key: "keywords", label: "Title keywords", hint: "a job title with any of these matches" },
  { key: "exclude", label: "Leave out titles with", hint: "" },
  { key: "seniorityTerms", label: "Seniority words", hint: "" },
];

const joinList = (xs: string[] | undefined) => (xs ?? []).join(", ");
const splitList = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

function Review({
  view,
  onConfirm,
  onChange,
  onDiscard,
}: {
  view: VerticalView;
  onConfirm: (edits: { title?: string; search?: Partial<TrackSearch> } | null) => Promise<void>;
  onChange: () => void;
  onDiscard: () => void;
}) {
  const s = view.state;
  const r = s.result!;
  const base: TrackSearch = r.kind === "create" ? r.hypothesis.search : r.added;
  const [title, setTitle] = React.useState(r.kind === "create" ? r.hypothesis.title : r.title);
  const [fields, setFields] = React.useState<Record<keyof TrackSearch, string>>(() => ({
    titles: joinList(base.titles),
    keywords: joinList(base.keywords),
    exclude: joinList(base.exclude),
    seniorityTerms: joinList(base.seniorityTerms),
  }));
  const [busy, setBusy] = React.useState(false);
  const confirm = React.useCallback(async () => {
    if (busy) return;
    setBusy(true);
    const search = Object.fromEntries(SEARCH_FIELDS.map((f) => [f.key, splitList(fields[f.key])])) as TrackSearch;
    const changed =
      SEARCH_FIELDS.some((f) => joinList(search[f.key]) !== joinList(base[f.key])) ||
      (r.kind === "create" && title.trim() !== r.hypothesis.title);
    await onConfirm(changed ? { ...(r.kind === "create" ? { title: title.trim() } : {}), search } : null);
    setBusy(false);
  }, [base, busy, fields, onConfirm, r, title]);
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key === "Enter" && !["BUTTON", "INPUT", "TEXTAREA"].includes(el.tagName)) {
        e.preventDefault();
        void confirm();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirm]);
  const fit = s.findings?.fit;
  const inputCls =
    "mt-0.5 w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-900 outline-none focus:border-zinc-900";
  const answered = s.questions.filter((q) => q.status !== "open");
  return (
    <div className="q-screen w-full" data-testid="v-review">
      {r.kind === "create" ? (
        <>
          <p className="text-sm text-zinc-500">Here's the track. Change anything, then start hunting.</p>
          <input
            data-testid="v-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="mt-2 w-full border-0 border-b-2 border-transparent bg-transparent px-0 py-1 text-2xl font-medium text-zinc-900 outline-none hover:border-zinc-200 focus:border-zinc-900"
          />
          <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
            <Tag>{r.hypothesis.family}</Tag>
            <Tag>{r.hypothesis.seniority}</Tag>
            <Tag tone={r.hypothesis.pivotDistance === "stretch" ? "warn" : "info"}>{r.hypothesis.pivotDistance}</Tag>
            {fit ? (
              <Tag tone={fit.level === "weak" ? "warn" : fit.level === "strong" ? "good" : "info"}>{fit.level} fit</Tag>
            ) : null}
          </div>
          <p className="mt-4 text-base text-zinc-700">{r.summary}</p>
          <div className="mt-6 space-y-4 text-sm">
            <section>
              <h3 className="text-xs font-medium tracking-wide text-zinc-400 uppercase">Why it fits</h3>
              <p className="mt-1 text-zinc-800">{cite(r.hypothesis.whyFit)}</p>
            </section>
            {r.hypothesis.gaps.length ? (
              <section>
                <h3 className="text-xs font-medium tracking-wide text-zinc-400 uppercase">Gaps</h3>
                <ul className="mt-1 space-y-0.5">
                  {r.hypothesis.gaps.map((g) => (
                    <li key={g.skill} className="text-zinc-800">
                      <Tag tone={g.severity === "major" ? "bad" : "warn"}>{g.severity}</Tag> {g.skill}:{" "}
                      <span className="text-zinc-600">{g.mitigation}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <section>
              <h3 className="text-xs font-medium tracking-wide text-zinc-400 uppercase">Market</h3>
              <p className="mt-1 text-zinc-800">
                {s.findings?.market}
                {r.hypothesis.compBand
                  ? ` Pay: ${formatMoney({ min: r.hypothesis.compBand.min, max: r.hypothesis.compBand.max, currency: r.hypothesis.compBand.currency })} (${r.hypothesis.compBand.basis}).`
                  : ""}
              </p>
            </section>
            <section>
              <h3 className="text-xs font-medium tracking-wide text-zinc-400 uppercase">Resume angle</h3>
              <p className="mt-1 text-zinc-800">{r.hypothesis.resumeAngle}</p>
            </section>
          </div>
        </>
      ) : (
        <>
          <p className="text-sm text-zinc-500">Widening an existing track. Change anything, then confirm.</p>
          <h2 className="mt-2 text-2xl font-medium text-zinc-900" data-testid="v-widen-title">
            {r.title}
          </h2>
          <p className="mt-4 text-base text-zinc-700">{r.summary}</p>
          <p className="mt-4 text-sm text-zinc-500">
            It searches for: {r.before.titles.join(", ")}
            {r.before.keywords.length ? ` · keywords: ${r.before.keywords.join(", ")}` : ""}
          </p>
        </>
      )}
      <section className="mt-6">
        <h3 className="text-xs font-medium tracking-wide text-zinc-400 uppercase">
          {r.kind === "create" ? "Search" : "Add to its search"}
        </h3>
        <div className="mt-2 grid grid-cols-2 gap-3">
          {SEARCH_FIELDS.map((f) => (
            <label key={f.key} className="text-xs text-zinc-600">
              {f.label}
              {f.hint ? <span className="text-zinc-400"> ({f.hint})</span> : null}
              <input
                data-testid={`v-search-${f.key}`}
                value={fields[f.key]}
                onChange={(e) => setFields({ ...fields, [f.key]: e.target.value })}
                className={inputCls}
              />
            </label>
          ))}
        </div>
      </section>
      {s.findings?.notes.length ? (
        <ul className="mt-5 space-y-1 text-sm text-zinc-600">
          {s.findings.notes.map((n) => (
            <li key={n}>· {n}</li>
          ))}
        </ul>
      ) : null}
      {answered.length ? (
        <details className="mt-5 text-sm text-zinc-600">
          <summary className="cursor-pointer text-zinc-500 hover:text-zinc-800">
            Your answers ({answered.length})
          </summary>
          <ul className="mt-2 space-y-1.5">
            {answered.map((q) => (
              <li key={q.id}>
                <span className="text-zinc-500">{q.question}</span>
                <br />
                <span className="text-zinc-900">{answerText(q)}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <div className="mt-8 flex flex-wrap items-center gap-3">
        <button
          type="button"
          data-testid="v-confirm"
          disabled={busy}
          onClick={() => void confirm()}
          className="flex items-center gap-1.5 rounded-md bg-zinc-900 px-4 py-2 text-base font-medium text-white disabled:opacity-60"
        >
          {r.kind === "create" ? "Start hunting" : `Widen “${r.title}”`} <Check size={16} />
        </button>
        <span className="text-sm text-zinc-500">
          press <kbd>Enter</kbd>
        </span>
        <span className="flex-1" />
        {answered.length ? (
          <button
            type="button"
            data-testid="v-change"
            onClick={onChange}
            className="text-sm text-zinc-600 hover:underline"
          >
            Change an answer
          </button>
        ) : null}
        <button
          type="button"
          data-testid="v-discard"
          onClick={onDiscard}
          className="text-sm text-zinc-600 hover:underline"
        >
          Discard
        </button>
      </div>
    </div>
  );
}

function Tag({
  children,
  tone = "neutral",
}: {
  children: React.ReactNode;
  tone?: "neutral" | "info" | "warn" | "bad" | "good";
}) {
  const cls = {
    neutral: "bg-zinc-100 text-zinc-700",
    info: "bg-sky-50 text-sky-700",
    warn: "bg-amber-50 text-amber-800",
    bad: "bg-red-50 text-red-700",
    good: "bg-emerald-50 text-emerald-700",
  }[tone];
  return <span className={cn("inline-block rounded px-1.5 py-0.5 text-xs font-medium", cls)}>{children}</span>;
}

// ---------------------------------------------------------------------------------------------------------------
// Saving, done, stopped

function Saving({ result }: { result: VerticalState["result"] }) {
  return (
    <div className="q-screen w-full text-center" data-testid="v-saving">
      <p className="text-lg text-zinc-900">
        {result?.kind === "widen" ? "Widening the track…" : "Setting up the track and its resume…"}
      </p>
      <div className="mx-auto mt-4 h-0.5 w-48 overflow-hidden rounded bg-zinc-100">
        <div className="q-indeterminate h-full w-2/5 bg-zinc-400" />
      </div>
    </div>
  );
}

function Done({ state, onAgain, onTracks }: { state: VerticalState; onAgain: () => void; onTracks: () => void }) {
  const o = state.outcome;
  const searching = o?.trackStatus === "active";
  return (
    <div className="q-screen w-full" data-testid="v-done">
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-50">
        <Check size={20} className="text-emerald-600" />
      </div>
      <h2 className="mt-4 text-2xl font-medium text-zinc-900">
        {o?.action === "widened" ? `Widened “${o.title}”` : `Hunting for “${o?.title ?? "your new track"}”`}
      </h2>
      <div className="mt-2 space-y-2 text-base text-zinc-600">
        {o && o.matched > 0 ? (
          <p data-testid="v-matched">
            {o.matched === 1 ? "1 job already found matches it" : `${o.matched} jobs already found match it`}; they're
            being scored now.
          </p>
        ) : null}
        {searching ? (
          <p>
            New searches for it start now (LinkedIn between 9:00 and 21:00), and new matches are scored within the hour.
            {o?.action === "created" ? " It has its own master resume, forked from yours." : ""}
          </p>
        ) : (
          <p>This track is {o?.trackStatus}: it searches once it's active again (Tracks → Resume).</p>
        )}
      </div>
      <div className="mt-8 flex items-center gap-3">
        <button
          type="button"
          data-testid="v-see-tracks"
          onClick={onTracks}
          className="rounded-md bg-zinc-900 px-4 py-2 text-base font-medium text-white"
        >
          See tracks
        </button>
        <button
          type="button"
          data-testid="v-again"
          onClick={onAgain}
          className="rounded-md border border-zinc-300 px-4 py-2 text-base text-zinc-800"
        >
          Add another vertical
        </button>
      </div>
    </div>
  );
}

function Stopped({ onAgain, onTracks }: { onAgain: () => void; onTracks: () => void }) {
  return (
    <div className="q-screen w-full" data-testid="v-stopped">
      <h2 className="text-2xl font-medium text-zinc-900">Okay, nothing was created</h2>
      <p className="mt-1.5 text-base text-zinc-500">Your tracks are unchanged.</p>
      <div className="mt-8 flex items-center gap-3">
        <button
          type="button"
          onClick={onAgain}
          className="rounded-md bg-zinc-900 px-4 py-2 text-base font-medium text-white"
        >
          Describe another role
        </button>
        <button
          type="button"
          onClick={onTracks}
          className="rounded-md border border-zinc-300 px-4 py-2 text-base text-zinc-800"
        >
          Back to tracks
        </button>
      </div>
    </div>
  );
}
