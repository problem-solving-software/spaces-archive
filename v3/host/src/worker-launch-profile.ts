/**
 * Closed native launch posture selected only from the durable AgentSession.
 * Filesystem paths and environment values are deliberately not part of this
 * authority surface.
 */
export enum WorkerLaunchProfile {
  NONE = 0,
  CODEX_PERSISTENT_DEFAULT_V1 = 1,
  CLAUDE_CODE_PERSISTENT_DEFAULT_V1 = 2,
}
