/**
 * Deterministic Data Health Score (0–100) — Lighthouse-style scorecard
 * Computes Completeness, Uniqueness, Validity, and Consistency sub-scores
 * purely from DatasetProfile + QualityIssue findings.
 */

import type { DatasetProfile, QualityIssue } from "./types";

export interface HealthSubScore {
  label: string;
  score: number;
  detail: string;
}

export interface DataHealthScore {
  overall: number;
  grade: "A" | "B" | "C" | "D" | "F";
  subscores: {
    completeness: HealthSubScore;
    uniqueness: HealthSubScore;
    validity: HealthSubScore;
    consistency: HealthSubScore;
  };
}

function clamp(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

function gradeFor(score: number): "A" | "B" | "C" | "D" | "F" {
  if (score >= 92) return "A";
  if (score >= 82) return "B";
  if (score >= 70) return "C";
  if (score >= 55) return "D";
  return "F";
}

export function computeHealthScore(
  profile: DatasetProfile,
  issues: QualityIssue[],
): DataHealthScore {
  const rows = Math.max(profile.row_count, 1);
  const cols = Math.max(profile.col_count, 1);

  // 1. Completeness (directly from exact cell completeness %)
  const completeness = clamp(profile.completeness_pct);

  // 2. Uniqueness (penalize exact duplicate rows + key duplicate findings)
  const keyDupRows = issues
    .filter((i) => i.rule === "DUP_KEY")
    .reduce((max, i) => Math.max(max, i.count), 0);
  const dupPenalty = ((Math.max(profile.exact_duplicate_count, keyDupRows)) / rows) * 100 * 1.4;
  const uniqueness = clamp(100 - dupPenalty);

  // 3. Validity (penalize invalid email/phone/numeric/outliers proportionally)
  const validityAffected = issues
    .filter((i) => ["EMAIL_INVALID", "PHONE_INVALID", "NUM_RANGE"].includes(i.rule))
    .reduce((sum, i) => sum + i.count, 0);
  const outlierAffected = issues
    .filter((i) => i.rule === "OUTLIER")
    .reduce((sum, i) => sum + i.count, 0);
  const validityPenalty = (validityAffected / (rows * Math.min(cols, 3))) * 100 * 2.2 + (outlierAffected / rows) * 12;
  const validity = clamp(100 - validityPenalty);

  // 4. Consistency (whitespace, category variants, mixed types, ambiguous dates)
  const consistencyIssues = issues.filter((i) =>
    ["WHITESPACE", "CATEGORY_VARIANTS", "TYPE_MIX", "DATE_AMBIG"].includes(i.rule),
  );
  const consistencyAffected = consistencyIssues.reduce((sum, i) => sum + i.count, 0);
  const consistencyPenalty =
    consistencyIssues.length * 4 + (consistencyAffected / (rows * Math.min(cols, 4))) * 100 * 1.1;
  const consistency = clamp(100 - consistencyPenalty);

  const overall = clamp(
    completeness * 0.30 +
      uniqueness * 0.25 +
      validity * 0.25 +
      consistency * 0.20,
  );

  return {
    overall,
    grade: gradeFor(overall),
    subscores: {
      completeness: {
        label: "Completeness",
        score: completeness,
        detail: `${profile.completeness_pct}% non-missing cells`,
      },
      uniqueness: {
        label: "Uniqueness",
        score: uniqueness,
        detail:
          profile.exact_duplicate_count > 0 || keyDupRows > 0
            ? `${Math.max(profile.exact_duplicate_count, keyDupRows)} duplicate row(s)/key(s)`
            : "No duplicate rows or keys",
      },
      validity: {
        label: "Validity",
        score: validity,
        detail:
          validityAffected > 0
            ? `${validityAffected} format violation(s)`
            : outlierAffected > 0
            ? `${outlierAffected} flagged outlier(s)`
            : "All checked rules pass",
      },
      consistency: {
        label: "Consistency",
        score: consistency,
        detail:
          consistencyIssues.length > 0
            ? `${consistencyIssues.length} inconsistency rule(s)`
            : "Uniform casing, dates & types",
      },
    },
  };
}

export function healthColorClass(score: number): string {
  if (score >= 90) return "text-status-success";
  if (score >= 70) return "text-status-warn";
  return "text-status-danger";
}

export function healthBgClass(score: number): string {
  if (score >= 90) return "bg-status-successSoft text-status-success";
  if (score >= 70) return "bg-status-warnSoft text-status-warn";
  return "bg-status-dangerSoft text-status-danger";
}
