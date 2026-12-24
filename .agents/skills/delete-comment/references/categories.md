# Comment categories

Pick exactly one category per comment. Open the source file or grep the repository whenever the surrounding lines are not enough, and always before calling a comment Stale.

- **Tautology**: a competent reader could write the comment from the surrounding code, names and types alone. Section headers, narration of the next lines, TSDoc that restates the signature, test-step labels that repeat the test name, commented-out code.
- **Stale**: says something no longer true or relevant: names a file, function, flag, field, issue state, behaviour or rule that does not exist or does not match the code, or narrates history ("now uses", "previously"). A wrong comment is Stale even if it would otherwise fit another category.
- **Excuse**: lets the code get away with something a code change should fix: a workaround, hack, shortcut, TODO, known limitation, kept-off lint rule, unchecked cast, magic value, hidden precondition or ordering dependency, an implicit unit or meaning that a name or type could carry, or an explanation of confusing code that should be clarified instead.
- **Decision Record**: records a deliberate, sound, non-obvious choice with the reason a maintainer needs to change the code safely: a security or secrecy boundary, an external system's constraint, a trade-off between alternatives, a deliberate omission, a contract with another module or service.

Tie-breaks: derivable from nearby code → Tautology. A sound, deliberate choice → Decision Record. Lacking or unclear code → Excuse. Untrue → Stale. Interface or field docs stating meaning the type cannot carry (units, the meaning of null, ordering, ISO 8601) → Excuse, fixed by a named or branded type, a clearer name or a parser.

## Register line (JSONL, one object per comment id)

- Tautology or Stale: `{"id":"…","category":"Tautology"}`; Stale may add `"why"` (≤15 words).
- Excuse: `{"id":"…","category":"Excuse","theme":"<2-5 word kebab-case>","hack":"<what the code gets away with, ≤25 words>","fix":"<the code change that removes the need, ≤25 words>"}`. Give excuses one fix would address the same `theme`, so they file as one issue.
- Decision Record: `{"id":"…","category":"Decision Record","topic":"<subsystem, 1-3 words>","decision":"<the decision and its reason, readable without the code; name the module or behaviour, not line numbers; ≤45 words>"}`.
