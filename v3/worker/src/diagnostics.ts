import { runDiagnostic, type DiagnosticResult } from "../../shared/diagnostic.ts";

export function runWorker(args: readonly string[]): DiagnosticResult {
  return runDiagnostic(
    { build: "1", component: "SpacesWorker", version: "0.1.0" },
    args,
  );
}
