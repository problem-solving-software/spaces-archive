import { runDiagnostic, type DiagnosticResult } from "../../shared/diagnostic.ts";

export function runCLI(args: readonly string[]): DiagnosticResult {
  return runDiagnostic(
    { build: "1", component: "spaces", version: "0.1.0" },
    args,
  );
}
