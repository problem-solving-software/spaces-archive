import { runDiagnostic, type DiagnosticResult } from "../../shared/diagnostic.ts";

export function runHost(args: readonly string[]): DiagnosticResult {
  return runDiagnostic(
    { build: "1", component: "SpacesHost", version: "0.1.0" },
    args,
  );
}
