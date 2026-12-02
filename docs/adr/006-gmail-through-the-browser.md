# ADR 006: Gmail through its own screen in the Headhunter Chrome

- Status: accepted
- Date: 2026-12-01
- Context: SPEC §12, §17, §18; invariants 1, 3, 4 and 5; ADR 004 (the browser runtime)

## Context

Gmail was reached through the Gmail API. That needs a Google Cloud project, the Gmail API enabled, a "Desktop app" OAuth client, and a consent screen set to "In production". The owner can't create those credentials and asked for Gmail to work through the browser instead. The owner chose to have everything go through the screen: reading recruiter replies, confirmations and one-time codes, and sending outreach emails, follow-ups and the digest to themselves.

## Decision

1. **A second `GmailApi` backend.** `browserGmail()` (`packages/browser/src/gmail.ts`) drives Gmail in the dedicated Chrome profile. Everything above the interface stays the same: `syncGmail`, triage, `readOtpEmail`, `sendGmail`, the gateway and outreach. `gmailClient()` picks the backend: the API when its OAuth client and token are in Keychain (an older setup), else the screen once `hh browser:login gmail` has signed in, else none. It is resolved per job, so a sign-in takes effect without a restart.
2. **Sign-in in a plain Chrome window.** Google refuses to sign in inside an automated browser. `hh browser:login gmail` therefore holds the profile lock and opens the same profile in ordinary Chrome, with no automation. It passes `--use-mock-keychain --password-store=basic`, Playwright's own settings, so the cookies it saves can be read when the worker opens the profile through Playwright. It then verifies the account through Playwright (the address from Gmail's page globals) and runs a read-only self-check.
3. **Reading.**
   - **Search** uses Gmail's search route (`#search/<query>`) and reads the thread rows' ids from their `data-legacy-*` and `thread-f:` attributes. Search results are conversations, so each row gives the conversation's newest message.
   - **Content** comes from the "download original" URL (`view=att&permmsgid=msg-f:<id>`), fetched inside the Gmail tab and parsed with postal-mime. This gives exact headers (Message-ID, In-Reply-To), the text and the HTML.
   - **Read state.** Neither reading path opens a conversation, so Gmail doesn't mark anything as read.
   - **Incremental sync.** The cursor is a Unix time: `history()` searches `after:<cursor − 10 min>`, and messages already stored are skipped.
4. **Sending.**
   - **New mail** opens Gmail's compose window prefilled from the URL (`?view=cm&to=…&su=…`).
   - **Follow-ups** open the conversation and press Reply, so Gmail threads the message itself.
   - **Before Send.** The text is typed above any signature. Sending is refused (and the draft discarded) unless the screen shows exactly the intended recipients. A collapsed reply box is checked against the last message's participants instead.
   - **After Send.** The message counts as sent only once it is found in Sent, which also gives its ids and real Message-ID. The page is not reloaded inside Gmail's undo-send window.
   - **Failure handling.**
     - Gmail's error dialog, or a compose window that stays open, means nothing was sent. That is a definite failure, so a retry is allowed.
     - Once the compose window has closed, any doubt is an `UncertainOutcomeError`. The gateway then keeps the idempotency key, and the email can't go out twice (invariant 3).
     - Custom headers such as `List-Unsubscribe` can't be set through the screen and are dropped. The opt-out line in the body remains.
5. **Labels** (`Headhunter/*`) aren't applied on this backend; the dashboard has the category.
6. **One Gmail tab beside the browser queue.** Gmail runs in its own tab under the `gmail` mutex, not as a `browser`-queue task. An application must be able to read its one-time code while it holds the browser queue. Invariant 4 still holds for job sites: one task at a time per site, with pacing.
7. **Signed out.** A sign-in page during any Gmail step marks the `gmail` session expired and opens a `login` task. Sync then skips until the owner signs in again. The daily session check also verifies Gmail.

## Consequences

- **Setup** is `pnpm hh browser:login gmail`, with the worker stopped, because the profile is shared. `pnpm hh gmail:check` repeats the read-only self-check. `pnpm hh gmail:check --send-test` sends two emails to the owner: a new one, and a reply in the same conversation. It goes through the gateway, so it needs the dry-run lock lifted for `self_email`.
- **Speed and robustness.** It is slower than the API (seconds per search or send) and depends on Gmail's markup. The selectors come from Gmail's long-stable attributes (the ones gmail.js uses). A change shows up as a `Gmail screen:` error, never as a silent wrong send. Gmail's display language should be English for the Reply and Send fallbacks.
- **Incremental sync limit.** It reads the newest message of each changed conversation. If two messages land in the same conversation within one 5-minute sync, the earlier one isn't stored separately. The conversation is still linked through the later message.
- **Tests** run against a Gmail-like page in the practice range (`/gmail/mail/u/0/`, `testing/gmail-mock.ts`). They cover search, the original download, compose, Reply, the error dialog, a silent failure and sign-out. The real Gmail screen is checked by `hh gmail:check` after sign-in.
- The Gmail API path stays available (`hh gmail:auth`) and is still covered by the `FakeGmail` tests.
