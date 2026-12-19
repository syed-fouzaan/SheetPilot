"""SheetPilot optional Gemini AI planning layer (PRD v2.0 §11; TRD §14).

Boundary rule: AI NEVER writes data and NEVER executes arbitrary code.
It only returns a validated PlanResult referencing the Operation Spec registry.
"""

from .planner import PlanResult, build_ai_context, generate_plan, narrate_result

__all__ = ["PlanResult", "build_ai_context", "generate_plan", "narrate_result"]
