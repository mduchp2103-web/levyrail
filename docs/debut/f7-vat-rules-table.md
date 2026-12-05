# F7 VAT: the rules table for 27 EU countries (draft for C1, C4 and Codex)

Status: **draft, 5 Dec 2026** (C2, at the founder's request #278 7446024805). Companion of
`docs/debut/f7-vat-spec.md`. Not tax advice and no claim of tax compliance (hard rule 10).
Machine-readable copy of the rates: `docs/debut/f7-vat-rates-tedb-2026-12-05.json`.

## 1. Where the rates come from, and how to re-check them

**Source (EU, official, one for all 27 rows):** the Commission's Taxes in Europe Database
(TEDB) web service `retrieveVatRates`, WSDL
`https://ec.europa.eu/taxation_customs/tedb/ws/VatRetrievalService.wsdl`, endpoint
`https://ec.europa.eu/taxation_customs/tedb/ws/`. The Commission's page
`https://taxation-customs.ec.europa.eu/taxation/vat/vat-directive/vat-rates_en` says that the VAT
rates applied in each Member State "can be consulted in TEDB" and that "the information contained in
TEDB is provided by Member States themselves" (read on 5 Dec 2026). So a row is the Member
State's own statement, published by the Commission; the national tax authority's page is a second
source and is the next step (§4).

**The call (5 Dec 2026, 21:5xZ):** SOAP `retrieveVatRatesReqMsg` with the 27 `isoCode` values
(`EL` for Greece) and `situationOn` = 2026-12-05. The response was 1 566 283 bytes; its SHA-256 is
`58e8e051b69b69b67bf9e8108d39cad7d87c65c782b421abb482ea0720715e34` (recorded in the JSON file, so
a later run can show whether TEDB changed). Anyone can repeat the call: Codex's cross-check (founder,
#278 7446024805 (b)) starts from it. The standard rate is the `STANDARD` result whose rate type is `DEFAULT`
and that carries no territory comment (TEDB returns two such rows for Germany, one marked "Import",
and for Spain a "Canary Islands" row; the JSON file keeps the mainland row and sets the other apart;
the keys are VIES prefixes, so Greece is `EL` and the ISO code `GR` is a field); "TEDB date" is the `situationOn` the service printed for that result (the date of the
situation the entry describes, not a promise that nothing changed since).

## 2. The legal rules that are the same in all 27 rows

All from the pinned snapshot of Directive 2006/112/EC (`knowledge/snapshots/eu-vat-directive`,
consolidated 14.04.2025) and Implementing Regulation 282/2011
(`knowledge/snapshots/eu-vat-implementing-regulation`); the rows below only add the rate.

| Case                                                                      | Rule                                                                                                                                                                                                                                                                                                                                                                                                     | Provision                                    |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| B2B, services to a taxable person                                         | Place of supply is where the customer has established his business (or the fixed establishment that receives the service).                                                                                                                                                                                                                                                                               | Directive Art. 44                            |
| B2B, supplier not established in the customer's Member State              | The customer pays the VAT (reverse charge).                                                                                                                                                                                                                                                                                                                                                              | Directive Art. 196                           |
| B2C, **only** telecoms, broadcasting and electronically supplied services | Place of supply is where the **customer** is established, has his permanent address or usually resides.                                                                                                                                                                                                                                                                                                  | Directive Art. 58(1)(c)                      |
| B2C, small supplier                                                       | Art. 58 does **not** apply, and the supplier's own Member State taxes, while the supplier is established in one Member State only and the total of B2C supplies to other Member States is at most EUR 10 000 (or the national-currency equivalent) in the current and the previous calendar year. The Member State must let the supplier opt out of this; the option covers at least two calendar years. | Directive Art. 59c(1)-(3), (5)               |
| B2C, evidence of the customer's location                                  | Billing address, IP address or geolocation, bank location, mobile country code, other commercially relevant information (an open list).                                                                                                                                                                                                                                                                  | Regulation 282/2011 Art. 24b, 24f            |
| Reduced rates                                                             | Each Member State sets its own, within the Directive's categories; the Directive does not give a reduced rate to a SaaS or API service.                                                                                                                                                                                                                                                                  | Directive Art. 97-98 (Commission page above) |

The place of the **supplier's** establishment is an input, not a constant (founder's decisions on
Poland: `docs/decisions/2026-11-19-ba-lan-va-obligation.md`; the debut default is the founder's to
confirm, spec §8 point 5). A supplier established outside the EU has no Art. 59c threshold (point (a)).

## 3. The table

Rate = the standard rate of the Member State's mainland territory. "LOAN_LIBRARIES (TEDB)" is the rate TEDB lists under that category (books, newspapers
and periodicals, on loan by libraries or supplied, in some States also electronically; each State's
own comment says which). It is **information only and incomplete**: TEDB also has categories BOOKS,
NEWSPAPERS, PERIODICALS and BROADCASTING_SERVICES that cover electronic supply in some States (for
example Finland, Poland, Malta, Cyprus, Slovakia), and a "none listed" here does not mean "no
reduced rate". It is shown so the receipt can point at the question; Levyrail's own service never
gets it (Art. 98(3)), and any reduced-rate case is `needs_review`. "VIES" is the prefix a VAT number carries in VIES (`docs/decisions/2026-11-17-vies.md`, point 4:
Greece is `EL` in VIES and `GR` in ISO). Rows are in alphabetical order of the English name.

| Country     | ISO | VIES | Standard rate | TEDB date  | LOAN_LIBRARIES (TEDB)                           | TEDB comment on the standard rate, or note                        |
| ----------- | --- | ---- | ------------- | ---------- | ----------------------------------------------- | ----------------------------------------------------------------- |
| Austria     | AT  | AT   | 20%           | 2026-07-01 | 10% reduced                                     | —                                                                 |
| Belgium     | BE  | BE   | 21%           | 2026-07-01 | 0% exempt (0, with right to deduct); 6% reduced | Article 1, paragraph 1, of the Royal Decree n° 20 of 20 July 1970 |
| Bulgaria    | BG  | BG   | 20%           | 2026-07-01 | 9% reduced                                      | —                                                                 |
| Croatia     | HR  | HR   | 25%           | 2026-07-01 | 5% reduced                                      | —                                                                 |
| Cyprus      | CY  | CY   | 19%           | 2026-01-01 | none listed                                     | —                                                                 |
| Czechia     | CZ  | CZ   | 21%           | 2026-07-01 | 0% exempt (0, with right to deduct)             | Art. 47 of the VAT Act.                                           |
| Denmark     | DK  | DK   | 25%           | 2026-07-01 | none listed                                     | —                                                                 |
| Estonia     | EE  | EE   | 24%           | 2026-07-01 | 9% reduced                                      | —                                                                 |
| Finland     | FI  | FI   | 25.5%         | 2026-07-01 | 13.5% reduced                                   | —                                                                 |
| France      | FR  | FR   | 20%           | 2026-07-01 | 5.5% reduced                                    | Article 278 of the General Tax Code                               |
| Germany     | DE  | DE   | 19%           | 2026-07-01 | 7% reduced                                      | —                                                                 |
| Greece      | GR  | EL   | 24%           | 2026-01-01 | 6% reduced                                      | —                                                                 |
| Hungary     | HU  | HU   | 27%           | 2026-07-01 | 5% reduced                                      | —                                                                 |
| Ireland     | IE  | IE   | 23%           | 2026-07-01 | 0% exempt (0, with right to deduct); 9% reduced | history only (2020-21 temporary 21%)                              |
| Italy       | IT  | IT   | 22%           | 2026-07-01 | 4% super-reduced                                | —                                                                 |
| Latvia      | LV  | LV   | 21%           | 2026-07-01 | 5% reduced                                      | Section 41, Paragraph 1, Clause 1 of the Law                      |
| Lithuania   | LT  | LT   | 21%           | 2026-07-01 | 5% reduced                                      | —                                                                 |
| Luxembourg  | LU  | LU   | 17%           | 2026-07-01 | 3% super-reduced                                | Art. 39(3) of VAT law                                             |
| Malta       | MT  | MT   | 18%           | 2026-07-01 | 5% reduced                                      | —                                                                 |
| Netherlands | NL  | NL   | 21%           | 2026-07-01 | 9% reduced                                      | —                                                                 |
| Poland      | PL  | PL   | 23%           | 2026-07-01 | 8% reduced; 5% reduced                          | —                                                                 |
| Portugal    | PT  | PT   | 23%           | 2026-01-01 | 6% reduced                                      | —                                                                 |
| Romania     | RO  | RO   | 21%           | 2026-07-01 | 11% reduced                                     | —                                                                 |
| Slovakia    | SK  | SK   | 23%           | 2026-07-01 | none listed                                     | —                                                                 |
| Slovenia    | SI  | SI   | 22%           | 2026-07-01 | 5% reduced                                      | —                                                                 |
| Spain       | ES  | ES   | 21%           | 2026-07-01 | none listed                                     | Canary Islands: 7% in TEDB, outside the EU VAT area: not used.    |
| Sweden      | SE  | SE   | 25%           | 2026-07-01 | 6% reduced                                      | —                                                                 |

Every row's B2B and B2C **place of supply** is the rule of §2: B2B the customer's Member State,
B2C the customer's Member State (above the threshold of Art. 59c) or the supplier's Member State
(at or below it). No Member State row departs from it in the sources read; a national departure
that the national source shows is a note in the row and a `needs_review` for the case it touches.

## 4. What is not in this table yet (open, not guessed)

1. **The national tax authority's own page for each row.** The environment's network allows only the
   EU hosts so far (`taxation-customs.ec.europa.eu`, `ec.europa.eu`, `eur-lex.europa.eu`,
   `op.europa.eu`), and `knowledge/official-domains.yaml` has no entry for BG, CY, CZ, EL, LT, LU,
   PT, SK ("do not add domains without approval"). Needs from the founder: approval of those
   domains and of the hosts for the fetch. Until then the second source is the pinned Directive and
   the EU's own TEDB, and Codex compares the JSON file against a fresh TEDB call.
2. **Special territories and regions.** The Directive does not apply to the territories of
   Art. 6: Mount Athos, the Canary Islands, the French territories of Art. 349 and 355(1) TFEU, the
   Åland Islands, the Channel Islands, Campione d'Italia, the Italian waters of Lake Lugano,
   Heligoland, Büsingen, Ceuta, Melilla and Livigno; Monaco is treated as France and the Isle of Man and
   the UK Sovereign Base Areas as the UK and Cyprus (Art. 7) (pinned snapshot). TEDB lists a 7%
   "Canary Islands" entry for Spain; the table uses 21% for mainland Spain. Madeira and the Azores
   (PT) are not in the table either. A customer's country code alone cannot tell a territory, so
   the spec asks the agent for a territory fact (spec §2) and gives `needs_review` when it is not
   `mainland`; the table never supplies a rate for a territory.
3. **Reduced rates for the customer's own supply.** The table has the standard rate only for
   Levyrail's own service. The LOAN_LIBRARIES column is information for the case where an agent action
   buys an e-publication; the spec treats any reduced-rate case as `needs_review` in level 1.
4. **Update rule.** Rates change (for example Finland moved to 25.5% in 2024). The JSON file is a
   dated snapshot; a rate is used only with its snapshot date, and the receipt names it. How a newer
   snapshot replaces an older one is spec §5.
5. **Per-country tests (founder (c)):** one case per country, standard rate, B2C above the threshold,
   from the JSON file; see spec §7.
