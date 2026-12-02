import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "@hh/core";
import { extract } from "@hh/llm";
import { registerEval } from "../evals";
import { normalizeYm, ProfileExtraction, resumeContent } from "../profile-builder";
import { prompt } from "../prompts";

export interface ResumeLabels {
  basics: { name: string; email: string; phone: string; location: string };
  experiences: { title: string; org: string; start: string | null; end: string | null; achievements: number }[];
  skills: string[];
  education: { degree: string; institution: string; end: string | null }[];
  certifications: string[];
}

const norm = (s: unknown) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+]/gu, "");
const has = (a: unknown, b: unknown) => norm(a).includes(norm(b)) || norm(b).includes(norm(a));

/** Field-level accuracy of an extraction against hand labels (each checked field counts once). */
export function gradeExtraction(ex: ProfileExtraction, labels: ResumeLabels) {
  const checks: [string, boolean][] = [];
  const b = labels.basics;
  checks.push(["name", has(ex.basics.name, b.name)]);
  checks.push(["email", norm(ex.basics.email) === norm(b.email)]);
  checks.push(["phone", norm(ex.basics.phone).endsWith(norm(b.phone).slice(-10))]);
  checks.push(["location", has(ex.basics.location, b.location)]);
  checks.push(["experience count", ex.experiences.length === labels.experiences.length]);
  labels.experiences.forEach((le, i) => {
    const e = ex.experiences.find((x) => has(x.org, le.org) && has(x.title, le.title)) ?? ex.experiences[i];
    checks.push([`exp${i}.title`, !!e && has(e.title, le.title)]);
    checks.push([`exp${i}.org`, !!e && has(e.org, le.org)]);
    checks.push([`exp${i}.start`, !!e && normalizeYm(e.start) === le.start]);
    checks.push([`exp${i}.end`, !!e && normalizeYm(e.end) === le.end]);
    checks.push([`exp${i}.achievements`, !!e && e.achievements.length === le.achievements]);
  });
  const skillNames = ex.skills.map((s) => s.name);
  for (const s of labels.skills) checks.push([`skill ${s}`, skillNames.some((x) => has(x, s))]);
  labels.education.forEach((le, i) => {
    const e = ex.education.find((x) => has(x.institution, le.institution));
    checks.push([`edu${i}.degree`, !!e && has(e.degree, le.degree)]);
    checks.push([`edu${i}.end`, !!e && (normalizeYm(e.end) ?? "").startsWith(le.end ?? "")]);
  });
  for (const c of labels.certifications) checks.push([`cert ${c}`, ex.certifications.some((x) => has(x.name, c))]);
  const passed = checks.filter(([, ok]) => ok).length;
  return {
    accuracy: passed / checks.length,
    passed,
    total: checks.length,
    failed: checks.filter(([, ok]) => !ok).map(([k]) => k),
  };
}

registerEval("profile_builder", {
  run: async (c) => {
    const file = path.join(repoRoot(), "fixtures", "resumes", String(c.resume));
    const mime = file.endsWith(".pdf") ? "application/pdf" : "text/plain";
    return extract({
      agent: "profile_builder",
      prompt: prompt("profile_builder"),
      schema: ProfileExtraction,
      content: await resumeContent(file, mime),
      input: { eval: c.name },
    });
  },
  grade: (c, r) => {
    const labels = JSON.parse(
      fs.readFileSync(path.join(repoRoot(), "fixtures", "resumes", String(c.labels)), "utf8"),
    ) as ResumeLabels;
    const g = gradeExtraction(r.output as ProfileExtraction, labels);
    return {
      score: g.accuracy,
      pass: g.accuracy >= 0.9,
      notes: g.failed.length ? `missed: ${g.failed.slice(0, 6).join(", ")}` : "",
    };
  },
  summarize: (rows) =>
    `Field-level accuracy: ${((rows.reduce((s, r) => s + r.g.score, 0) / Math.max(1, rows.length)) * 100).toFixed(1)}%`,
});
