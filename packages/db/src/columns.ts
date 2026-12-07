import { sql } from "drizzle-orm";
import { type AnyPgColumn, check, customType, timestamp, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "@levyrail/contracts";

const INTEGER_NUMERIC = /^(-?\d+)(?:\.0+)?$/;

/** Parses a Postgres numeric text value that must be an integer. Never goes through `number`. */
export function numericToBigint(value: string): bigint {
  const m = INTEGER_NUMERIC.exec(value);
  if (m?.[1] === undefined) throw new RangeError(`Not an integer numeric: ${value}`);
  return BigInt(m[1]);
}

/**
 * Integer money column: Postgres `numeric` (unbounded) <-> TS `bigint`, always via strings.
 * Pair with `integerCheck` so the database rejects fractional values.
 */
export const bigNumeric = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric",
  toDriver: (value) => value.toString(),
  fromDriver: (value) => numericToBigint(value),
});

/**
 * An amount of a token in its atomic unit (ADR-009 §2.2): `numeric(78,0)` <-> TS `bigint`, always
 * via strings. NOT money in the sense of hard rule 1: never a cost and never through
 * `packages/money`. Pair with a `>= 0` check.
 */
export const atomicNumeric = customType<{ data: bigint; driverData: string }>({
  dataType: () => "numeric(78,0)",
  toDriver: (value) => value.toString(),
  fromDriver: (value) => numericToBigint(value),
});

export const pk = () => uuid("id").primaryKey().$defaultFn(uuidv7);

export const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const createdAt = () => tstz("created_at").notNull().defaultNow();

export const recordedAt = () => tstz("recorded_at").notNull().defaultNow();

export const integerCheck = (table: string, col: AnyPgColumn, name: string) =>
  check(`${table}_${name}_integer`, sql`${col} = trunc(${col})`);

/** Checks for a rational stored as `<name>_num` / `<name>_den`. */
export const rationalChecks = (table: string, name: string, num: AnyPgColumn, den: AnyPgColumn) => [
  integerCheck(table, num, `${name}_num`),
  integerCheck(table, den, `${name}_den`),
  check(`${table}_${name}_den_positive`, sql`${den} > 0`),
];

export const hexSha256Check = (
  table: string,
  col: AnyPgColumn,
  name: string,
): ReturnType<typeof check> => check(`${table}_${name}_sha256`, sql`${col} ~ '^[0-9a-f]{64}$'`);
