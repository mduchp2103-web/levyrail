/**
 * pnpm --filter @levyrail/taxid taxid:check <VAT NUMBER> --requester <SELLER VAT NUMBER>
 *
 * Checks one EU VAT number against VIES and prints the result. It does not touch the
 * database. Exit code: 0 valid, 1 invalid, 2 not checkable (bad format, not supported, bad
 * arguments), 3 VIES unavailable.
 */
import { parseVatNumber } from "./formats.js";
import { interpretViesReply, httpViesClient } from "./vies.js";

const args = process.argv.slice(2).filter((a) => a !== "--");
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const subjectInput = args.find(
  (a, i) => !a.startsWith("--") && !(args[i - 1]?.startsWith("--") ?? false),
);

async function main(): Promise<number> {
  const requesterInput = flag("requester");
  if (subjectInput === undefined || requesterInput === undefined) {
    console.error("Usage: taxid:check <VAT NUMBER> --requester <SELLER VAT NUMBER>");
    return 2;
  }
  const subject = parseVatNumber(subjectInput);
  if (subject.kind === "invalid_format") {
    console.log(`invalid_format: ${subject.reason}. VIES was not called.`);
    return 2;
  }
  if (subject.kind === "not_supported") {
    console.log(
      `not_supported: ${subject.prefix} numbers are not checked in VIES here. VIES was not called.`,
    );
    return 2;
  }
  const requester = parseVatNumber(requesterInput);
  if (requester.kind !== "eu") {
    console.error(`The requester must be a well-formed EU VAT number: ${requesterInput}`);
    return 2;
  }

  let result;
  try {
    result = interpretViesReply(
      await httpViesClient().check({
        countryCode: subject.prefix,
        vatNumber: subject.national,
        requesterCountryCode: requester.prefix,
        requesterVatNumber: requester.national,
      }),
    );
  } catch (err) {
    console.log(`unavailable: network error: ${err instanceof Error ? err.message : String(err)}`);
    return 3;
  }

  switch (result.outcome) {
    case "valid":
    case "invalid":
      console.log(
        [
          `${result.outcome}: ${subject.vatNumber}`,
          `  requester:        ${requester.vatNumber}`,
          `  consultation ref: ${result.consultationRef ?? "(none)"}`,
          `  checked (VIES):   ${result.raw.requestDate ?? "(not given)"}`,
          `  name:             ${result.traderName ?? "(not given)"}`,
          `  address:          ${result.traderAddress?.replace(/\n/g, ", ") ?? "(not given)"}`,
        ].join("\n"),
      );
      return result.outcome === "valid" ? 0 : 1;
    case "unavailable":
      console.log(`unavailable: ${result.reason}`);
      return 3;
    case "invalid_input":
      console.log("invalid_format: VIES rejected the number as malformed (INVALID_INPUT)");
      return 2;
    case "requester_rejected":
      console.error(`VIES rejected the requester ${requester.vatNumber} (INVALID_REQUESTER_INFO)`);
      return 2;
  }
}

process.exitCode = await main();
