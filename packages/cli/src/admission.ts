// Screening admission: the rule lives in @lit-workbench/core/admission. This module reads the corpus's
// research/screening_admission.json.
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_ADMISSION, parseAdmissionConfig, type AdmissionConfig } from "@lit-workbench/core/admission";
import { PATHS } from "./config.ts";

export {
  DEFAULT_ADMISSION,
  admit,
  describeRule,
  parseAdmissionConfig,
  ruleId,
  summariseAdmission,
  type Admission,
  type AdmissionConfig,
  type AdmissionSummary,
} from "@lit-workbench/core/admission";

export function admissionConfigPath(): string {
  return path.join(PATHS.researchDir, "screening_admission.json");
}

/** The rule in the corpus repo, over the defaults. A missing file means the defaults. */
export function loadAdmissionConfig(file = admissionConfigPath()): AdmissionConfig {
  if (!fs.existsSync(file)) return { ...DEFAULT_ADMISSION };
  return parseAdmissionConfig(JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AdmissionConfig>, file);
}
