import { and, createFact, eq, facts, getDb, publish, setKeyValueFact } from "@hh/db";

interface GhRepo {
  name: string;
  description: string | null;
  html_url: string;
  language: string | null;
  fork: boolean;
  archived: boolean;
  stargazers_count: number;
  pushed_at: string;
  topics?: string[];
}

export interface GithubImportResult {
  projects: number;
  skills: number;
  repos: number;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Public GitHub importer (no auth): non-fork repos become `project` facts and languages become `skill` facts.
 * Everything lands unverified (source=github) for the confirm-facts review.
 */
export async function importGithub(username: string, fetchImpl: FetchLike = fetch): Promise<GithubImportResult> {
  if (!/^[A-Za-z0-9-]{1,39}$/.test(username)) throw new Error("invalid GitHub username");
  const res = await fetchImpl(`https://api.github.com/users/${username}/repos?per_page=100&sort=pushed`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "headhunter-local" },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  const repos = ((await res.json()) as GhRepo[]).filter((r) => !r.fork && !r.archived);
  const twoYears = Date.now() - 2 * 365 * 86_400_000;
  const notable = repos
    .filter((r) => r.stargazers_count > 0 || new Date(r.pushed_at).getTime() > twoYears)
    .sort((a, b) => b.stargazers_count - a.stargazers_count)
    .slice(0, 12);

  let projects = 0;
  for (const r of notable) {
    const [dupe] = await getDb()
      .select({ id: facts.id })
      .from(facts)
      .where(and(eq(facts.kind, "project"), eq(facts.subject, r.name), eq(facts.status, "active")))
      .limit(1);
    if (dupe) continue;
    await createFact({
      kind: "project",
      body: {
        name: r.name,
        description: r.description,
        url: r.html_url,
        tech: [r.language, ...(r.topics ?? [])].filter(Boolean) as string[],
      },
      source: "github",
      sourceRef: username,
      confidence: 0.7,
      verified: false,
      provenance: { stars: r.stargazers_count, pushedAt: r.pushed_at },
    });
    projects++;
  }

  const langCounts = new Map<string, number>();
  for (const r of repos) if (r.language) langCounts.set(r.language, (langCounts.get(r.language) ?? 0) + 1);
  let skills = 0;
  for (const [lang] of [...langCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
    const [dupe] = await getDb()
      .select({ id: facts.id })
      .from(facts)
      .where(and(eq(facts.kind, "skill"), eq(facts.subject, lang), eq(facts.status, "active")))
      .limit(1);
    if (dupe) continue;
    await createFact({
      kind: "skill",
      body: { name: lang, category: "Languages" },
      source: "github",
      sourceRef: username,
      confidence: 0.6,
      verified: false,
      provenance: { repos: langCounts.get(lang) },
    });
    skills++;
  }
  await setKeyValueFact("logistics", "github_url", `https://github.com/${username}`, "github");
  await publish({ type: "profile.imported", source: "github", projects, skills });
  return { projects, skills, repos: repos.length };
}

/** LinkedIn own-profile import needs the logged-in browser runtime (Phase 8). */
export async function importLinkedinProfile(): Promise<never> {
  throw new Error(
    "LinkedIn profile import runs through the browser runtime: use `pnpm hh browser:login linkedin` first.",
  );
}
