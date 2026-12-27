import { ConversationConnection } from "./conversation-client.ts";
import { parseConversationCommand } from "./conversation-command-parser.ts";
import type {
  ConnectionEnvironment,
  ConversationCommand,
} from "./conversation-command-types.ts";
import {
  createSpace,
  listSpaces,
  send,
} from "./conversation-space-commands.ts";
import {
  answerAsk,
  listAsks,
} from "./conversation-ask-commands.ts";
import {
  listCursors,
  setCursor,
} from "./conversation-cursor-commands.ts";
import {
  budgetStatus,
  setBudget,
} from "./conversation-budget-commands.ts";
import {
  createBridge,
  deleteBridge,
  listBridges,
  tailBridges,
} from "./conversation-bridge-commands.ts";
import {
  cancelWorkItem,
  createWorkItem,
  listWork,
  showWorkItem,
  startWorkItem,
} from "./conversation-work-commands.ts";
import {
  resolveThread,
  setAnnotation,
} from "./conversation-annotation-commands.ts";
import {
  tail,
} from "./conversation-stream-commands.ts";
import { runDiagnostic, type DiagnosticResult } from "../../shared/diagnostic.ts";

export function readConnectionEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): ConnectionEnvironment {
  const url = environment.SPACES_GATE3A_HOST_URL;
  if (url === undefined || url === "") {
    throw new Error("SPACES_GATE3A_HOST_URL is required (for example ws://127.0.0.1:8787/)");
  }
  if (!/^wss?:\/\//.test(url)) {
    throw new Error("SPACES_GATE3A_HOST_URL must use ws:// or wss://");
  }
  const authSeedHex = environment.SPACES_GATE3A_AUTH_SEED_HEX;
  if (authSeedHex === undefined || authSeedHex === "") {
    throw new Error("SPACES_GATE3A_AUTH_SEED_HEX is required for Host authentication");
  }
  if (!/^[0-9a-fA-F]{64}$/.test(authSeedHex)) {
    throw new Error("SPACES_GATE3A_AUTH_SEED_HEX must be exactly 64 hexadecimal characters");
  }
  return { url, authSeedHex };
}

export async function runConversationCLI(
  args: readonly string[],
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  output: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Promise<number> {
  if (args.length === 1 && (args[0] === "--version" || args[0] === "--self-test")) {
    emitDiagnostic(runDiagnostic(
      { build: "1", component: "spaces", version: "0.1.0" },
      args,
    ));
    return 0;
  }
  const command = parseConversationCommand(args);
  const connection = await ConversationConnection.connect(readConnectionEnvironment(environment));
  try {
    for (const capability of requiredCapabilities(command)) connection.requireCapability(capability);
    switch (command.case) {
      case "spacesList":
        await listSpaces(connection, command.json, output);
        return 0;
      case "spacesCreate":
        await createSpace(connection, command.name, command.json, output);
        return 0;
      case "send":
        await send(connection, command, output);
        return 0;
      case "tail":
        await tail(connection, command, output);
        return 0;
      case "asksList":
        await listAsks(connection, command.spaceUid, command.json, output);
        return 0;
      case "asksAnswer":
        await answerAsk(connection, command, output);
        return 0;
      case "cursorsSet":
        await setCursor(connection, command, output);
        return 0;
      case "cursorsList":
        await listCursors(connection, command, output);
        return 0;
      case "budgetsSet":
        await setBudget(connection, command, output);
        return 0;
      case "budgetsStatus":
        await budgetStatus(connection, command, output);
        return 0;
      case "bridgesCreate":
        await createBridge(connection, command, output);
        return 0;
      case "bridgesList":
        await listBridges(connection, command, output);
        return 0;
      case "bridgesDelete":
        await deleteBridge(connection, command, output);
        return 0;
      case "bridgesTail":
        await tailBridges(connection, command, output);
        return 0;
      case "workCreate":
        await createWorkItem(connection, command, output);
        return 0;
      case "workList":
        await listWork(connection, command, output);
        return 0;
      case "workShow":
        await showWorkItem(connection, command, output);
        return 0;
      case "workStart":
        await startWorkItem(connection, command, output);
        return 0;
      case "workCancel":
        await cancelWorkItem(connection, command, output);
        return 0;
      case "annotationsPin":
      case "annotationsReact":
        await setAnnotation(connection, command, output);
        return 0;
      case "annotationsResolve":
        await resolveThread(connection, command, output);
        return 0;
    }
  } finally {
    connection.close();
  }
}

export function requiredCapabilities(command: ConversationCommand): readonly string[] {
  switch (command.case) {
    case "asksList":
    case "asksAnswer": return ["core.asks"];
    case "cursorsList": return ["core.attention"];
    case "budgetsSet":
    case "budgetsStatus": return ["core.budgets"];
    case "bridgesCreate":
    case "bridgesList":
    case "bridgesDelete": return ["profile.bridges"];
    // bridges tail consumes the Board stream, which the Router authorizes via profile.work/1
    case "bridgesTail": return ["profile.bridges", "profile.work"];
    case "workStart": return ["profile.work", "core.asks"];
    case "workCreate":
    case "workList":
    case "workShow":
    case "workCancel": return ["profile.work"];
    default: return ["core.conversation"];
  }
}


function emitDiagnostic(result: DiagnosticResult): void {
  if (result.stdout !== "") process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(result.stderr);
}
