# Runbook: accounts without a holder (ADR-017 §2.5)

`organizations.holder_person_id` names the person who holds an account. The migration fills it, and
each sign-in that makes an account sets it. It stays null when the migration could not tell (several
people, none, or an erased one), and in one race: a first sign-in that was in flight while the
migration ran can finish with the old function body.

Do this once, after the deploy that carries the migration, as the owner of the tables. No runtime
role may call the command.

## 1. List them

Read only. Each row is an account with no holder and exactly one live owner in its clients: the
person to name.

```sql
select a.id as account_id, min(p.id::text)::uuid as person_id
  from organizations a
  join organizations c on c.parent_org_id = a.id and c.kind = 'seller'
  join users u on u.org_id = c.id and u.role = 'owner'
  join people p on p.id = u.person_id and p.deleted_at is null
 where a.kind = 'platform' and a.holder_person_id is null
 group by a.id
having count(distinct p.id) = 1
 order by a.id;
```

No row: nothing to do.

## 2. Name the holder

One statement, and so one transaction, per row. Never several accounts in one transaction.

```sql
select set_account_holder('<account_id>'::uuid, '<person_id>'::uuid);
```

- `the person is not an active owner in a client of this account`: something changed since step 1.
  Run step 1 again.
- `no such account org`: the first id is not an account.

## 3. Check

Run step 1 again: no row.

An account with several owners is not listed. Its holder is a decision of the account's people, not
something to guess here.
