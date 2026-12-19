"""SheetPilot MCP server (PRD v2.0 §12; TRD §15).

Exposes the 10 approved tools using the official Python MCP SDK (`mcp`),
calling services/processing directly (zero business logic inside MCP layer).
"""

from .server import create_local_mcp_server, main

__all__ = ["create_local_mcp_server", "main"]
