import { create } from "zustand";
import type { AuthUser } from "./remote-api";

export type AppTheme = "light" | "dark";
export type ProcessingMode = "local" | "hosted";
export type AIDisclosureLevel = 0 | 1 | 2 | 3;

interface AppState {
  theme: AppTheme;
  processingMode: ProcessingMode;
  apiUrl: string;
  authToken: string | null;
  authUser: AuthUser | null;
  // Local Gemini key lives in memory by default (never persisted unless user explicitly opts in)
  geminiKey: string;
  geminiModel: string;
  aiDisclosureLevel: AIDisclosureLevel;
  telemetryOptIn: boolean;
  monthlyBudgetUsd: number;

  setTheme: (theme: AppTheme) => void;
  toggleTheme: () => void;
  setProcessingMode: (mode: ProcessingMode) => void;
  setApiUrl: (url: string) => void;
  setAuth: (token: string | null, user: AuthUser | null) => void;
  setGeminiKey: (key: string) => void;
  setGeminiModel: (model: string) => void;
  setAiDisclosureLevel: (level: AIDisclosureLevel) => void;
  setTelemetryOptIn: (enabled: boolean) => void;
  setMonthlyBudgetUsd: (budget: number) => void;
  hydrate: () => void;
}

const DEFAULT_API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000";

export const useAppStore = create<AppState>((set, get) => ({
  theme: "light",
  processingMode: "local",
  apiUrl: DEFAULT_API_URL,
  authToken: null,
  authUser: null,
  geminiKey: "",
  geminiModel: "gemini-2.5-flash",
  aiDisclosureLevel: 1,
  telemetryOptIn: false,
  monthlyBudgetUsd: 5.0,

  setTheme: (theme) => {
    set({ theme });
    if (typeof window !== "undefined") {
      document.documentElement.classList.toggle("dark", theme === "dark");
      localStorage.setItem("sp_theme", theme);
    }
  },
  toggleTheme: () => get().setTheme(get().theme === "light" ? "dark" : "light"),
  setProcessingMode: (processingMode) => {
    set({ processingMode });
    if (typeof window !== "undefined") localStorage.setItem("sp_mode", processingMode);
  },
  setApiUrl: (apiUrl) => {
    set({ apiUrl });
    if (typeof window !== "undefined") localStorage.setItem("sp_api_url", apiUrl);
  },
  setAuth: (authToken, authUser) => {
    set({ authToken, authUser });
    if (typeof window !== "undefined") {
      if (authToken) sessionStorage.setItem("sp_token", authToken);
      else sessionStorage.removeItem("sp_token");
      if (authUser) sessionStorage.setItem("sp_user", JSON.stringify(authUser));
      else sessionStorage.removeItem("sp_user");
    }
  },
  setGeminiKey: (geminiKey) => set({ geminiKey }),
  setGeminiModel: (geminiModel) => set({ geminiModel }),
  setAiDisclosureLevel: (aiDisclosureLevel) => set({ aiDisclosureLevel }),
  setTelemetryOptIn: (telemetryOptIn) => set({ telemetryOptIn }),
  setMonthlyBudgetUsd: (monthlyBudgetUsd) => {
    set({ monthlyBudgetUsd });
    if (typeof window !== "undefined") localStorage.setItem("sp_budget_usd", String(monthlyBudgetUsd));
  },

  hydrate: () => {
    if (typeof window === "undefined") return;
    const savedTheme = localStorage.getItem("sp_theme") as AppTheme | null;
    const initialTheme: AppTheme = savedTheme ?? "light";
    document.documentElement.classList.toggle("dark", initialTheme === "dark");

    const savedMode = localStorage.getItem("sp_mode") as ProcessingMode | null;
    const savedUrl = localStorage.getItem("sp_api_url");
    const savedToken = sessionStorage.getItem("sp_token");
    const savedUserRaw = sessionStorage.getItem("sp_user");
    let savedUser: AuthUser | null = null;
    try {
      if (savedUserRaw) savedUser = JSON.parse(savedUserRaw);
    } catch {
      savedUser = null;
    }

    const savedBudget = Number(localStorage.getItem("sp_budget_usd"));
    set({
      theme: initialTheme,
      processingMode: savedMode === "hosted" ? "hosted" : "local",
      apiUrl: savedUrl || DEFAULT_API_URL,
      authToken: savedToken,
      authUser: savedUser,
      monthlyBudgetUsd: Number.isFinite(savedBudget) && savedBudget > 0 ? savedBudget : 5.0,
    });
  },
}));
