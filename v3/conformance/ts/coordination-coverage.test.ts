import { describe, expect, test } from "bun:test";
import { coordinationCoverage } from "./coordination-coverage.ts";
import { scopedCoordinationCases } from "./scoped-coordination-conformance.ts";

function range(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
}

describe("Mission S coordination checklist inventory", () => {
  test("maps every scoped spec 04/06/08/10 checklist ID to an executable case", () => {
    const expected = [
      "04-D9",
      "04-D10",
      "04-D11",
      ...range("06-C", 18),
      ...range("08-W", 20),
      ...range("10-U", 17),
    ];
    expect(coordinationCoverage.map((row) => row.checklistId).sort())
      .toEqual(expected.sort());
    expect(new Set(coordinationCoverage.map((row) => row.checklistId)).size)
      .toBe(coordinationCoverage.length);
    const scopedIds = coordinationCoverage
      .filter((row) => !["04-D10", "04-D11"].includes(row.checklistId))
      .map((row) => row.checklistId)
      .sort();
    expect(scopedCoordinationCases.map((item) => item.checklistId).sort())
      .toEqual(scopedIds);
    const expectedFakePasses = new Set([
      "04-D10", "04-D11",
      "06-C7", "10-U14",
    ]);
    const expectedRealPasses = new Set([
      "04-D10", "04-D11", "06-C7", "10-U14",
    ]);
    for (const row of coordinationCoverage) {
      expect(row.caseRef.length, row.checklistId).toBeGreaterThan(0);
      expect(row.fake, row.checklistId)
        .toBe(expectedFakePasses.has(row.checklistId) ? "pass" : "finding");
      expect(row.real, row.checklistId)
        .toBe(expectedRealPasses.has(row.checklistId) ? "pass" : "finding");
      expect(row.note.length, row.checklistId).toBeGreaterThan(0);
      if (row.fake === "finding") expect(row.note).toStartWith("FINDING:");
    }
  });

  test("has no unexecuted endpoint gaps", () => {
    expect(coordinationCoverage.filter((row) => row.real === "gap")).toEqual([]);
    expect(coordinationCoverage.every((row) =>
      row.real === "pass" || row.real === "finding"
    )).toBe(true);
  });
});
