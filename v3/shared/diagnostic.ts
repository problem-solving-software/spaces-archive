export interface DiagnosticResult {
  readonly exitCode: 0 | 64;
  readonly stderr: string;
  readonly stdout: string;
}

export interface DiagnosticIdentity {
  readonly build: "1";
  readonly component: "SpacesHost" | "SpacesWorker" | "spaces";
  readonly version: "0.1.0";
}

export function runDiagnostic(
  identity: DiagnosticIdentity,
  args: readonly string[],
): DiagnosticResult {
  if (args.length === 1 && args[0] === "--version") {
    return {
      exitCode: 0,
      stderr: "",
      stdout: `${identity.component} version=${identity.version} build=${identity.build}\n`,
    };
  }

  if (args.length === 1 && args[0] === "--self-test") {
    return {
      exitCode: 0,
      stderr: "",
      stdout: `${identity.component} ok\n`,
    };
  }

  return {
    exitCode: 64,
    stderr: `usage: ${identity.component} (--version | --self-test)\n`,
    stdout: "",
  };
}
