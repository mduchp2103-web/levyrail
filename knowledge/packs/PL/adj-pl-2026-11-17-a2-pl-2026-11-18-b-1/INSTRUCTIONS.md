# Adjudication pack adj-pl-2026-11-17-a2-pl-2026-11-18-b-1

- Jurisdiction: **PL**; runs `pl-2026-11-17-a2` and `pl-2026-11-18-b`
- Items to decide: `packs/PL/adj-pl-2026-11-17-a2-pl-2026-11-18-b-1/items.yaml` (12)
- Prompt version: `adjudicate-v2`
- Write the result to: `knowledge/runs/PL/adjudication-pl-2026-11-19.yaml`

---

<!-- prompt_version: adjudicate-v2 -->

# Adjudicating two independent extractions

Two independent runs answered the same questions from the same pinned snapshots and did not agree
on the items in `items.yaml`. For each item, decide which answer is right.

## Rules

1. **Re-read the exact passages each run cited** in the pinned snapshot files
   (`knowledge/snapshots/<source>/<sha>.txt`), and the text around them. Decide from the law and
   guidance text only, never from memory.
2. For each item choose one decision:
   - `a` or `b`: that run's answer is correct as written (value and citations);
   - `new`: neither is fully right; give a new `answer` with `status`, `value` and verbatim
     `citations` (same rules as extraction: quote at most 300 characters, copied exactly, from a
     pinned snapshot);
   - `unresolved`: the snapshots do not settle it, or it needs a human reviewer.
3. Decide the machine-readable `fields` too: `compare` names the fields that differ. A `new`
   answer must fill every field of the question (value, `other`, or `null` with `null_reasons`).
4. Always give a short `reason` that a reviewer can check: which passage decides it and why.
5. When the two answers say the same thing in different words (free text), choose the one whose
   wording and citations are closer to the source.

## Result file format

```yaml
jurisdiction: PL
adjudication_id: pl-2026-11-20-adj
run_a: pl-2026-11-17-a
run_b: pl-2026-11-19-b
extractor: claude-code-session
prompt_version: adjudicate-v2
decisions:
  - question: Q22
    decision: b
    reason: "Art. 106b ust. 3 limits summary invoices to one month; run A cited the wrong paragraph."
  - question: Q26
    decision: unresolved
    reason: "No provision on per-call supplies; needs a reviewer."
```
