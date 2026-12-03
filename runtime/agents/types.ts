import type { ChildProcess } from "node:child_process";
import type { Command } from "../commands";
import type { ReasoningEffort } from "../../src/shared";
import type {
  WorkerInputPrompt,
  WorkerInputResponse,
} from "../../src/worker-input";

export type AgentEvent =
  | import("../../src/measurements").AgentMeasurement
  | { type: "prompted" }
  | {
      type: "message";
      role: "assistant" | "tool" | "system";
      text: string;
      delta?: boolean;
      messageId?: string;
    }
  | {
      type: "activity";
      label: string;
      toolId?: string;
      toolResult?: "completed" | "failed";
      phase?: "working" | "tool" | "waiting" | "finishing";
    }
  | { type: "session"; sessionId: string }
  /** The slash commands the harness reported it offers. */
  | { type: "commands"; names: string[] }
  | { type: "error"; message: string; fatal?: boolean }
  /** The provider lost its connection and is trying again; the next real event ends it. */
  | { type: "retry"; attempt: number; max?: number; delayMs?: number; message?: string }
  | { type: "raw"; event: unknown };
export interface AgentSessionOptions {
  command: Command;
  cwd: string;
  env: NodeJS.ProcessEnv;
  model: string;
  effort: ReasoningEffort;
  /** A calibrated route must confirm this model and effort before prompting. */
  calibratedModel?: string;
  automaticModelTier?: import("../../src/shared").ModelTier;
  /** Device-local provider session to continue for this story and checkout. */
  resumeSessionId?: string;
  prompt: string;
  /** The user's message was this harness command; the harness runs it natively. */
  slashCommand?: import("../../src/slash-commands").SlashInvocation;
  /** Images from the request, for workers that can be shown them. The prompt names them too. */
  images?: import("../attachments").AgentImage[];
  briefPath: string;
  contextConfig?: string;
  toolArgs: string[];
  localModel?: boolean;
  dshProfile?: string;
  permissionMode?: import("../../src/permissions").PermissionMode;
  onEvent(event: AgentEvent): void;
  requestInput(
    prompt: WorkerInputPrompt,
    signal?: AbortSignal,
  ): Promise<WorkerInputResponse>;
}
export interface AgentSession {
  child: ChildProcess;
  completion: Promise<{ exitCode: number | null; error?: string }>;
  stop(): void | Promise<void>;
}
