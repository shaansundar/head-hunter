# ADR 007: The profile is built by a questionnaire from the resume and LinkedIn

- Status: accepted
- Date: 2026-12-02
- Context: SPEC §5 (A1, A2), §7.2, §11.4, §13; invariants 2 and 4; ADR 005 (Claude Code provider)

## Context

Intake was a resume upload with a confirm-facts card per extracted fact, followed by a chat interview in five sections. Each question in the interview was generated live by the A2 agent. The owner asked for a Typeform-like questionnaire instead:
- every detail about them is taken from the LinkedIn profile signed in to the Headhunter Chrome;
- the first question is always the resume upload;
- after that, only questions that need clarification are asked;
- there is a clear transition whenever the agent is preparing a question.

The owner also chose four things:
- ask only about conflicts and gaps;
- prepare all questions in one step, then move between them instantly;
- add a few preference questions at the end;
- open the questionnaire first, with the profile tabs available afterwards.

## Decision

1. **Flow.** The questionnaire is a `conversations` row of kind `questionnaire`; its `state` is a `QuestionnaireState` (`@hh/core`). It goes through these phases:
   - `resume`: question 1, the resume upload;
   - `preparing`: LinkedIn and the resume are extracted, then reconciled;
   - `asking`: one question per screen, then a review of the result;
   - `saving`, then `done`.

   The dashboard starts it, records answers, and applies answers that need no model (`@hh/db` repos/questionnaire, with a row lock on each change). The worker runs everything that needs the browser or a model: the queues `browser` (`linkedin.self`), `profile.import`, `questionnaire.prepare`, `questionnaire.interpret` and `questionnaire.finish`.
2. **LinkedIn is read in the background** as soon as the questionnaire opens, while the owner picks a resume file.
   - **Pages read.** `readOwnProfile` opens `/in/me/` and the detail pages (experience, education, skills, certifications, projects, languages, honors, contact info). It expands "…see more", scrolls lazy sections in, and keeps the text of `main`. Pages that say "Nothing to see for now" are left out.
   - **Gateway rules.** Each page is a `linkedin.profile_view` through the gateway, flagged `ownProfile`. That one read type isn't held to the `linkedin_read` window, since reading your own profile at night is ordinary activity. Caps and the breaker still apply.
   - **Signed out.** Being signed out ends the step as `failed` ("signed out"). The session is marked expired, and the breaker is **not** tripped. The questionnaire then continues from the resume alone, as it does when no session exists.
3. **Extraction without facts.** A1 extracts the resume (`runProfileBuilder(…, { ingest: false })`) and, with the same prompt and schema, the LinkedIn text (`extractLinkedInProfile`). Neither writes facts.
4. **One reconciliation prepares every question** (`questionnaire.prepare`, the `questionnaire` prompt in `reconcile` mode, under the `interviewer` agent's model settings). It returns:
   - a merged profile in which each item carries `src` (`both`, `resume` or `linkedin`);
   - the questions, each with a flat `QWidget` and a `QTarget` saying what the answer settles: an item's field, keep or drop an item, a basics field, a logistics key or a preference key.

   The questions are, in order: **conflicts** (the sources disagree on a title, employer, date, degree or institution, with each source's value shown and offered), **gaps** (missing dates, overlaps, a doubtful single-source item), **logistics** (CTC, notice period, relocation, work authorization; never EEO or pronouns; nothing already known), then about **5 preferences**.

   The dashboard drops questions it couldn't apply (out-of-range items, EEO), orders them by kind and caps them at 25. Everything that no question is about is written at once as confirmed facts (source `resume`, or `linkedin` for LinkedIn-only items). Items with a question are held.
5. **Answers apply at once.** Logistics, preferences and basics become confirmed key/value facts. A field answer edits the held item, and a keep/drop answer sets its decision. "Skip" leaves the item unconfirmed. A free-text answer about an item goes to `questionnaire.interpret`, which sets the field or decision, or adds one follow-up right after the question; the next question shows meanwhile. Finishing writes the held items: dropped ones are left out, and skipped ones are saved unconfirmed (they appear in the facts review).
6. **UI.** `/profile` opens the full-screen questionnaire until one is done; `/profile?tab=…` always shows the tabs, and "Run the questionnaire again" starts a fresh one.
   - **Questions.** One question per screen, keyboard first: letters pick options, Enter continues, with "I'd rather explain" and Skip. Questions are numbered from 2, after the resume.
   - **Waits.** Named steps with live status and elapsed time; a "Continue without LinkedIn" button after a minute; the Claude usage pause when there is one. A "thinking" screen appears only when a follow-up is still being written.
   - **Motion.** CSS only: entrances use `@starting-style` (220 ms, strong ease-out, transform and opacity), and the progress bar uses scaleX. Reduced motion keeps the fades and drops the movement.
7. The chat interview page and its API are removed. The A2 chat agent stays in the code: its suspend and resume path is shared with the Applicant and tested. A2 is now the questionnaire.

## Consequences

- **Fewer questions, less quota.** There are fewer and faster questions: usually 6 to 15, with no wait between them. A run costs about four Claude calls (two extractions, one reconciliation and the occasional interpretation) instead of one call per question.
- **The resume still decides.** The model writes the questions, but truthfulness doesn't depend on it. Values come only from the two documents or the owner's answers, and the merge keeps the resume's value whenever it disagrees with LinkedIn until the owner answers.
- **Re-runs.** Re-running doesn't duplicate facts (same kind and subject are skipped). A changed value is added beside the old one, and the owner can clean that up in the facts tab.
- **Not live-tested yet.** LinkedIn's markup can change. The reader keeps whole page text rather than selectors, and the practice range has an own-profile mock (`/linkedin/in/me/`, including a signed-out redirect). The real read happens the first time the owner opens the questionnaire with a LinkedIn session.

## Amendment (2026-12-02): stored values and required logistics

The first real run showed three gaps: a free-text answer to a pay question was saved as the sentence itself (in USD, under a question asked in LPA); select answers were saved as option codes (`pure_ic`) that other agents had to guess at; and the work authorization question was never asked, because the prompt listed it but nothing enforced it.

- **Labels, not codes.** Select answers to logistics, preference and basics questions are stored as their option labels (`storedValue`). A number with a currency becomes money in whole units (`{amount, currency}`; "LPA" is ×100,000), matching `money_range`'s `{min, max, currency}`.
- **Free text is interpreted for logistics too.** An "I'd rather explain" answer to a logistics, preference or basics question is saved as said, then `questionnaire.interpret` turns it into the widget's typed value in the currency the owner used (never converted) plus a `note` with the conditions ("open to software roles from USD 72,000"). If the value doesn't fit the widget, the owner's words stay. The logistics tab shows the note.
- **Required logistics are always asked.** After sanitizing, `withRequiredLogistics` adds the standard question for current pay, expected pay, notice period, relocation and work authorization when neither the known facts nor the model's questions cover it, and the start date only when the notice period isn't known or asked. Application forms derive the start date from the notice period otherwise.
- **Reopening.** `reopenWithQuestions` adds questions to a finished questionnaire and reopens it at /profile. Its items are already written, so nothing is held and finishing again writes nothing twice.
- **Session status.** A successful own-profile read records the LinkedIn session as signed in.
