import type { Bullet, EntryBlock, ResumeAST, Section } from "./ast";

/** Minimal profile shape (structural, so this package does not depend on the DB types). */
export interface ProfileLike {
  basics: {
    name: string | null;
    headline: string | null;
    email: string | null;
    phone: string | null;
    location: string | null;
    links: { label: string; url: string }[];
  };
  summary: string | null;
  experiences: {
    fact: { ref: string; body: Record<string, unknown> };
    achievements: { ref: string; body: Record<string, unknown> }[];
  }[];
  skills: Record<string, { ref: string; name: string }[]>;
  education: { ref: string; body: Record<string, unknown> }[];
  projects: { ref: string; body: Record<string, unknown> }[];
  certifications: { ref: string; body: Record<string, unknown> }[];
  awards?: { ref: string; body: Record<string, unknown> }[];
  publications?: { ref: string; body: Record<string, unknown> }[];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatYm(ym: unknown): string {
  if (typeof ym !== "string" || !ym) return "";
  const [y, m] = ym.split("-");
  return m ? `${MONTHS[Number(m) - 1] ?? m} ${y}` : (y ?? "");
}

export function dateRange(start: unknown, end: unknown, present = "Present"): string {
  const s = formatYm(start);
  const e = end ? formatYm(end) : present;
  return s ? `${s} – ${e}` : e === present ? "" : e;
}

export function slug(s: string, max = 24): string {
  return (
    s
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-")
      .slice(0, max)
      .replace(/-$/, "") || "x"
  );
}

/** Builds the master ResumeAST from the MasterProfile view. Every bullet links to its fact (`fact=`). */
export function profileToAst(p: ProfileLike, opts: { template?: string; pageBudget?: 1 | 2 } = {}): ResumeAST {
  const used = new Set<string>();
  const uid = (base: string) => {
    let id = base;
    for (let i = 2; used.has(id); i++) id = `${base}-${i}`;
    used.add(id);
    return id;
  };
  const sections: Section[] = [];
  if (p.summary) {
    sections.push({
      id: uid("summary"),
      title: "Summary",
      attrs: {},
      blocks: [{ type: "paragraph", id: uid("summary-text"), text: p.summary, attrs: {} }],
    });
  }
  if (p.experiences.length) {
    const blocks: EntryBlock[] = p.experiences.map((e) => {
      const b = e.fact.body;
      const id = uid(`exp-${slug(String(b.org), 16)}`);
      const meta = [b.location, dateRange(b.start, b.end)].filter(Boolean).join(" · ");
      const bullets: Bullet[] = e.achievements.map((a, i) => ({
        id: uid(`${id}-b${i + 1}`),
        text: String(a.body.text),
        attrs: { fact: a.ref, prio: String(Math.min(i + 1, 5)) },
      }));
      return {
        type: "entry",
        id,
        title: String(b.title),
        org: String(b.org),
        meta: meta || null,
        attrs: { fact: e.fact.ref },
        body: [],
        bullets,
      };
    });
    sections.push({ id: uid("experience"), title: "Experience", attrs: {}, blocks });
  }
  const skillCats = Object.entries(p.skills).filter(([, list]) => list.length);
  if (skillCats.length) {
    sections.push({
      id: uid("skills"),
      title: "Skills",
      attrs: {},
      blocks: [
        {
          type: "bullets",
          id: uid("skills-list"),
          items: skillCats.map(([cat, list]) => ({
            id: uid(`sk-${slug(cat, 12)}`),
            text: `**${cat}:** ${list.map((s) => s.name).join(", ")}`,
            attrs: { fact: list.map((s) => s.ref).join(",") },
          })),
        },
      ],
    });
  }
  if (p.projects.length) {
    sections.push({
      id: uid("projects"),
      title: "Projects",
      attrs: {},
      blocks: p.projects.map((pr) => {
        const b = pr.body;
        const id = uid(`proj-${slug(String(b.name), 16)}`);
        const tech = Array.isArray(b.tech) && b.tech.length ? ` (${(b.tech as string[]).join(", ")})` : "";
        return {
          type: "entry" as const,
          id,
          title: String(b.name),
          org: (b.role as string) ?? null,
          meta: dateRange(b.start, b.end, "") || null,
          attrs: { fact: pr.ref },
          body: [],
          bullets: b.description
            ? [{ id: uid(`${id}-b1`), text: `${String(b.description)}${tech}`, attrs: { fact: pr.ref, prio: "3" } }]
            : [],
        };
      }),
    });
  }
  if (p.education.length) {
    sections.push({
      id: uid("education"),
      title: "Education",
      attrs: {},
      blocks: p.education.map((ed) => {
        const b = ed.body;
        return {
          type: "entry" as const,
          id: uid(`edu-${slug(String(b.institution), 16)}`),
          title: `${b.degree}${b.field ? `, ${b.field}` : ""}`,
          org: String(b.institution),
          meta: dateRange(b.start, b.end, "") || null,
          attrs: { fact: ed.ref },
          body: b.grade ? [String(b.grade)] : [],
          bullets: [],
        };
      }),
    });
  }
  const certs = [...p.certifications, ...(p.awards ?? [])];
  if (certs.length) {
    sections.push({
      id: uid("certifications"),
      title: "Certifications & Awards",
      attrs: {},
      blocks: [
        {
          type: "bullets",
          id: uid("certifications-list"),
          items: certs.map((c, i) => ({
            id: uid(`cert-${i + 1}`),
            text: `${String(c.body.name ?? c.body.title)}${c.body.issuer ? `, ${c.body.issuer}` : ""}${c.body.date ? ` (${formatYm(c.body.date)})` : ""}`,
            attrs: { fact: c.ref, prio: "4" },
          })),
        },
      ],
    });
  }
  return {
    meta: {
      name: p.basics.name ?? "",
      headline: p.basics.headline,
      contact: {
        email: p.basics.email,
        phone: p.basics.phone,
        location: p.basics.location,
        links: p.basics.links.map((l) => ({ label: l.label, url: l.url })),
      },
      template: opts.template ?? "ats-plain",
      page_budget: opts.pageBudget ?? 1,
      style: { density: "normal" },
      kind: "resume",
      extra: {},
    },
    sections,
  };
}
