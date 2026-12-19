"use client";

import React, { useMemo } from "react";
import { GitBranch, RotateCcw } from "lucide-react";
import type { DatasetVersionMeta } from "@/lib/types";

interface LayoutNode {
  ver: DatasetVersionMeta;
  x: number;
  y: number;
  lane: number;
}

export function VersionGraph({
  versions,
  onRestore,
}: {
  versions: DatasetVersionMeta[];
  onRestore: (versionId: string) => void;
}) {
  const { nodes, edges, height, width } = useMemo(() => {
    const sorted = [...versions].sort((a, b) => a.version_no - b.version_no);
    const byId = new Map(sorted.map((v) => [v.id, v]));
    const childrenMap = new Map<string, DatasetVersionMeta[]>();
    for (const v of sorted) {
      if (v.parent_id) {
        const list = childrenMap.get(v.parent_id) ?? [];
        list.push(v);
        childrenMap.set(v.parent_id, list);
      }
    }

    const laneMap = new Map<string, number>();
    let nextLane = 0;
    const layoutNodes: LayoutNode[] = [];

    sorted.forEach((v, idx) => {
      let lane = 0;
      if (v.parent_id) {
        const siblings = childrenMap.get(v.parent_id) ?? [];
        const pLane = laneMap.get(v.parent_id) ?? 0;
        if (siblings[0]?.id === v.id) {
          lane = pLane;
        } else {
          nextLane += 1;
          lane = nextLane;
        }
      }
      laneMap.set(v.id, lane);
      layoutNodes.push({
        ver: v,
        x: 24 + lane * 26,
        y: 28 + idx * 54,
        lane,
      });
    });

    const nodeById = new Map(layoutNodes.map((n) => [n.ver.id, n]));
    const edgeList: { x1: number; y1: number; x2: number; y2: number; branch: boolean }[] = [];
    for (const n of layoutNodes) {
      if (n.ver.parent_id && byId.has(n.ver.parent_id)) {
        const p = nodeById.get(n.ver.parent_id)!;
        edgeList.push({
          x1: p.x,
          y1: p.y,
          x2: n.x,
          y2: n.y,
          branch: p.lane !== n.lane,
        });
      }
    }

    return {
      nodes: layoutNodes,
      edges: edgeList,
      width: Math.max(72, 48 + nextLane * 26),
      height: Math.max(64, layoutNodes.length * 54 + 12),
    };
  }, [versions]);

  return (
    <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <GitBranch className="h-4 w-4 text-accent-text" />
          <h2 className="text-[15px] font-semibold text-text-primary">Immutable version DAG</h2>
        </div>
        <span className="text-[11px] text-text-muted tabular-nums">
          {versions.length} snapshot{versions.length === 1 ? "" : "s"} · branching enabled
        </span>
      </div>

      <div className="relative flex overflow-x-auto">
        <svg
          width={width}
          height={height}
          className="shrink-0"
          aria-hidden="true"
        >
          {edges.map((e, idx) => (
            <path
              key={idx}
              d={
                e.branch
                  ? `M ${e.x1} ${e.y1} C ${e.x1} ${e.y1 + 24}, ${e.x2} ${e.y2 - 24}, ${e.x2} ${e.y2}`
                  : `M ${e.x1} ${e.y1} L ${e.x2} ${e.y2}`
              }
              fill="none"
              stroke={e.branch ? "var(--color-status-warn)" : "var(--color-border-strong)"}
              strokeWidth={2}
            />
          ))}
          {nodes.map((n) => (
            <g key={n.ver.id}>
              {n.ver.is_head && (
                <circle
                  cx={n.x}
                  cy={n.y}
                  r={10}
                  fill="var(--color-accent-soft)"
                />
              )}
              <circle
                cx={n.x}
                cy={n.y}
                r={n.ver.is_head ? 6 : 5}
                fill={n.ver.is_head ? "var(--color-accent-solid)" : "var(--color-bg-surface)"}
                stroke={n.ver.is_head ? "var(--color-accent-solid)" : "var(--color-text-muted)"}
                strokeWidth={2}
              />
            </g>
          ))}
        </svg>

        <div className="flex-1 min-w-0 divide-y divide-border-subtle">
          {nodes.map((n) => (
            <div
              key={n.ver.id}
              className="flex items-center justify-between gap-3 h-[54px] px-2"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[12px] font-semibold text-text-primary">
                    v{n.ver.version_no}
                  </span>
                  {n.ver.is_head && (
                    <span className="rounded-full bg-accent px-2 py-0.5 text-[10px] font-medium text-text-inverse">
                      HEAD
                    </span>
                  )}
                  <span className="truncate text-[13px] text-text-primary">{n.ver.label}</span>
                </div>
                <p className="font-mono text-[11px] text-text-muted tabular-nums">
                  {n.ver.row_count.toLocaleString()} rows · {n.ver.col_count} cols
                </p>
              </div>
              {!n.ver.is_head && (
                <button
                  type="button"
                  onClick={() => onRestore(n.ver.id)}
                  className="shrink-0 inline-flex items-center gap-1 rounded-control border border-border bg-bg-page px-2.5 py-1 text-[11px] font-medium text-text-primary hover:border-accent hover:text-accent-text transition-colors"
                >
                  <RotateCcw className="h-3 w-3" />
                  Checkout
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
