# Runbook: accounts without a holder (ADR-017 §2.5)

`organizations.holder_person_id` names the person who holds an account. The migration fills it, and
each sign-in that makes an account sets it. It stays null when the migration could not tell (several
people, none, or an erased one), and in one race: a first sign-in that was in flight while the
migration ran can finish with the old function body.

Do this once, after the deploy that carries the migration, as the owner of the tables. No runtime
role may call the command.

Open the session with the parts of `MIGRATION_DATABASE_URL` that are not secret, and type the password
when `psql` asks for it. The address itself holds the password, so never paste it into a chat or a
command line.

```sh
PGHOST='<host>' PGPORT='<port>' PGUSER='<owner>' PGDATABASE='<database>' PGSSLMODE=require psql -X
```

## 1. List them

Read only. Each row is an account with no holder and exactly one live owner in its clients: the
person to name.

```sql
select a.id as account_id, min(p.id::text)::uuid as person_id,
       exists (select 1 from organizations h where h.holder_person_id = min(p.id::text)::uuid) as holds_another
  from organizations a
  join organizations c on c.parent_org_id = a.id and c.kind = 'seller'
  join users u on u.org_id = c.id and u.role = 'owner'
  join people p on p.id = u.person_id and p.deleted_at is null
 where a.kind = 'platform' and a.holder_person_id is null
 group by a.id
having count(distinct p.id) = 1
 order by a.id;
```

No row: no account can be named this way. Go on to step 3 all the same.

Stop and ask before naming a person who is in two rows, or whose `holds_another` is true: one person
is meant to hold one account (ADR-017a), and `set_account_holder` cannot take a holder back.

## 2. Name the holder

One statement, and so one transaction, per row. Never several accounts in one transaction.

**First read the holder the account has now.** The rows of step 1 have none. For any other account the
command may replace a holder, and the database keeps no record of the old one until #2310 is closed.

```sql
select holder_person_id from organizations where id = '<account_id>';
```

Then name the new one:

```sql
select set_account_holder('<account_id>'::uuid, '<person_id>'::uuid);
```

- `the person is not an active owner in a client of this account`: something changed since step 1.
  Run step 1 again.
- `no such account org`: the first id is not an account.

**Then record the run**, for production, in the private ops tracker: the account's id, the old and the
new holder's person id, the time and the reason. Ids only, no name and no e-mail address.

## 3. Check

Run step 1 again: no row, but for the ones you stopped at. Then list who is still without a holder,
read only:

```sql
select a.id as account_id, count(distinct p.id)::int as live_owners
  from organizations a
  left join organizations c on c.parent_org_id = a.id and c.kind = 'seller'
  left join users u on u.org_id = c.id and u.role = 'owner'
  left join people p on p.id = u.person_id and p.deleted_at is null
 where a.kind = 'platform' and a.holder_person_id is null
 group by a.id
 order by a.id;
```

These stay as they are, and nothing here guesses for them:

- one live owner: a row you stopped at in step 1, and it waits for the answer;
- several live owners: the holder is a decision of the account's people;
- none: there is nobody to name until the account has an active owner. An account
  erased before the migration stays here; one erased later keeps its holder and is not listed.
