# Extraction pack pl-2026-11-17-2

- Jurisdiction: **PL** (tax type `vat`)
- Prompt version: `extract-v2` (pack_id and prompt_version go into the run file)
- Questions: `packs/PL/pl-2026-11-17-2/questions.yaml` (42)
- Write the run file to: `knowledge/runs/PL/pl-<YYYY-MM-DD>-<a|b>.yaml`
- Check it with: `pnpm knowledge:verify-run <run file>`

## Pinned snapshots you may cite

| source | tier | kind | snapshot sha | file | chars |
| --- | ---: | --- | --- | --- | ---: |
| eu-vat-directive | 1 | law | `f632b4b270c8e15e65a9183098deff6562b97af79b696abfcd43322bbfe9fd30` | `knowledge/snapshots/eu-vat-directive/f632b4b270c8e15e65a9183098deff6562b97af79b696abfcd43322bbfe9fd30.txt` | 430442 |
| eu-vat-implementing-regulation | 1 | law | `4e7be8d92dce845b1d0d7ee4ebf0210e19c3d2d50f3f2163255133a16290f47e` | `knowledge/snapshots/eu-vat-implementing-regulation/4e7be8d92dce845b1d0d7ee4ebf0210e19c3d2d50f3f2163255133a16290f47e.txt` | 117109 |
| eu-oss-explanatory-notes | 2 | guidance | `3c824ad7016ff2f7fc6eaab78d65e900cc660c0213dfdd88ca9ae95333c813e3` | `knowledge/snapshots/eu-oss-explanatory-notes/3c824ad7016ff2f7fc6eaab78d65e900cc660c0213dfdd88ca9ae95333c813e3.txt` | 269490 |
| eu-admin-cooperation-regulation | 1 | law | `5c02704cf12a4b8e89802f9d0e06328e776d91bcc5122f8c2b458ee25e25a4df` | `knowledge/snapshots/eu-admin-cooperation-regulation/5c02704cf12a4b8e89802f9d0e06328e776d91bcc5122f8c2b458ee25e25a4df.txt` | 100045 |
| pl-vat-act | 1 | law | `2d247ec9e735a84afd80d4dd2a8bd1f670ed49629c8b43b2bb1259d24f5bb467` | `knowledge/snapshots/pl-vat-act/2d247ec9e735a84afd80d4dd2a8bd1f670ed49629c8b43b2bb1259d24f5bb467.txt` | 891215 |
| pl-biznes-vat-eu-consumers | 2 | guidance | `ee49e0f569c638796a6a73fd15fa311fce4d46a5d296b3878317393698b4d59d` | `knowledge/snapshots/pl-biznes-vat-eu-consumers/ee49e0f569c638796a6a73fd15fa311fce4d46a5d296b3878317393698b4d59d.txt` | 17165 |
| pl-biznes-vat-services | 2 | guidance | `e1adf7a6e43da9473868fa9419a3ea6babff83050ed44aaaeaf87b5e470ba34c` | `knowledge/snapshots/pl-biznes-vat-services/e1adf7a6e43da9473868fa9419a3ea6babff83050ed44aaaeaf87b5e470ba34c.txt` | 16345 |
| pl-ksef | 2 | einvoice_spec | `159c4e91b5ee3ffe0e7749d23779738fcd3b8bf160b8075ad150cc3c2addb40f` | `knowledge/snapshots/pl-ksef/159c4e91b5ee3ffe0e7749d23779738fcd3b8bf160b8075ad150cc3c2addb40f.txt` | 2792 |

---

<!-- prompt_version: extract-v2 -->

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

   The free-text `value` stays the human-readable answer; the fields are what the tax engine reads.

7. Write the result as **one run file** (format below) at the path given above. **Do not open or
   read any other run file for the same jurisdiction**, and do not look at earlier answers: the two
   extractions must stay independent.

## Run file format

```yaml
jurisdiction: PL
run_id: pl-2026-11-17-a # <jurisdiction>-<date>-<a|b>
extractor: claude-code-session # or api:<model>
prompt_version: extract-v2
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
