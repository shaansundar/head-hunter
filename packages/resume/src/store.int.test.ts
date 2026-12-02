import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeDb, compilations, eq, getDb, profileImports, resumeDocuments, resumeRevisions } from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  commitRevision,
  compileRevision,
  createDocument,
  ensureMasterDocument,
  forkDiff,
  forkDocument,
  headRevision,
  LockedError,
  pushHunksToParent,
  rebaseDocument,
  revisionAst,
  revisionHistory,
  setDocumentLocked,
} from "./store";

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.join(here, "../fixtures/sample.rmd"), "utf8");

describe("resume document store", () => {
  beforeEach(resetTestDb);
  afterAll(closeDb);

  it("forks master → track → job, pushes a hunk up and rebases with a conflict", async () => {
    const { doc: master } = await createDocument({ kind: "master", title: "Master", contentMd: SAMPLE });
    const { doc: track } = await forkDocument(master.id, { kind: "track", title: "Analytics Engineering" });
    const { doc: job } = await forkDocument(track.id, { kind: "job", title: "Acme — AE" });
    expect(job.baseParentRevisionId).toBe(track.headRevisionId);

    // Edit the job fork.
    const jobHead = await headRevision(job.id);
    const edited = jobHead.contentMd
      .replace("Led a 4-person team", "Led a 4-person team of engineers")
      .replace("{#b-co-2", "{#b-co-2")
      .replace("Reduced nightly ETL runtime from 6 hours to 90 minutes", "Cut nightly ETL from 6 h to 90 min");
    await commitRevision(job.id, { contentMd: edited }, { author: "user", message: "tailor" });
    const { ours } = await forkDiff(job.id);
    expect(ours.map((h) => h.id).sort()).toEqual(["modify:b-co-2", "modify:b-nw-2"]);

    // Push one hunk to the track master.
    await pushHunksToParent(job.id, ["modify:b-nw-2"]);
    const trackHead = await headRevision(track.id);
    expect(trackHead.contentMd).toContain("Led a 4-person team of engineers");
    expect(trackHead.contentMd).not.toContain("Cut nightly ETL");
    expect(trackHead.author).toBe("merge");

    // The parent edits the same bullet differently → conflict on rebase.
    await commitRevision(track.id, {
      contentMd: trackHead.contentMd.replace(
        "Reduced nightly ETL runtime from 6 hours to 90 minutes",
        "Reduced ETL runtime by 75%",
      ),
    });
    const preview = await rebaseDocument(job.id);
    expect(preview.committed).toBe(false);
    expect(preview.conflicts.map((c) => c.nodeId)).toEqual(["b-co-2"]);

    const done = await rebaseDocument(job.id, { [preview.conflicts[0]!.id]: "ours" });
    expect(done.committed).toBe(true);
    const after = await headRevision(job.id);
    expect(after.contentMd).toContain("Cut nightly ETL");
    expect(after.contentMd).toContain("Led a 4-person team of engineers");
    const [jobRow] = await getDb().select().from(resumeDocuments).where(eq(resumeDocuments.id, job.id));
    expect(jobRow!.baseParentRevisionId).toBe((await headRevision(track.id)).id);
    expect((await forkDiff(job.id)).behind).toBe(false);
  });

  it("keeps revisions append-only and refuses agent edits to locked items and documents", async () => {
    const locked = SAMPLE.replace("{#b-nw-1 fact=f_aaa001 prio=1}", "{#b-nw-1 fact=f_aaa001 prio=1 lock=true}");
    const { doc } = await createDocument({ kind: "master", title: "Master", contentMd: locked });
    const head = await headRevision(doc.id);
    await expect(
      commitRevision(
        doc.id,
        { contentMd: head.contentMd.replace("Cut warehouse cost 38%", "Cut costs") },
        { author: "agent:tailor" },
      ),
    ).rejects.toBeInstanceOf(LockedError);
    // Users can still edit locked items; agents can edit unlocked ones.
    await commitRevision(
      doc.id,
      { contentMd: head.contentMd.replace("Led a 4-person team", "Led a team") },
      { author: "agent:tailor" },
    );
    await setDocumentLocked(doc.id, true);
    await expect(commitRevision(doc.id, { contentMd: SAMPLE }, { author: "agent:tailor" })).rejects.toBeInstanceOf(
      LockedError,
    );
    const history = await revisionHistory(doc.id);
    expect(history).toHaveLength(2);
    expect(history[0]!.parentRevisionId).toBe(history[1]!.id);
    const all = await getDb().select().from(resumeRevisions);
    expect(all.find((r) => r.id === history[1]!.id)!.contentMd).toBe(head.contentMd);
  });

  it("compiles with auto-fit and lint, caches by (revision, template, params), and never publishes a failed fit", async () => {
    const { doc, revision } = await createDocument({ kind: "job", title: "Acme — AE", contentMd: SAMPLE });
    const c1 = await compileRevision(revision.id);
    expect(c1.status).toBe("ok");
    expect(c1.pdfArtifactId).toBeTruthy();
    expect((c1.lintReport as { ok: boolean }).ok).toBe(true);
    const c2 = await compileRevision(revision.id);
    expect(c2.id).toBe(c1.id);
    const c3 = await compileRevision(revision.id, { templateName: "modern" });
    expect(c3.id).not.toBe(c1.id);
    // Strict ATS routing: Workday gets the ATS-safe template.
    const wd = await compileRevision(revision.id, { templateName: "modern", atsType: "workday" });
    expect(wd.templateName).toBe("ats-plain");

    const bloat = Array.from(
      { length: 70 },
      (_, i) =>
        `- Delivered improvement ${i} by redesigning the platform and mentoring the team across regions. {#x${i}}`,
    ).join("\n");
    const huge = SAMPLE.replace("## Skills {#skills}", `## Extra {#extra}\n${bloat}\n\n## Skills {#skills}`);
    const rev2 = await commitRevision(doc.id, { contentMd: huge });
    const failed = await compileRevision(rev2.id);
    expect(failed.status).toBe("fit_failed");
    expect(failed.pdfArtifactId).toBeNull();
    const [d] = await getDb().select().from(resumeDocuments).where(eq(resumeDocuments.id, doc.id));
    expect(d!.status).toBe("fit_failed");
    const rows = await getDb().select().from(compilations);
    expect(rows.filter((r) => r.status === "fit_failed" && r.pdfArtifactId)).toHaveLength(0);
  });

  it("gives masters and track masters no page limit, and job forks one page (ADR 011)", async () => {
    const bloat = Array.from(
      { length: 70 },
      (_, i) =>
        `- Delivered improvement ${i} by redesigning the platform and mentoring the team across regions. {#x${i}}`,
    ).join("\n");
    const huge = SAMPLE.replace("## Skills {#skills}", `## Extra {#extra}\n${bloat}\n\n## Skills {#skills}`);
    const { doc: master, revision } = await createDocument({ kind: "master", title: "Master", contentMd: huge });
    // Everything at the template's own size, on as many pages as it takes.
    const c = await compileRevision(revision.id);
    expect(c.status).toBe("ok");
    expect(c.pages).toBeGreaterThan(2);
    const fit = c.fitReport as { pageBudget: number | null; params: { font_size: number; margin: number } };
    expect(fit.pageBudget).toBeNull();
    expect(fit.params).toMatchObject({ font_size: 10.5, margin: 0.75 });

    const { doc: track } = await forkDocument(master.id, { kind: "track", title: "AE" });
    expect((await compileRevision((await headRevision(track.id)).id)).status).toBe("ok");
    // Even from a front matter that asks for two pages, a job fork is one page.
    const twoPage = (await headRevision(track.id)).contentMd.replace("page_budget: 1", "page_budget: 2");
    await commitRevision(track.id, { contentMd: twoPage });
    const { doc: job, revision: jobRev } = await forkDocument(track.id, { kind: "job", title: "Acme — AE" });
    expect(job.pageBudget).toBe(1);
    expect(revisionAst(jobRev).meta.page_budget).toBe(1);
    expect((await compileRevision(jobRev.id)).status).toBe("fit_failed");
  });

  it("creates the master document from the Phase 2 import draft", async () => {
    await getDb().insert(profileImports).values({ source: "resume", status: "done", rmdDraft: SAMPLE });
    const master = await ensureMasterDocument();
    expect(master.kind).toBe("master");
    expect(revisionAst(await headRevision(master.id)).meta.name).toBe("Priya Raman");
    expect((await ensureMasterDocument()).id).toBe(master.id);
  });
});
