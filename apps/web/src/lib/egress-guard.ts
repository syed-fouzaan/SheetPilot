/**
 * Egress Guard (TRD §13)
 *
 * Single module permitted to send data-bearing network requests.
 * Enforces the privacy-over-convenience boundary in code:
 * local datasets NEVER emit network calls unless the user explicitly enables
 * hosted mode or grants AI disclosure consent (Level 1–3).
 */

export interface EgressOptions {
  purpose: "hosted_api" | "ai_plan" | "sample_asset";
  processingLocation?: "local" | "hosted";
  aiConsentLevel?: 0 | 1 | 2 | 3;
}

export async function guardedFetch(
  input: string,
  init: RequestInit | undefined,
  opts: EgressOptions,
): Promise<Response> {
  if (opts.purpose === "hosted_api" && opts.processingLocation === "local") {
    throw new Error(
      "Privacy guard blocked a remote request for a local-only dataset. Switch to Hosted Mode explicitly to upload data.",
    );
  }
  if (opts.purpose === "ai_plan" && (opts.aiConsentLevel ?? 0) === 0) {
    throw new Error(
      "Privacy guard blocked an AI request because disclosure level is 0 (Assistant disabled).",
    );
  }
  return fetch(input, init);
}
