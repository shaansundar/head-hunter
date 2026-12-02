"""Tick every checkbox of one PLAN.md phase and append a Verified note. Usage: tick-plan.py <phase-number> <note-file>"""
import re, sys
phase, note_file = sys.argv[1], sys.argv[2]
p = "docs/PLAN.md"
s = open(p).read()
start = s.index(f"## Phase {phase}:")
nxt = s.find("\n## Phase ", start + 5)
end_marker = s.find("\n---", start)
end = min(x for x in [nxt, end_marker, len(s)] if x != -1)
section = s[start:end].replace("- [ ] ", "- [x] ")
note = open(note_file).read().strip()
if "**Verified:**" not in section:
    # insert before the milestone arrow if present, else at end
    m = re.search(r"\n\*\*→ Milestone", section)
    insert = f"\n**Verified:** {note}\n"
    section = section[: m.start()] + insert + section[m.start():] if m else section.rstrip() + "\n" + insert
s = s[:start] + section + s[end:]
open(p, "w").write(s)
