import type { EffectTarget } from "./effectTarget.mjs";

export type EffectKind = "read" | "write" | "publish" | "delete";

/** An entry as written in the config file. */
export type AllowedEffectConfig = {
  kind: EffectKind;
  target: string;
};

/** An entry after the target has been parsed at load time. */
export type AllowedEffect = {
  kind: EffectKind;
  target: EffectTarget;
};
