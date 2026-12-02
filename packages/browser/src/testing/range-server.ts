import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { repoRoot } from "@hh/core";
import { createGmailMock, type GmailMock } from "./gmail-mock";

export interface RangeSubmission {
  form: string;
  at: string;
  fields: Record<string, string | string[]>;
  files: Record<string, { name: string; size: number }[]>;
}

export interface RangeMail {
  to: string;
  from: string;
  subject: string;
  body: string;
  at: string;
}

interface FormRules {
  required: string[];
  patterns?: Record<string, string>;
  files?: string[];
  confirm: string;
}

/**
 * The practice range (SPEC §20): mock ATS forms from fixtures/ats-forms served on 127.0.0.1, with server-side
 * validation, a submissions log (so dry runs can prove zero submits) and a mailbox for account OTPs.
 */
export function startPracticeRange(port = 3739): Promise<{
  url: string;
  close: () => Promise<void>;
  submissions: RangeSubmission[];
  mailbox: RangeMail[];
  accounts: Map<string, { password: string; code: string; verified: boolean }>;
  linkedin: Map<
    string,
    { name: string; headline: string; status: "none" | "pending" | "accepted"; note: string | null; messages: string[] }
  >;
  /** A Gmail-like screen at /gmail/mail/u/0/ (ADR 006). */
  gmail: GmailMock;
  /** The owner's own LinkedIn profile at /linkedin/in/me/ (the profile questionnaire, ADR 007). */
  linkedinSelf: { signedOut: boolean };
}> {
  const root = path.join(repoRoot(), "fixtures", "ats-forms");
  const submissions: RangeSubmission[] = [];
  const mailbox: RangeMail[] = [];
  const accounts = new Map<string, { password: string; code: string; verified: boolean }>();
  /** LinkedIn-like people: invite status, notes and messages (the practice range never touches LinkedIn). */
  const linkedin = new Map<
    string,
    { name: string; headline: string; status: "none" | "pending" | "accepted"; note: string | null; messages: string[] }
  >();
  const gmail = createGmailMock();
  const linkedinSelf = { signedOut: false };
  const SELF_PAGES: Record<string, string> = {
    "": "self.html",
    "details/experience": "self-experience.html",
    "details/education": "self-education.html",
    "details/skills": "self-skills.html",
    "details/certifications": "self-certifications.html",
    "overlay/contact-info": "self-contact.html",
  };
  const person = (slug: string) => {
    if (!linkedin.has(slug)) {
      const name = slug
        .split("-")
        .slice(0, 2)
        .map((w) => w[0]!.toUpperCase() + w.slice(1))
        .join(" ");
      linkedin.set(slug, {
        name,
        headline: `Works at ${slug.split("-").slice(2).join(" ") || "Acme"}`,
        status: "none",
        note: null,
        messages: [],
      });
    }
    return linkedin.get(slug)!;
  };

  const send = (
    res: http.ServerResponse,
    status: number,
    body: string | Buffer,
    type = "text/html; charset=utf-8",
    headers: Record<string, string> = {},
  ) => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...headers });
    res.end(body);
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const p = decodeURIComponent(url.pathname);
      if (await gmail.handle(req, res, url)) return;
      if (p === "/__range/submissions") return send(res, 200, JSON.stringify(submissions), "application/json");
      if (p === "/__range/mailbox") return send(res, 200, JSON.stringify(mailbox), "application/json");
      if (p === "/__range/linkedin")
        return send(res, 200, JSON.stringify(Object.fromEntries(linkedin)), "application/json");
      if (p === "/linkedin/__state") {
        const slug = url.searchParams.get("slug") ?? "";
        if (slug.startsWith("checkpoint"))
          return send(res, 200, JSON.stringify({ redirect: "/linkedin/checkpoint/challenge/" }), "application/json");
        return send(res, 200, JSON.stringify(person(slug)), "application/json");
      }
      if (p === "/linkedin/login") return send(res, 200, fs.readFileSync(path.join(root, "linkedin", "login.html")));
      if (p.startsWith("/linkedin/in/me/")) {
        if (linkedinSelf.signedOut) {
          res.writeHead(302, { location: "/linkedin/login" });
          return res.end();
        }
        const page = SELF_PAGES[p.slice("/linkedin/in/me/".length).replace(/\/$/, "")] ?? "self-empty.html";
        return send(res, 200, fs.readFileSync(path.join(root, "linkedin", page)));
      }
      if (p.startsWith("/linkedin/in/"))
        return send(res, 200, fs.readFileSync(path.join(root, "linkedin", "profile.html")));
      if (p.startsWith("/linkedin/jobs/view/"))
        return send(res, 200, fs.readFileSync(path.join(root, "linkedin", "job.html")));
      if (p.startsWith("/linkedin/search/results/people"))
        return send(res, 200, fs.readFileSync(path.join(root, "linkedin", "search.html")));
      if (p.startsWith("/linkedin/checkpoint"))
        return send(res, 200, fs.readFileSync(path.join(root, "linkedin", "checkpoint.html")));
      if (p === "/__range/reset" && req.method === "POST") {
        submissions.length = 0;
        mailbox.length = 0;
        accounts.clear();
        linkedin.clear();
        gmail.reset();
        linkedinSelf.signedOut = false;
        return send(res, 200, "{}", "application/json");
      }
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = Buffer.concat(chunks);
        const form = await new Request(url, {
          method: "POST",
          headers: req.headers as Record<string, string>,
          body,
        }).formData();
        const fields: Record<string, string | string[]> = {};
        const files: Record<string, { name: string; size: number }[]> = {};
        for (const [k, v] of form.entries()) {
          if (typeof v === "string") {
            if (fields[k] === undefined) fields[k] = v;
            else fields[k] = ([] as string[]).concat(fields[k] as string, v);
          } else if (v.size > 0) (files[k] ??= []).push({ name: v.name, size: v.size });
        }
        if (p === "/__range/linkedin/accept") {
          person(String(fields.slug)).status = "accepted";
          return send(res, 200, "{}", "application/json");
        }
        if (p === "/linkedin/__invite") {
          const who = person(String(fields.slug));
          if (String(fields.note ?? "").length > 300)
            return send(res, 400, JSON.stringify({ error: "note too long" }), "application/json");
          who.status = "pending";
          who.note = String(fields.note ?? "") || null;
          return send(res, 200, JSON.stringify({ ok: true }), "application/json");
        }
        if (p === "/linkedin/__withdraw") {
          person(String(fields.slug)).status = "none";
          return send(res, 200, JSON.stringify({ ok: true }), "application/json");
        }
        if (p === "/linkedin/__message") {
          const who = person(String(fields.slug));
          if (who.status !== "accepted")
            return send(res, 403, JSON.stringify({ error: "not connected" }), "application/json");
          who.messages.push(String(fields.text ?? ""));
          return send(res, 200, JSON.stringify({ ok: true }), "application/json");
        }
        // Workday-like account flow: create → OTP email → verify.
        if (p.endsWith("/account/create")) {
          const email = String(fields.email ?? "");
          if (!email || String(fields.password ?? "").length < 10 || fields.password !== fields.password2)
            return send(
              res,
              400,
              JSON.stringify({ error: "Passwords must match and be at least 10 characters." }),
              "application/json",
            );
          const code = String(100000 + Math.floor(Math.random() * 900000));
          accounts.set(email, { password: String(fields.password), code, verified: false });
          mailbox.push({
            to: email,
            from: "Acme Careers <noreply@myworkday.com>",
            subject: "Verify your candidate account",
            body: `Your verification code is ${code}. It expires in 15 minutes.`,
            at: new Date().toISOString(),
          });
          return send(res, 200, JSON.stringify({ ok: true }), "application/json");
        }
        if (p.endsWith("/account/signin")) {
          const a = accounts.get(String(fields.email ?? ""));
          if (!a || a.password !== String(fields.password ?? "") || !a.verified)
            return send(res, 400, JSON.stringify({ error: "Invalid email or password." }), "application/json");
          return send(res, 200, JSON.stringify({ ok: true }), "application/json");
        }
        if (p.endsWith("/account/verify")) {
          const a = accounts.get(String(fields.email ?? ""));
          if (!a || a.code !== String(fields.code ?? "").trim())
            return send(res, 400, JSON.stringify({ error: "That code is not valid." }), "application/json");
          a.verified = true;
          return send(res, 200, JSON.stringify({ ok: true }), "application/json");
        }
        if (p.endsWith("/submit")) {
          const dir = path.join(root, path.dirname(p).replace(/^\//, "").split("/")[0]!);
          const rules = JSON.parse(fs.readFileSync(path.join(dir, "rules.json"), "utf8")) as FormRules;
          const errors: Record<string, string> = {};
          for (const r of rules.required)
            if (!fields[r] || (Array.isArray(fields[r]) ? !(fields[r] as string[]).length : !String(fields[r]).trim()))
              errors[r] = "This field is required.";
          for (const f of rules.files ?? []) if (!files[f]?.length) errors[f] = "Please attach a file.";
          for (const [k, re] of Object.entries(rules.patterns ?? {}))
            if (fields[k] && !new RegExp(re).test(String(fields[k]))) errors[k] = `Invalid format for ${k}.`;
          if (Object.keys(errors).length) return send(res, 422, JSON.stringify({ errors }), "application/json");
          submissions.push({ form: path.basename(dir), at: new Date().toISOString(), fields, files });
          return send(res, 200, JSON.stringify({ ok: true, redirect: rules.confirm }), "application/json");
        }
        return send(res, 404, "not found");
      }
      let file = path.join(root, p.replace(/^\/+/, ""));
      if (!file.startsWith(root)) return send(res, 403, "forbidden");
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
      if (!fs.existsSync(file)) {
        // ATS-like deep links: /greenhouse/acme/jobs/1001 → greenhouse/index.html
        const first = p.replace(/^\/+/, "").split("/")[0]!;
        const fallback = path.join(
          root,
          first,
          p.includes("confirm") || p.includes("thanks") ? "thanks.html" : "index.html",
        );
        if (first && fs.existsSync(fallback)) file = fallback;
        else return send(res, 404, "<h1>Not found</h1>");
      }
      const ext = path.extname(file);
      const type =
        ext === ".html"
          ? "text/html; charset=utf-8"
          : ext === ".js"
            ? "text/javascript"
            : ext === ".css"
              ? "text/css"
              : ext === ".json"
                ? "application/json"
                : "application/octet-stream";
      return send(res, 200, fs.readFileSync(file), type);
    } catch (e) {
      return send(res, 500, String((e as Error).stack ?? e), "text/plain");
    }
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${port}`,
        submissions,
        mailbox,
        accounts,
        linkedin,
        gmail,
        linkedinSelf,
        close: () => new Promise<void>((r) => server.close(() => r())),
      }),
    );
  });
}
