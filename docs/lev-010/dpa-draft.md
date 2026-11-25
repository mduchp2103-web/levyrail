DRAFT – not legal advice – requires review by the founder and a qualified lawyer before publication.

# Data processing agreement draft

[LEGAL ENTITY], [ADDRESS] is the processor for customer-controlled processing. The customer is the controller or a processor authorized to act for the underlying controller. Signatories, contacts, the instruction channel and contract priority are TBD.

## Article 28(3) — Subject matter, duration, nature and purpose

Levyrail processes customer data to authenticate scoped calls, maintain WordPress drafts, record approvals, execute and verify authorized publications, and meter usage as features become available. Processing lasts for the term of the beta or subsequent service agreement and the agreed return or deletion period. That period is TBD.

Customer processing can cover customer staff, approvers, users and operators of connected sites and people mentioned in content. It can include tenant and user identifiers, site and credential information, content and generation instructions, action and receipt evidence, usage metadata and operational copies. The [data inventory](data-inventory.md) identifies these records and the planned features. The customer determines the purposes, supplies lawful instructions, controls access to its sites and may require assistance and evidence under this agreement. Treatment of special-category data is TBD.

## Article 28(3)(a)–(c) — Instructions, confidentiality and security

Levyrail shall act on documented customer instructions, including for transfers, unless applicable law requires processing. In that case it shall notify the customer before processing where the law permits. Levyrail shall restrict authorized personnel to those who need access and bind them to confidentiality.

Documented technical measures are PostgreSQL row-level security and same-tenant references, organization and scope taken from the authentication credential, immutable approval snapshots and append-only events (ADR-001 and migration 0013). Planned (LEV-003) WordPress transport and verification use HTTPS, host checks, restricted addresses and limited verification evidence. Encrypted server-side WordPress credential storage is planned (LEV-007). Monitoring, a kill switch and backup restore testing are planned (LEV-009). Encryption and key destruction for customer deletion are planned (LEV-010). Implemented deployment controls, provider evidence and operational access procedures are TBD.

## Article 28(2), (3)(d) and (4) — Sub-processors

Proposed agreement: the customer provides general written authorization for approved sub-processors, receives prior notice of intended changes and has an opportunity to object. Notice and objection periods are TBD. Levyrail shall impose equivalent data-protection obligations by contract and remain responsible to the customer for each approved sub-processor's performance. Selection of a customer WordPress destination is a customer instruction. Confirm the contractual role of any separate provider used for that destination.

| Provider                    | Processing                                                   | Status, location and transfers                                                                                   |
| --------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Anthropic                   | Model input, generated output and request and usage metadata | Selected for planned (LEV-004). Contracting entity, locations, provider retention and transfer safeguards [TBD]. |
| [TBD] — application hosting | Host the API and worker for customer workflows               | Provider, region, operational access and transfer safeguards [TBD].                                              |
| [TBD] — managed PostgreSQL  | Store customer records and support agreed backup operations  | Provider, region, backups and transfer safeguards [TBD]. Backup and restore testing planned (LEV-009).           |

## Article 28(3)(e)–(f) — Rights requests, security and breach assistance

Taking account of the processing and information available, Levyrail shall assist the customer with rights requests and its obligations on security, breach notifications, impact assessments and prior consultation. Levyrail shall notify the customer **without undue delay** after becoming aware of a personal data breach affecting customer data. It shall share available facts about affected data and people, likely consequences, measures taken or proposed and an incident contact, with updates as more becomes known. Incident contacts and the secure notice channel are TBD.

## Article 28(3)(g) — Return and deletion

At the end of services, Levyrail shall return or delete customer personal data at the customer's choice and delete remaining copies unless applicable law requires storage. Return format, delivery and confirmation timing, provider deletion and backup expiry are TBD. Customer deletion and key destruction where needed for append-only ledgers are planned (LEV-010). See the retention and deletion key in the [inventory](data-inventory.md). The customer manages its copies and revokes credentials at WordPress.

## Article 28(3)(h) — Evidence, audits and unlawful instructions

Levyrail shall provide information needed to demonstrate performance of these obligations and allow and contribute to audits or inspections by the customer or a mandated auditor. Audit procedure and secure evidence access are TBD. Levyrail shall immediately inform the customer if it considers an instruction to infringe applicable EU or Member State data-protection law.

[GDPR Article 28](https://eur-lex.europa.eu/eli/reg/2016/679/oj)
