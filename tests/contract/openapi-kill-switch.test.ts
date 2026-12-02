// LEV-012 A6 (#527): the kill switch routes run, and a switch that was never set and is switched
// off stores nothing, which the answer says with 200 and the body of a record (spec §4.6).
import { describe, expect, it } from "vitest";
import { loadDoc, operations } from "./doc.js";

const doc = loadDoc();
const ops = operations(doc, { legacy: false });
const byId = (id: string) => ops.find((o) => o.op.operationId === id);
type Obj = Record<string, unknown>;

describe("the kill switch in the document", () => {
  it("is implemented, both operations", () => {
    for (const id of ["getKillSwitch", "setKillSwitch"])
      expect((byId(id)?.op as Obj)["x-levyrail-status"], id).toBe("implemented");
  });

  it("answers 201 for a stored row and 200 for nothing stored, with the same record", () => {
    const responses = byId("setKillSwitch")?.op.responses as Record<string, Obj>;
    const schema = (status: string) =>
      (responses[status]?.content as Obj | undefined)?.["application/json"];
    expect(schema("201")).toBeDefined();
    expect(schema("200")).toEqual(schema("201"));
    expect(String(responses["200"]?.description)).toContain("Nothing stored");
  });
});
