// Discipline of a work, from where it was published: the rules live in @lit-workbench/core/discipline.
// These wrappers apply the corpus's lit.config.yaml when the caller does not pass one.
import * as core from "@lit-workbench/core/discipline";
import type { ContentFields, VenueFields } from "@lit-workbench/core/discipline";
import type { Discipline, Paper } from "@lit-workbench/core/schema";
import { loadLitConfig, type LitConfig } from "./litConfig.ts";

export { mentionsAi, type ContentFields, type VenueFields } from "@lit-workbench/core/discipline";

/** The discipline a venue clearly belongs to, or undefined when the venue does not say. */
export function disciplineFromVenue(w: VenueFields, config: LitConfig = loadLitConfig()): Discipline | undefined {
  return core.disciplineFromVenue(w, config);
}

/** Within the education family (or configured split_from rules), split a broad discipline using content patterns. */
export function splitEducation(d: Discipline, w: ContentFields, config: LitConfig = loadLitConfig()): Discipline {
  return core.splitEducation(d, w, config);
}

/** The discipline a record should show: hand override, then venue, then the label it already holds. */
export function resolveDiscipline(
  p: VenueFields & ContentFields & { discipline?: Discipline; discipline_override?: Discipline },
  fallback: Discipline = "Other",
  config: LitConfig = loadLitConfig()
): Discipline {
  return core.resolveDiscipline(p, fallback, config);
}

/** Bring each paper's discipline into line with `resolveDiscipline`; returns the changes made. */
export function reclassifyDisciplines(papers: Paper[], config: LitConfig = loadLitConfig()) {
  return core.reclassifyDisciplines(papers, config);
}
