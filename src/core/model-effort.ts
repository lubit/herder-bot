import { z } from "zod";
import type { ModelProviderId } from "./config.ts";

export const ModelEffortSchema = z.enum(["", "low", "medium", "high", "xhigh", "max"]);
export type ModelEffort = z.infer<typeof ModelEffortSchema>;

type EffortLevel = Exclude<ModelEffort, "">;

interface EffortCapability {
  readonly levels: readonly EffortLevel[];
  readonly downgrade?: Readonly<Partial<Record<EffortLevel, EffortLevel>>>;
  readonly unsupportedNote?: string;
}

const allLevels = ModelEffortSchema.options.filter((level) => level !== "");
const claude: EffortCapability = { levels: ["low", "medium", "high", "max"], downgrade: { xhigh: "high" } };

export const PROVIDER_EFFORT_CAPABILITIES: Readonly<Record<ModelProviderId, EffortCapability>> = {
  auto: { levels: allLevels },
  gateway: { levels: ["low", "medium", "high"], downgrade: { xhigh: "high", max: "high" } },
  claude,
  "claude-carbon": claude,
  codex: { levels: ["low", "medium", "high", "xhigh"], downgrade: { max: "xhigh" } },
  agy: { levels: allLevels },
  gemini: { levels: [], unsupportedNote: "Gemini CLI 不支持设置推理强度，使用引擎默认值" },
  deterministic: { levels: [], unsupportedNote: "Deterministic 引擎不支持设置推理强度，使用引擎默认值" },
};

export function normalizeEffortInput(raw: string): ModelEffort | null {
  const input = raw.trim().toLowerCase();
  if (input === "default" || input === "auto" || input === "none" || input === "-") return "";
  const parsed = ModelEffortSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

export interface EffectiveEffort {
  readonly requested: ModelEffort;
  readonly applied: ModelEffort;
  readonly supported: boolean;
  readonly note: string | null;
}

export function resolveEffectiveEffort(provider: ModelProviderId, requested: ModelEffort): EffectiveEffort {
  const { downgrade, unsupportedNote } = PROVIDER_EFFORT_CAPABILITIES[provider];
  if (unsupportedNote) return { requested, applied: "", supported: false, note: unsupportedNote };
  const applied = requested === "" ? "" : downgrade?.[requested] ?? requested;
  const note = applied === requested ? null : `${provider} 的推理强度由 ${requested} 降为 ${applied}`;
  return { requested, applied, supported: true, note };
}

export function formatEffortSummary(provider: ModelProviderId, requested: ModelEffort): string {
  const { applied, note } = resolveEffectiveEffort(provider, requested);
  return `推理强度 ${applied || "引擎默认"}${note ? `（${note}）` : ""}`;
}
