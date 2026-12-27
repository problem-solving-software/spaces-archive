export type ConversationCommand =
  | Readonly<{ case: "spacesList"; json: boolean }>
  | Readonly<{ case: "spacesCreate"; json: boolean; name: string }>
  | Readonly<{
    case: "send";
    json: boolean;
    spaceUid: string;
    threadUid?: string;
    targetParticipantUid?: string;
    text: string;
  }>
  | Readonly<{ case: "tail"; json: boolean; spaceUid: string; fromSeq?: bigint }>
  | Readonly<{ case: "asksList"; json: boolean; spaceUid: string }>
  | Readonly<{
    case: "asksAnswer";
    json: boolean;
    askUid: string;
    optionKey: string;
    text?: string;
  }>
  | Readonly<{ case: "cursorsSet"; json: boolean; spaceUid: string; threadUid: string; seenSeq: bigint }>
  | Readonly<{ case: "cursorsList"; json: boolean; spaceUid: string }>
  | Readonly<{
    case: "budgetsSet";
    json: boolean;
    budgetUid?: string;
    expectedRevisionCount?: number;
    spaceUid: string;
    name: string;
    window: BudgetWindowOption;
    tokenCount?: bigint;
    costMicros?: bigint;
    currencyRef?: string;
    warningThresholdPercents: readonly number[];
  }>
  | Readonly<{ case: "budgetsStatus"; json: boolean; spaceUid: string }>
  | Readonly<{
    case: "bridgesCreate";
    json: boolean;
    spaceUid: string;
    name: string;
    autonomySessionUid: string;
    startAfterSeq?: bigint;
    webhookUrl?: string;
    signingSecretRef?: string;
    command?: string;
    workingDirectoryPath?: string;
    timeoutMs?: bigint;
  }>
  | Readonly<{ case: "bridgesList"; json: boolean; spaceUid: string }>
  | Readonly<{ case: "bridgesDelete"; json: boolean; bridgeUid: string; expectedRevisionCount: bigint }>
  | Readonly<{ case: "bridgesTail"; json: boolean; spaceUid: string; bridgeUid?: string; fromSeq?: bigint }>
  | Readonly<{
    case: "workCreate";
    json: boolean;
    spaceUid: string;
    threadUid: string;
    title: string;
    targetParticipantUids: readonly string[];
    mode: WorkModeOption;
    prompt: string;
    autonomySessionUid?: string;
    scheduleExpression?: string;
    timeZoneRef?: string;
    missedRunGraceMs?: bigint;
  }>
  | Readonly<{ case: "workList"; json: boolean; spaceUid: string; statuses: readonly WorkStatusOption[] }>
  | Readonly<{ case: "workShow"; json: boolean; workItemUid: string }>
  | Readonly<{ case: "workStart"; json: boolean; workItemUid: string; expectedRevisionCount: bigint }>
  | Readonly<{ case: "workCancel"; json: boolean; workItemUid: string; expectedRevisionCount: bigint }>
  | Readonly<{ case: "annotationsPin"; json: boolean; turnUid: string; active: boolean }>
  | Readonly<{ case: "annotationsReact"; json: boolean; turnUid: string; reaction: string; active: boolean }>
  | Readonly<{ case: "annotationsResolve"; json: boolean; threadUid: string; resolved: boolean }>;

export type BudgetWindowOption = "lifetime" | "utc-day" | "utc-week" | "utc-month";
export type WorkModeOption = "manual" | "supervised" | "autonomous";
export type WorkStatusOption = "active" | "paused" | "running" | "blocked" | "completed" | "cancelled";

export type ConnectionEnvironment = Readonly<{
  url: string;
  authSeedHex: string;
}>;

export class CLIUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CLIUsageError";
  }
}
