import { boolean, doublePrecision, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { id, timestamps, ts } from "./common";

/** People at target companies (SPEC §11, §15). */
export const contacts = pgTable(
  "contacts",
  {
    id: id(),
    companyId: text("company_id"),
    companyName: text("company_name").notNull(),
    fullName: text("full_name").notNull(),
    title: text("title"),
    /** hiring_manager | recruiter | peer | other */
    roleType: text("role_type").notNull().default("other"),
    linkedinUrl: text("linkedin_url").unique(),
    email: text("email"),
    /** verified | guessed | invalid | unknown */
    emailStatus: text("email_status"),
    /** posting | website | pattern | monid | manual */
    emailSource: text("email_source"),
    location: text("location"),
    /** where the person was found: posting | linkedin_hiring_team | linkedin_search | team_page | monid | manual */
    source: text("source").notNull().default("manual"),
    confidence: doublePrecision("confidence").notNull().default(0.5),
    doNotContact: boolean("do_not_contact").notNull().default(false),
    lastContactedAt: ts("last_contacted_at"),
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (t) => [index("contacts_company").on(t.companyId), index("contacts_email").on(t.email)],
);

export const contactLinks = pgTable(
  "contact_links",
  {
    id: id(),
    contactId: text("contact_id").notNull(),
    applicationId: text("application_id").notNull(),
    relevance: doublePrecision("relevance").notNull().default(0.5),
    reason: text("reason"),
    ...timestamps,
  },
  (t) => [uniqueIndex("contact_links_pair").on(t.contactId, t.applicationId)],
);

export const outreachThreads = pgTable(
  "outreach_threads",
  {
    id: id(),
    contactId: text("contact_id").notNull(),
    applicationId: text("application_id"),
    /** email | linkedin */
    channel: text("channel").notNull(),
    /** active | replied | cancelled | closed | bounced */
    status: text("status").notNull().default("active"),
    gmailThreadId: text("gmail_thread_id"),
    linkedinThreadUrl: text("linkedin_thread_url"),
    /** none | pending | accepted | withdrawn (LinkedIn invites) */
    inviteStatus: text("invite_status").notNull().default("none"),
    inviteSentAt: ts("invite_sent_at"),
    variant: text("variant"),
    ...timestamps,
  },
  (t) => [
    index("threads_contact").on(t.contactId),
    index("threads_gmail").on(t.gmailThreadId),
    index("threads_app").on(t.applicationId),
  ],
);

export const outreachMessages = pgTable(
  "outreach_messages",
  {
    id: id(),
    threadId: text("thread_id").notNull(),
    step: integer("step").notNull(),
    /** email_cold | email_followup | li_invite | li_dm */
    kind: text("kind").notNull(),
    subject: text("subject"),
    body: text("body").notNull(),
    variant: text("variant"),
    factRefs: text("fact_refs").array().notNull().default([]),
    status: text("status").notNull().default("draft"),
    scheduledFor: ts("scheduled_for"),
    sentAt: ts("sent_at"),
    approvalId: text("approval_id"),
    externalId: text("external_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    audit: jsonb("audit").$type<Record<string, unknown> | null>(),
    error: text("error"),
    ...timestamps,
  },
  (t) => [uniqueIndex("outreach_idem").on(t.idempotencyKey), index("outreach_status").on(t.status, t.scheduledFor)],
);
