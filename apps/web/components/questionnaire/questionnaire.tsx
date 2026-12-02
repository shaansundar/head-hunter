"use client";

import type { QuestionnaireQuestion, QuestionnaireState, StepStatus, WidgetAnswer } from "@hh/core";
import { AlertCircle, Check, FileUp, Loader2, Minus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import * as React from "react";
import { toast } from "sonner";
import { useLive } from "@/components/live";
import type { QuestionnaireView } from "@/lib/questionnaire";
import { cn } from "@/lib/utils";
import { QuestionScreen } from "./question";

/**
 * The profile questionnaire (ADR 007), full screen: 1 → the resume (LinkedIn is read meanwhile), a preparing screen
 * while the questions are worked out, then one question per screen, a review, and done. Answers apply at once
 * (the next question shows without waiting); free-text answers may bring a follow-up, written in the background.
 */
export function Questionnaire({ initial }: { initial: QuestionnaireView | null }) {
  const router = useRouter();
  const [view, setView] = React.useState<QuestionnaireView | null>(initial);
  const [inflight, setInflight] = React.useState(0);
  const [viewing, setViewing] = React.useState<string | null>(null);
  const [dir, setDir] = React.useState<"forward" | "back">("forward");
  // Responses can arrive out of order (a live refresh racing an answer): only apply the newest request's result.
  const seq = React.useRef(0);
  const applied = React.useRef(0);
  const apply = React.useCallback((n: number, v: QuestionnaireView | null) => {
    if (n < applied.current) return;
    applied.current = n;
    setView(v);
  }, []);

  const post = React.useCallback(
    async (body: Record<string, unknown>) => {
      const n = ++seq.current;
      setInflight((x) => x + 1);
      try {
        const r = await fetch("/api/questionnaire", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!r.ok) {
          toast.error(await r.text());
          return null;
        }
        const v = (await r.json()) as QuestionnaireView | null;
        apply(n, v);
        return v;
      } finally {
        setInflight((x) => x - 1);
      }
    },
    [apply],
  );
  const refresh = React.useCallback(async () => {
    const n = ++seq.current;
    const r = await fetch("/api/questionnaire", { cache: "no-store" });
    if (r.ok) apply(n, (await r.json()) as QuestionnaireView | null);
  }, [apply]);

  // Starting reads LinkedIn in the background while the resume is chosen.
  const started = React.useRef(false);
  React.useEffect(() => {
    if (started.current || view?.status === "active") return;
    started.current = true;
    void post({ action: "start" });
  }, [post, view?.status]);

  useLive(
    (e) => {
      if (e.type === "questionnaire.changed" && (!view || e.id === view.id)) void refresh();
    },
    [view?.id, refresh],
  );
  const s = view?.state;
  const waiting =
    !!s && (s.phase === "preparing" || s.phase === "saving" || s.questions.some((q) => q.followUp === "pending"));
  React.useEffect(() => {
    if (!waiting) return;
    const t = window.setInterval(() => void refresh(), 4000); // in case a live event is missed
    return () => window.clearInterval(t);
  }, [waiting, refresh]);

  const answer = React.useCallback(
    (q: QuestionnaireQuestion, a: WidgetAnswer) => {
      if (!view) return;
      // Optimistic: the next question shows now; the server's state replaces this when it answers.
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

  if (!view || !s) return <Frame>{centered(<Loading label="Getting things ready…" />)}</Frame>;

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

  let body: React.ReactNode;
  if (s.phase === "resume") body = <ResumeStep view={view} onUploaded={refresh} />;
  else if (s.phase === "preparing") body = <Preparing view={view} post={post} />;
  else if (s.phase === "asking" && current)
    body = (
      <QuestionScreen
        key={`${current.id}:${current.answeredAt ?? ""}`}
        q={current}
        number={idx + 2}
        dir={dir}
        canBack={!!prev}
        onAnswer={(a) => answer(current, a)}
        onBack={back}
      />
    );
  else if (s.phase === "asking" && (inflight > 0 || questions.some((q) => q.followUp === "pending")))
    body = <Thinking />;
  else if (s.phase === "asking")
    body = (
      <Review
        view={view}
        dir={dir}
        onFinish={() => void post({ action: "finish", id: view.id })}
        onBack={prev ? back : undefined}
      />
    );
  else if (s.phase === "saving") body = <Saving />;
  else body = <Done view={view} router={router} />;

  const progress =
    s.phase === "resume"
      ? 0
      : s.phase === "preparing"
        ? 0.08
        : s.phase === "asking"
          ? 0.1 + 0.85 * (closed / Math.max(1, questions.length))
          : 1;
  return (
    <Frame progress={progress}>
      <div className="mx-auto flex min-h-full w-full max-w-2xl items-center px-6 py-16">{body}</div>
    </Frame>
  );
}

const PROFILE_LINKS = [
  { href: "/profile?tab=overview", label: "Profile tabs" },
  { href: "/", label: "Exit" },
];

/** The full-screen frame: a progress bar, a header with the flow's name and links out, and the scrolling body. */
export function Frame({
  children,
  progress,
  section = "Your profile",
  links = PROFILE_LINKS,
  testId = "questionnaire",
}: {
  children: React.ReactNode;
  progress?: number;
  section?: string;
  links?: { href: string; label: string }[];
  testId?: string;
}) {
  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-white" data-testid={testId}>
      <div className="h-1 w-full bg-zinc-100">
        <div
          className="q-progress h-full bg-zinc-900"
          style={{ transform: `scaleX(${progress ?? 0})` }}
          data-testid="q-progress"
        />
      </div>
      <header className="flex h-12 shrink-0 items-center justify-between px-6 text-sm">
        <h1 className="font-medium text-zinc-900">
          Headhunter <span className="font-normal text-zinc-400">· {section}</span>
        </h1>
        <span className="flex gap-4 text-zinc-500">
          {links.map((l) => (
            <Link key={l.href} href={l.href} className="hover:text-zinc-900">
              {l.label}
            </Link>
          ))}
        </span>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    </div>
  );
}

export const centered = (n: React.ReactNode) => <div className="flex h-full items-center justify-center">{n}</div>;

export function Loading({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-zinc-500">
      <Loader2 size={16} className="animate-spin" /> {label}
    </div>
  );
}

export function StepNumber({ n }: { n: number }) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-1 self-start text-sm font-medium text-zinc-500">
      {n} <span aria-hidden>→</span>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// 1 → the resume

function linkedInLine(li: QuestionnaireState["linkedin"]) {
  if (li.status === "running" || li.status === "pending")
    return { icon: "run" as const, text: "Reading your LinkedIn profile in the background…" };
  if (li.status === "done") return { icon: "done" as const, text: "LinkedIn profile read" };
  return { icon: "off" as const, text: li.reason ?? "LinkedIn isn't available: your resume alone will be used" };
}

function ResumeStep({ view, onUploaded }: { view: QuestionnaireView; onUploaded: () => Promise<void> }) {
  const input = React.useRef<HTMLInputElement>(null);
  const [busy, setBusy] = React.useState(false);
  const [over, setOver] = React.useState(false);
  const upload = async (file: File) => {
    setBusy(true);
    const fd = new FormData();
    fd.append("file", file);
    fd.append("questionnaire", view.id);
    const r = await fetch("/api/profile/upload", { method: "POST", body: fd });
    if (!r.ok) {
      toast.error(await r.text());
      setBusy(false);
      return;
    }
    await onUploaded();
  };
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && !busy && (e.target as HTMLElement).tagName !== "BUTTON") {
        e.preventDefault();
        input.current?.click();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy]);
  const li = linkedInLine(view.state.linkedin);
  return (
    <div className="q-screen w-full" data-testid="q-resume">
      <div className="flex gap-3">
        <StepNumber n={1} />
        <div className="min-w-0 flex-1">
          <h2 className="text-2xl leading-snug font-medium text-zinc-900">Let's start with your resume</h2>
          <p className="mt-1.5 text-base text-zinc-500">
            Your resume and your LinkedIn profile fill in almost everything. After that, you'll only be asked what they
            leave unclear.
          </p>
          <input
            ref={input}
            type="file"
            accept=".pdf,.docx,.txt,.md"
            className="hidden"
            data-testid="q-resume-file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void upload(f);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => input.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setOver(true);
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(false);
              const f = e.dataTransfer.files?.[0];
              if (f) void upload(f);
            }}
            className={cn(
              "q-option mt-7 flex w-full flex-col items-center gap-2 rounded-lg border-2 border-dashed px-6 py-10 text-zinc-600",
              over ? "border-zinc-900 bg-zinc-50" : "border-zinc-300",
            )}
          >
            {busy ? <Loader2 size={22} className="animate-spin" /> : <FileUp size={22} />}
            <span className="text-lg text-zinc-900">
              {busy ? "Uploading…" : "Drop your resume here, or choose a file"}
            </span>
            <span className="text-sm">PDF, DOCX or TXT, up to 10 MB</span>
          </button>
          <p className="mt-3 flex items-center gap-1 text-sm text-zinc-500">
            press <kbd>Enter</kbd> to choose a file
          </p>
          <p className="mt-8 flex items-center gap-2 text-sm text-zinc-500" data-testid="q-linkedin-status">
            <StepIcon status={li.icon === "run" ? "running" : li.icon === "done" ? "done" : "skipped"} /> {li.text}
          </p>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Preparing: named steps for a wait of a minute or so

export function StepIcon({ status }: { status: StepStatus }) {
  if (status === "done") return <Check size={16} className="shrink-0 text-emerald-600" />;
  if (status === "running") return <Loader2 size={16} className="shrink-0 animate-spin text-zinc-900" />;
  if (status === "failed") return <AlertCircle size={16} className="shrink-0 text-red-600" />;
  if (status === "skipped") return <Minus size={16} className="shrink-0 text-zinc-400" />;
  return <span className="block h-4 w-4 shrink-0 rounded-full border border-zinc-300" />;
}

export function useElapsed(since: string | null) {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  if (!since) return null;
  const sec = Math.max(0, Math.round((now - new Date(since).getTime()) / 1000));
  return { sec, label: `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}` };
}

export const fmtTime = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });

function Preparing({
  view,
  post,
}: {
  view: QuestionnaireView;
  post: (b: Record<string, unknown>) => Promise<unknown>;
}) {
  const s = view.state;
  const elapsed = useElapsed(s.startedAt);
  const li = s.linkedin;
  const steps: { key: string; label: string; status: StepStatus; detail: string | null }[] = [
    {
      key: "linkedin",
      label: "Reading your LinkedIn profile",
      status: li.status === "pending" ? "running" : li.status,
      detail: li.status === "done" ? null : li.reason,
    },
    {
      key: "resume",
      label: s.resume.filename ? `Reading your resume (${s.resume.filename})` : "Reading your resume",
      status: s.resume.status,
      detail: s.resume.error,
    },
    {
      key: "analysis",
      label: "Cross-checking them and preparing your questions",
      status: s.analysis.status,
      detail: s.analysis.error,
    },
  ];
  const stuckOnLinkedIn = li.status === "running" && s.resume.status === "done" && (elapsed?.sec ?? 0) > 60;
  return (
    <div className="q-screen w-full" data-testid="q-preparing">
      <h2 className="text-2xl font-medium text-zinc-900">Getting your questions ready</h2>
      <p className="mt-1.5 text-base text-zinc-500">
        This usually takes a minute or two. You can leave this page; it keeps going.
      </p>
      <ol className="mt-8 space-y-4">
        {steps.map((st) => (
          <li key={st.key} className="flex gap-3" data-testid={`q-step-${st.key}`} data-status={st.status}>
            <div className="pt-1">
              <StepIcon status={st.status} />
            </div>
            <div className="min-w-0 flex-1">
              <div
                className={cn(
                  "text-lg",
                  st.status === "pending" || st.status === "skipped" ? "text-zinc-400" : "text-zinc-900",
                )}
              >
                {st.label}
              </div>
              {st.status === "running" ? (
                <div className="mt-2 h-0.5 w-full overflow-hidden rounded bg-zinc-100">
                  <div className="q-indeterminate h-full w-2/5 bg-zinc-400" />
                </div>
              ) : null}
              {st.detail ? (
                <div className={cn("mt-1 text-sm", st.status === "failed" ? "text-red-700" : "text-zinc-500")}>
                  {st.detail}
                </div>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
      {view.llmPausedUntil ? (
        <p className="mt-6 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Claude's usage limit is reached. This continues by itself at {fmtTime(view.llmPausedUntil)}.
        </p>
      ) : null}
      <div className="mt-8 flex items-center gap-4 text-sm text-zinc-500">
        {elapsed ? <span className="tabular-nums">{elapsed.label}</span> : null}
        {stuckOnLinkedIn ? (
          <button
            type="button"
            className="underline underline-offset-2 hover:text-zinc-900"
            onClick={() => void post({ action: "skipLinkedIn", id: view.id })}
          >
            Continue without LinkedIn
          </button>
        ) : null}
        {s.analysis.status === "failed" || s.resume.status === "failed" ? (
          <button
            type="button"
            data-testid="q-retry"
            className="rounded-md bg-zinc-900 px-3 py-1.5 text-white"
            onClick={() => void post({ action: "retry", id: view.id })}
          >
            {s.resume.status === "failed" ? "Upload again" : "Try again"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Thinking() {
  return (
    <div className="q-delayed w-full text-center" data-testid="q-thinking">
      <div className="flex justify-center gap-1.5" aria-hidden>
        {[0, 1, 2].map((i) => (
          <span key={i} className="q-dot h-2 w-2 rounded-full bg-zinc-900" style={{ animationDelay: `${i * 150}ms` }} />
        ))}
      </div>
      <p className="mt-4 text-lg text-zinc-900">Thinking about your answer…</p>
      <p className="mt-1 text-sm text-zinc-500">There may be one more question about it.</p>
    </div>
  );
}

function Saving() {
  return (
    <div className="q-screen w-full text-center" data-testid="q-saving">
      <p className="text-lg text-zinc-900">Saving your profile…</p>
      <div className="mx-auto mt-4 h-0.5 w-48 overflow-hidden rounded bg-zinc-100">
        <div className="q-indeterminate h-full w-2/5 bg-zinc-400" />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Review and done

type Item = Record<string, unknown> & { src?: string };
const ym = (v: unknown) => {
  if (!v) return null;
  const m = String(v).match(/^(\d{4})(?:-(\d{2}))?/);
  if (!m) return String(v);
  return m[2]
    ? new Date(`${m[1]}-${m[2]}-01T00:00:00Z`).toLocaleDateString("en-IN", {
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      })
    : m[1];
};
const range = (a: unknown, b: unknown) => `${ym(a) ?? "?"} – ${ym(b) ?? "present"}`;
const show = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "";
  if (Array.isArray(v)) return v.map(show).join(", ");
  if (typeof v === "object") {
    const m = v as { min?: number | null; max?: number | null; amount?: number; currency?: string };
    const n = (x: number | null | undefined) =>
      typeof x === "number" ? x.toLocaleString(m.currency === "INR" ? "en-IN" : "en-US") : "…";
    if (typeof m.amount === "number") return `${m.currency ?? ""} ${n(m.amount)} a year`.trim();
    if ("min" in m || "max" in m) return `${m.currency ?? ""} ${n(m.min)} – ${n(m.max)} a year`.trim();
    return JSON.stringify(v);
  }
  return String(v);
};
const LOGISTICS_SHOWN: [string, string][] = [
  ["current_location", "Location"],
  ["notice_period_days", "Notice period (days)"],
  ["current_ctc", "Current CTC"],
  ["expected_ctc", "Expected CTC"],
  ["earliest_start_date", "Earliest start"],
  ["willing_to_relocate", "Relocation"],
  ["work_authorization", "Work authorization"],
  ["reason_for_change", "Reason for change"],
];
const PREFS_SHOWN: [string, string][] = [
  ["target_roles", "Roles to target"],
  ["work_style", "Work style"],
  ["company_stage", "Company stage"],
  ["deal_breakers", "Deal-breakers"],
  ["want_more_of", "Want more of"],
];

function Review({
  view,
  dir,
  onFinish,
  onBack,
}: {
  view: QuestionnaireView;
  dir: "forward" | "back";
  onFinish: () => void;
  onBack?: () => void;
}) {
  const s = view.state;
  const m = (s.merged ?? {}) as Record<string, Item[]>;
  const basics = (s.merged?.basics ?? {}) as Record<string, string | null>;
  const status = (sec: string, i: number) => s.decisions[`${sec}:${i}`];
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") {
        e.preventDefault();
        onFinish();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onFinish]);
  const row = (sec: string, i: number, title: string, sub: string | null, src?: string) => {
    const st = status(sec, i);
    return (
      <li key={`${sec}${i}`} className="flex items-baseline gap-2">
        <span className={cn("text-zinc-900", st === "drop" && "text-zinc-400 line-through")}>{title}</span>
        {sub ? <span className="text-sm text-zinc-500">{sub}</span> : null}
        {src === "linkedin" ? <span className="text-xs text-sky-700">from LinkedIn</span> : null}
        {st === "unconfirmed" ? <span className="text-xs text-amber-700">unconfirmed</span> : null}
      </li>
    );
  };
  const kv = (label: string, v: unknown) =>
    show(v) ? (
      <div key={label} className="flex gap-3 text-sm">
        <span className="w-44 shrink-0 text-zinc-500">{label}</span>
        <span className="text-zinc-900">{show(v)}</span>
      </div>
    ) : null;
  return (
    <div className="q-screen w-full" data-dir={dir} data-testid="q-review">
      <h2 className="text-2xl font-medium text-zinc-900">Here's your profile</h2>
      <p className="mt-1.5 text-base text-zinc-500">
        Check it over. Everything an application says will trace back to this.
      </p>
      {s.notes.length ? (
        <ul className="mt-4 space-y-1 text-sm text-zinc-600">
          {s.notes.map((n) => (
            <li key={n}>· {n}</li>
          ))}
        </ul>
      ) : null}
      <div className="mt-6 space-y-5">
        {basics.name ? (
          <div>
            <div className="text-lg font-medium text-zinc-900">{basics.name}</div>
            <div className="text-sm text-zinc-500">
              {[basics.headline, basics.location].filter(Boolean).join(" · ")}
            </div>
          </div>
        ) : null}
        {m.experiences?.length ? (
          <section>
            <h3 className="mb-1.5 text-xs font-medium tracking-wide text-zinc-400 uppercase">Experience</h3>
            <ul className="space-y-1">
              {m.experiences.map((e, i) =>
                row("experiences", i, `${e.title} · ${e.org}`, range(e.start, e.end), e.src),
              )}
            </ul>
          </section>
        ) : null}
        {m.education?.length ? (
          <section>
            <h3 className="mb-1.5 text-xs font-medium tracking-wide text-zinc-400 uppercase">Education</h3>
            <ul className="space-y-1">
              {m.education.map((e, i) =>
                row(
                  "education",
                  i,
                  [e.degree, e.field].filter(Boolean).join(", "),
                  `${e.institution} · ${ym(e.end) ?? ""}`,
                  e.src,
                ),
              )}
            </ul>
          </section>
        ) : null}
        {m.certifications?.length ? (
          <section>
            <h3 className="mb-1.5 text-xs font-medium tracking-wide text-zinc-400 uppercase">Certifications</h3>
            <ul className="space-y-1">
              {m.certifications.map((c, i) =>
                row("certifications", i, String(c.name), (c.issuer as string) ?? null, c.src),
              )}
            </ul>
          </section>
        ) : null}
        {m.skills?.length ? (
          <section>
            <h3 className="mb-1.5 text-xs font-medium tracking-wide text-zinc-400 uppercase">Skills</h3>
            <p className="text-sm text-zinc-900">{m.skills.map((x) => x.name).join(", ")}</p>
          </section>
        ) : null}
        <section className="space-y-1">
          {LOGISTICS_SHOWN.map(([k, label]) => kv(label, view.known.logistics[k]))}
          {PREFS_SHOWN.map(([k, label]) => kv(label, view.known.preference[k]))}
        </section>
      </div>
      <div className="mt-8 flex items-center gap-3">
        <button
          type="button"
          data-testid="q-finish"
          onClick={onFinish}
          className="flex items-center gap-1.5 rounded-md bg-zinc-900 px-4 py-2 text-base font-medium text-white"
        >
          Looks right: save my profile <Check size={16} />
        </button>
        <span className="text-sm text-zinc-500">
          press <kbd>Enter</kbd>
        </span>
        <span className="flex-1" />
        {onBack ? (
          <button type="button" onClick={onBack} className="text-sm text-zinc-600 hover:underline">
            Change an answer
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Done({ view, router }: { view: QuestionnaireView; router: ReturnType<typeof useRouter> }) {
  const [busy, setBusy] = React.useState(false);
  const exps = ((view.state.merged?.experiences as unknown[]) ?? []).length;
  return (
    <div className="q-screen w-full" data-testid="q-done">
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-50">
        <Check size={20} className="text-emerald-600" />
      </div>
      <h2 className="mt-4 text-2xl font-medium text-zinc-900">Your profile is ready</h2>
      <p className="mt-1.5 text-base text-zinc-500">
        {exps ? `${exps} roles, ` : ""}your logistics and preferences are saved. Next, Headhunter can propose the roles
        to target.
      </p>
      <div className="mt-8 flex items-center gap-3">
        <button
          type="button"
          disabled={busy}
          data-testid="q-propose"
          onClick={async () => {
            setBusy(true);
            const r = await fetch("/api/tracks", { method: "POST" });
            if (r.ok || r.status === 409) {
              // 409: the Strategist is already working on it; Tracks shows its progress either way.
              toast.success(
                r.ok ? "Proposing target roles. They'll appear in Tracks." : "The Career Strategist is already on it.",
              );
              router.push("/tracks");
            } else {
              toast.error("Couldn't start the Career Strategist.");
              setBusy(false);
            }
          }}
          className="rounded-md bg-zinc-900 px-4 py-2 text-base font-medium text-white"
        >
          Propose target roles
        </button>
        <button
          type="button"
          onClick={() => {
            router.push("/profile?tab=overview");
            router.refresh();
          }}
          className="rounded-md border border-zinc-300 px-4 py-2 text-base text-zinc-800"
        >
          See your profile
        </button>
      </div>
    </div>
  );
}
