import { finishDiagnostic } from "../../shared/entrypoint.ts";
import { runWorker } from "./diagnostics.ts";

finishDiagnostic(runWorker(Bun.argv.slice(2)));
