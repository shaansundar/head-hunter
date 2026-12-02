/** pg-boss queue names and their concurrency (SPEC §6.2). */
export const QUEUES = {
  "health.check": { concurrency: 1 },
  "source.sweep": { concurrency: 4 },
  "job.ingest": { concurrency: 8 },
  "job.filter": { concurrency: 8 },
  "scoring.batch.submit": { concurrency: 1 },
  "scoring.batch.poll": { concurrency: 1 },
  /** Claude Code provider: one call scores up to 10 postings of one track (replaces Message Batches, ADR 005). */
  "scoring.group": { concurrency: 1 },
  "job.score.now": { concurrency: 2 },
  "match.research": { concurrency: 2 },
  "package.build": { concurrency: 2 },
  "package.answer": { concurrency: 2 },
  "style.summarize": { concurrency: 1 },
  browser: { concurrency: 1 },
  "application.verify": { concurrency: 4 },
  "contacts.find": { concurrency: 2 },
  "outreach.draft": { concurrency: 2 },
  "outreach.send.email": { concurrency: 1 },
  "outreach.followups": { concurrency: 1 },
  "gmail.sync": { concurrency: 1 },
  "inbox.triage": { concurrency: 4 },
  notify: { concurrency: 4 },
  "supervisor.daily": { concurrency: 1 },
  "strategy.weekly": { concurrency: 1 },
  "scout.weekly": { concurrency: 1 },
  "digest.daily": { concurrency: 1 },
  "backup.nightly": { concurrency: 1 },
  "agent.run": { concurrency: 2 },
  "agent.resume": { concurrency: 2 },
  "approval.apply": { concurrency: 2 },
  "resume.compile": { concurrency: 2 },
  /** 2: the questionnaire extracts the resume and the LinkedIn text side by side (ADR 007). */
  "profile.import": { concurrency: 2 },
  /** The profile questionnaire (ADR 007): one reconciliation, free-text answers, the final write. */
  "questionnaire.prepare": { concurrency: 1 },
  "questionnaire.interpret": { concurrency: 2 },
  "questionnaire.finish": { concurrency: 1 },
  /** A new vertical on request (ADR 010): the plan, the draft (follow-ups or the track) and the activation. */
  "vertical.plan": { concurrency: 1 },
  "vertical.draft": { concurrency: 1 },
  "vertical.finish": { concurrency: 1 },
  "sources.schedule": { concurrency: 1 },
  "human_task.expire": { concurrency: 1 },
} as const;

export type QueueName = keyof typeof QUEUES;
export const QUEUE_NAMES = Object.keys(QUEUES) as QueueName[];

/** Cron schedules, interpreted in Asia/Kolkata. */
export const CRONS: { queue: QueueName; cron: string; data?: object }[] = [
  { queue: "health.check", cron: "* * * * *" },
  { queue: "sources.schedule", cron: "*/15 * * * *" },
  { queue: "gmail.sync", cron: "*/5 * * * *" },
  /** Hourly (ADR 009): new matches are scored within the hour; runs skip matches already queued. */
  { queue: "scoring.batch.submit", cron: "5 * * * *" },
  { queue: "scoring.batch.poll", cron: "*/10 * * * *" },
  { queue: "supervisor.daily", cron: "30 7 * * *" },
  { queue: "digest.daily", cron: "30 8 * * *" },
  { queue: "strategy.weekly", cron: "0 9 * * 1" },
  { queue: "scout.weekly", cron: "0 10 * * 1" },
  { queue: "backup.nightly", cron: "15 3 * * *" },
  { queue: "outreach.followups", cron: "*/30 * * * *" },
  { queue: "human_task.expire", cron: "*/5 * * * *" },
  { queue: "browser", cron: "15 9 * * *", data: { task: "session.check" } },
];
