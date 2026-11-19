<!-- prompt_version: extract-v3 -->

# Extracting tax rules from pinned law snapshots

You are answering the fixed questions of this pack for one jurisdiction. Your answers will be
checked by a machine and compared with a second, independent extraction. Accuracy matters more
than coverage: a wrong answer is worse than `not_found`.

## Rules

1. **Answer only from the pinned snapshots listed in this pack** (the table above). Never answer
   from memory, from general knowledge, or from any other file or web page. If you know the answer
   but cannot find it in the snapshots, the answer is `not_found`.
2. **Every answer needs at least one citation** with:
   - `source`: the source id from the table;
   - `snapshot`: that row's snapshot sha (64 hex characters);
   - `location`: where in the text, as precise as possible (article, section, paragraph, point);
   - `quote`: a **verbatim** excerpt of **at most 300 characters**, copied exactly from the snapshot
     file. Do not fix typos, translate, re-case, drop diacritics or punctuation, or join distant
     sentences. Only line breaks and repeated spaces may differ. The checker searches for the
     quote in the snapshot and rejects the run if it is not there.
3. If the snapshots do not answer the question, set `status: not_found` and fill `searched` with
   what you looked for and where (sources, sections, search terms). **Never guess.**
4. Prefer **tier 1** (law, gazette) and **tier 2** (tax authority guidance). Tier 3–4 sources may
   support an answer but must never be its only basis.
5. `value` is the **human-readable answer**: one or two plain sentences stating the rule (put
   nuances in `notes`). The typed data the tax engine reads go into `fields` (rule 6), with the
   same conventions:
   - `decimal`: a quoted string, e.g. `"0.23"` for 23 % (never a bare number, never a percent sign);
   - `date`: ISO `YYYY-MM-DD`;
   - `boolean`: `true` or `false`;
   - `enum`: one of the question's `allowed_values` when it has them (e.g. Q01: `vat`), otherwise
     the shortest standard code (e.g. Q05: an ISO 4217 currency code such as `PLN`);
   - `list`: a YAML list of short strings;
   - `text`: one or two plain sentences that state the rule; put nuances in `notes`.
6. **Fill the machine-readable `fields`** of every answered question, as listed under `fields` in
   `questions.yaml` (key, type, allowed values). Every key must be present:
   - a value of the field's type: `decimal` as a quoted string (`"0.23"`), `integer` as a whole
     number, `date` as `YYYY-MM-DD`, `duration` as ISO 8601 (`P1M`, `P10Y`), `enum` as one of the
     listed values, `enum_list` / `country_list` as YAML lists, `text` as plain sentences;
   - **`other`** for an enum when the law does not fit any listed choice (a person will look);
   - **`null`** when the snapshots do not give enough basis for that field, with the reason in
     `null_reasons.<key>`. Never fill a field from memory or by assumption.

   - **`table`** fields: a YAML list of rows; each row is a mapping with **every** column listed
     under `columns` (a value of the column's type, `other` for an enum column, or `null` when the
     law does not say). One row per distinct case the law treats differently; the order of rows does
     not matter. An empty list means the law has no case at all (cite where it says so).
   - Fields marked `since: 3` are new in this prompt (extract-v3) and must be filled like the others.
     For Q27: `fx_date_anchor` is the day that anchors the exchange rate when the invoice is issued
     before the tax point (`tax_point`, `invoice_date_if_earlier`, or `other`);
     `income_tax_method_allowed` says whether the seller may convert with the income-tax method
     instead; `election_min_months` is the minimum time an election of another rate source binds
     (whole months; `null` with a reason when the law sets none).

   The free-text `value` stays the human-readable answer; the fields are what the tax engine reads.

7. Write the result as **one run file** (format below) at the path given above. **Do not open or
   read any other run file for the same jurisdiction**, and do not look at earlier answers: the two
   extractions must stay independent.

## Run file format

```yaml
jurisdiction: PL
run_id: pl-2026-11-17-a # <jurisdiction>-<date>-<a|b>
extractor: claude-code-session # or api:<model>
prompt_version: extract-v3
pack_id: <from this pack>
started_at: "2026-11-17T15:00:00Z"
answers:
  - question: Q02
    status: answered # answered | not_found
    value: "0.23"
    citations:
      - source: pl-vat-act
        snapshot: <sha from the table>
        location: "Art. 146ef ust. 1 pkt 1"
        quote: "…exact text from the snapshot…"
    fields:
      standard_rate: "0.23"
    notes: "Optional context: exceptions, transitional rules."
  - question: Q29
    status: answered
    value: "Invoice amounts are rounded to full grosz, half up."
    citations: […]
    fields:
      rounding_scope: null
      rounding_mode: half_up
      rounding_scale: 2
    null_reasons:
      rounding_scope: "The act does not say whether to round per line or per invoice total."
  - question: Q19
    status: not_found
    searched: "pl-vat-act: art. 2, 8, 28b, 106a; terms: platforma, pośrednik, operator płatności"
```

Answer **every** question in `questions.yaml`, each exactly once (either `answered` or
`not_found`). Then run `pnpm knowledge:verify-run <run file>` and fix every error it reports.
