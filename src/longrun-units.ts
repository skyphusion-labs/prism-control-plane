// Units the long-run Workflow meter charges. A pure module so Node Vitest can load it (the Workflow
// file imports cloudflare:workers and cannot be loaded there).

import { resolveVideoDuration } from "./video-duration";

export interface WorkflowUnitParams {
  unit: string;
  modelId: string;
  billableUnits?: number;
  durationSec?: number;
}

/**
 * Units the Workflow meter charges.
 *
 * A job priced per second (video) must be charged the seconds admitted. The old default of 1 unit
 * would bill an async 15 s clip as 1 second if the admission path forgot to pass `billableUnits`
 * (prism-control-plane#150). So for unit `second` the value must be a positive integer; if it is
 * missing the seconds are rebuilt from the clamped `durationSec`, never from a bare 1. Every other
 * unit keeps its old default of 1 (TTS passes k_characters, image and music are one request).
 */
export function workflowBillableUnits(
  p: WorkflowUnitParams,
): number {
  if (p.unit === "second") {
    if (typeof p.billableUnits === "number" && Number.isInteger(p.billableUnits) && p.billableUnits >= 1) {
      return p.billableUnits;
    }
    return resolveVideoDuration(p.modelId, p.durationSec).seconds;
  }
  return Math.max(1, Math.floor(p.billableUnits ?? 1));
}
