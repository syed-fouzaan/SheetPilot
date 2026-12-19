import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { AppShell } from "@/components/AppShell";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "SheetPilot — Clean, understood and ready-to-use data",
  description:
    "Open-source, local-first deterministic data workspace. Inspect, profile, clean, compare, analyze, and export CSV, XLSX, and JSON datasets with optional Gemini AI planning and MCP interoperability.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${inter.variable} ${jetbrainsMono.variable}`} suppressHydrationWarning>
      <body className="font-sans bg-bg-page text-text-primary min-h-dvh">
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
