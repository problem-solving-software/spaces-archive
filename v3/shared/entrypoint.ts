import type { DiagnosticResult } from "./diagnostic.ts";

export function finishDiagnostic(result: DiagnosticResult): void {
  if (result.stdout !== "") {
    console.log(result.stdout.trimEnd());
  }
  if (result.stderr !== "") {
    console.error(result.stderr.trimEnd());
  }
  process.exitCode = result.exitCode;
}
