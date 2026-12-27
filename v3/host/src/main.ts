import { finishDiagnostic } from "../../shared/entrypoint.ts";
import { runHost } from "./diagnostics.ts";

const arguments_ = Bun.argv.slice(2);

if (arguments_.length === 1 && arguments_[0] === "--lifecycle-probe") {
  process.stdout.write("SpacesHost ready\n");
  const keepAlive = setInterval(() => {}, 60_000);
  process.once("SIGTERM", () => {
    clearInterval(keepAlive);
    process.exitCode = 0;
  });
} else {
  finishDiagnostic(runHost(arguments_));
}
