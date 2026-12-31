/** Shared timeout policy in seconds: defaults, ceilings, argument parsing, clamping, and the one-step escalation ladder. */

export const COMMAND_TIMEOUT_SEC = 30;
export const MAX_COMMAND_TIMEOUT_SEC = 600;
export const DEFAULT_SUBAGENT_TIMEOUT_SEC = 1200;
export const MAX_SUBAGENT_TIMEOUT_SEC = 1800;

export interface TimeoutRange {
  defaultSec: number;
  maxSec: number;
}

export const COMMAND_TIMEOUT_RANGE: TimeoutRange = {
  defaultSec: COMMAND_TIMEOUT_SEC,
  maxSec: MAX_COMMAND_TIMEOUT_SEC,
};

export const SUBAGENT_TIMEOUT_RANGE: TimeoutRange = {
  defaultSec: DEFAULT_SUBAGENT_TIMEOUT_SEC,
  maxSec: MAX_SUBAGENT_TIMEOUT_SEC,
};

/** Coerce a model-supplied timeout value (number or numeric string) to a finite number.
 *  Returns null when the value is not numeric. */
export function parseTimeoutSecArg(raw: unknown): number | null {
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw)
        : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function validMax(maxSec: number): number {
  return Math.max(1, Number.isFinite(maxSec) ? Math.round(maxSec) : 1);
}

/** Clamp a timeout to a schema-valid integer in [1, maxSec]. NaN falls back to the
 *  default; infinities clamp to the matching bound. */
export function clampTimeoutSec(value: number | undefined, range: TimeoutRange): number {
  const maxSec = validMax(range.maxSec);
  const defaultSec = Math.min(Math.max(1, Math.round(range.defaultSec)), maxSec);
  if (typeof value !== "number" || Number.isNaN(value)) return defaultSec;
  if (!Number.isFinite(value)) return value > 0 ? maxSec : 1;
  return Math.min(Math.max(1, Math.round(value)), maxSec);
}

/** Next modest timeout step: double the failed limit, rounded up to an integer, capped. */
export function nextTimeoutStep(current: number, maxSec: number): number {
  const cap = validMax(maxSec);
  if (!Number.isFinite(current) || current <= 0) return 1;
  return Math.min(cap, Math.ceil(Math.max(current * 2, current + 1)));
}

/** The escalation ladder from the default to the ceiling, for prompt/help text. */
export function timeoutLadder(defaultSec: number, maxSec: number): number[] {
  const cap = validMax(maxSec);
  const first = Math.min(
    Math.max(1, Number.isFinite(defaultSec) ? Math.round(defaultSec) : 1),
    cap,
  );
  const steps = [first];
  while (steps[steps.length - 1]! < cap) {
    const next = nextTimeoutStep(steps[steps.length - 1]!, cap);
    if (next <= steps[steps.length - 1]!) break;
    steps.push(next);
  }
  return steps;
}
