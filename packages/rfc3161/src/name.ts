import type * as pkijs from "pkijs";

const MAX_TSA_LENGTH = 256;
/** The short names of RFC 4514 §3; any other type is written as its dotted OID. */
const NAME_TYPES: Readonly<Record<string, string>> = {
  "2.5.4.3": "CN",
  "2.5.4.6": "C",
  "2.5.4.7": "L",
  "2.5.4.8": "ST",
  "2.5.4.9": "STREET",
  "2.5.4.10": "O",
  "2.5.4.11": "OU",
  "0.9.2342.19200300.100.1.1": "UID",
  "0.9.2342.19200300.100.1.25": "DC",
};
const SPECIAL = new Set([",", "+", '"', "\\", "<", ">", ";"]);

const hex = (byte: number): string => `\\${byte.toString(16).toUpperCase().padStart(2, "0")}`;

/** One attribute value as RFC 4514 §2.4 writes it, with every character outside printable ASCII as `\XX` per UTF-8 byte. */
function valueText(value: string): string {
  let out = "";
  Array.from(value).forEach((character, index, all) => {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code > 0x7e) {
      for (const byte of Buffer.from(character, "utf8")) out += hex(byte);
    } else if (
      SPECIAL.has(character) ||
      (index === 0 && (character === " " || character === "#")) ||
      (index === all.length - 1 && character === " ")
    ) {
      out += `\\${character}`;
    } else {
      out += character;
    }
  });
  return out;
}

/**
 * The subject of the signer certificate as an RFC 4514 string (most specific name first, as ADR-035 §3.4
 * shows), printable ASCII only. `undefined` when it is empty or longer than 256 characters: such a
 * name is not recorded.
 */
export function subjectText(name: pkijs.RelativeDistinguishedNames): string | undefined {
  const parts = [...name.typesAndValues].reverse().map((entry) => {
    const type = NAME_TYPES[entry.type] ?? entry.type;
    const value: unknown = entry.value.valueBlock.value;
    return `${type}=${typeof value === "string" ? valueText(value) : `#${Buffer.from(entry.value.valueBeforeDecodeView).toString("hex")}`}`;
  });
  const text = parts.join(", ");
  return text.length === 0 || text.length > MAX_TSA_LENGTH ? undefined : text;
}
