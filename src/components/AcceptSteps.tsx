import type { ReactNode } from "react";
import { CircleAlert, CircleCheck, CircleDashed, CircleX } from "lucide-react";
import type { AcceptStep, AcceptStepId } from "../accept-steps";
import { Spinner } from "./UI";

/** The line above the steps: how the goal stands, why, and the one action that moves it on. */
export function AcceptHeadline({
  title,
  reason,
  actions,
}: {
  title: string;
  reason?: string;
  actions: ReactNode;
}) {
  return (
    <header className="accept-headline">
      <div>
        <strong>{title}</strong>
        {reason && <span>{reason}</span>}
      </div>
      {actions}
    </header>
  );
}

/** The steps of accepting a goal, left to right, each with how it stands. */
export function AcceptStepTabs({
  steps,
  current,
  select,
}: {
  steps: readonly AcceptStep[];
  current: AcceptStepId;
  select: (id: AcceptStepId) => void;
}) {
  return (
    <div className="accept-steps" role="tablist" aria-label="Steps to accept this goal">
      {steps.map((step, index) => (
        <button
          key={step.id}
          role="tab"
          aria-selected={step.id === current}
          className={"accept-step " + step.standing}
          onClick={() => select(step.id)}
        >
          <span>
            <StandingIcon standing={step.standing} />
            {index + 1} {step.label}
          </span>
          <small>{step.text}</small>
        </button>
      ))}
    </div>
  );
}

function StandingIcon({ standing }: { standing: AcceptStep["standing"] }) {
  if (standing === "running") return <Spinner size={12} />;
  if (standing === "ok") return <CircleCheck size={13} aria-hidden="true" />;
  if (standing === "warn") return <CircleAlert size={13} aria-hidden="true" />;
  if (standing === "bad") return <CircleX size={13} aria-hidden="true" />;
  return <CircleDashed size={13} aria-hidden="true" />;
}
