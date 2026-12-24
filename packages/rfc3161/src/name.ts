import * as asn1js from "asn1js";

const MAX_TSA_LENGTH = 256;
/** The short names of RFC 4514 §3; any other type is written as its dotted OID with the value as `#` and hex (§2.4). */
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
/** Types whose value RFC 4514 §2.4 writes as a string. */
const STRING_TAGS = new Set([12, 18, 19, 20, 22, 26, 28, 30]);
const hex = (byte: number): string => `\\${byte.toString(16).toUpperCase().padStart(2, "0")}`;

/** One attribute value as RFC 4514 §2.4 writes it, with every character outside printable ASCII as `\XX` per UTF-8 byte. */
function valueText(value: string): string {
  let out = "";
  const characters = Array.from(value);
  characters.forEach((character, index) => {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code > 0x7e) {
      for (const byte of Buffer.from(character, "utf8")) out += hex(byte);
    } else if (
      SPECIAL.has(character) ||
      (index === 0 && (character === " " || character === "#")) ||
      (index === characters.length - 1 && character === " ")
    ) {
      out += `\\${character}`;
    } else {
      out += character;
    }
  });
  return out;
}

/** `type=value` of one `AttributeTypeAndValue`, or `undefined` when it is not one. */
function attributeText(block: asn1js.BaseBlock): string | undefined {
  if (!(block instanceof asn1js.Sequence) || block.valueBlock.value.length !== 2) return undefined;
  const [type, value] = block.valueBlock.value;
  if (!(type instanceof asn1js.ObjectIdentifier) || value === undefined) return undefined;
  const oid = type.valueBlock.toString();
  const short = NAME_TYPES[oid];
  const text: unknown = (value.valueBlock as { value?: unknown }).value;
  if (short !== undefined && STRING_TAGS.has(value.idBlock.tagNumber) && typeof text === "string") {
    return `${short}=${valueText(text)}`;
  }
  return `${short ?? oid}=#${Buffer.from(value.valueBeforeDecodeView).toString("hex")}`;
}

/**
 * The subject of a certificate (DER) as an RFC 4514 string: the RDNs most specific first, as ADR-035 §3.4
 * shows, the attributes of one multi-valued RDN joined with `+`, printable ASCII only. `undefined` when
 * the certificate cannot be read, the subject is empty, or the text is longer than 256 characters:
 * such a name is not recorded.
 */
export function subjectText(certificate: Uint8Array): string | undefined {
  const parsed = asn1js.fromBER(Uint8Array.from(certificate).buffer);
  const tbs =
    parsed.result instanceof asn1js.Sequence ? parsed.result.valueBlock.value[0] : undefined;
  if (parsed.offset === -1 || !(tbs instanceof asn1js.Sequence)) return undefined;
  const fields = tbs.valueBlock.value;
  // [0] version is present in v2 and v3 certificates; then serial, signature, issuer, validity, subject
  const subject = fields[fields[0]?.idBlock.tagClass === 3 ? 5 : 4];
  if (!(subject instanceof asn1js.Sequence)) return undefined;
  const rdns: string[] = [];
  for (const rdn of [...subject.valueBlock.value].reverse()) {
    if (!(rdn instanceof asn1js.Set) || rdn.valueBlock.value.length === 0) return undefined;
    const attributes = rdn.valueBlock.value.map(attributeText);
    if (attributes.some((attribute) => attribute === undefined)) return undefined;
    rdns.push(attributes.join("+"));
  }
  const text = rdns.join(", ");
  return text.length === 0 || text.length > MAX_TSA_LENGTH ? undefined : text;
}
