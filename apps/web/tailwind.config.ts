import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: "class",
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ["var(--font-sans)", "system-ui", "-apple-system", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "SFMono-Regular", "monospace"],
      },
      colors: {
        bg: {
          page: "var(--color-bg-page)",
          surface: "var(--color-bg-surface)",
          elevated: "var(--color-bg-elevated)",
          subtle: "var(--color-bg-subtle)",
          hover: "var(--color-bg-hover)",
        },
        text: {
          primary: "var(--color-text-primary)",
          secondary: "var(--color-text-secondary)",
          muted: "var(--color-text-muted)",
          inverse: "var(--color-text-inverse)",
        },
        border: {
          DEFAULT: "var(--color-border-default)",
          subtle: "var(--color-border-subtle)",
          strong: "var(--color-border-strong)",
        },
        accent: {
          DEFAULT: "var(--color-accent-solid)",
          hover: "var(--color-accent-hover)",
          soft: "var(--color-accent-soft)",
          text: "var(--color-accent-text)",
        },
        status: {
          success: "var(--color-status-success)",
          successSoft: "var(--color-status-success-soft)",
          warn: "var(--color-status-warn)",
          warnSoft: "var(--color-status-warn-soft)",
          danger: "var(--color-status-danger)",
          dangerSoft: "var(--color-status-danger-soft)",
          info: "var(--color-status-info)",
          infoSoft: "var(--color-status-info-soft)",
        },
      },
      borderRadius: {
        control: "8px",
        card: "12px",
        panel: "16px",
      },
      boxShadow: {
        surface: "var(--shadow-surface)",
        elevated: "var(--shadow-elevated)",
      },
    },
  },
  plugins: [],
};

export default config;
