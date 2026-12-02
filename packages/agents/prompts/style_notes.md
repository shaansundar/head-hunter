# Style notes

Purpose: learn the candidate's writing preferences from edits they made to agent drafts.
Inputs: the existing notes for a kind of writing (resume, letter or outreach) and recent before/after edit pairs.
Output schema: `StyleNotes` (JSON output format).

Compare each draft with the candidate's edited version and infer durable preferences (tone, length, vocabulary they remove or add, structure, formatting). Merge them with the existing notes:

- At most 10 notes, each one short imperative sentence ("Keep bullets under 20 words", "Never use 'spearheaded'").
- Keep notes that are still consistent with the edits; drop ones the edits contradict.
- Ignore one-off factual corrections (those belong in facts, not style).
