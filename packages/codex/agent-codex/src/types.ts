/** Durable Codex primary-runtime events. */

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Pre-turn Codex thread candidate; the latest entry becomes permanent when the first turn starts. */
    'codex/thread-linked': {
      threadId: string
      protocolVersion: 1
    }
  }
}

export {}
