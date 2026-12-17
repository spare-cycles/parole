// Re-exported from the contract package rather than re-declared (SPC-54). The nine-member union
// used to be spelled out here verbatim -- this file imported nothing from @parole/standard at all --
// so a member added to the schema left this copy silently stale, with no compiler error anywhere.
export type { GroupChangeType } from "@parole/standard";
