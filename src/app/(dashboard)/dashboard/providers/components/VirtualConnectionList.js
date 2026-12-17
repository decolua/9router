"use client";

import { useCallback, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

const estimateRowHeight = () => 100;

export default function VirtualConnectionList({ connections, renderConnection }) {
  const scrollRef = useRef(null);
  const getItemKey = useCallback((index) => connections[index].id, [connections]);
  const virtualizer = useVirtualizer({
    count: connections.length,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize: estimateRowHeight,
    overscan: 5,
  });

  return (
    <div
      ref={scrollRef}
      className="max-h-[500px] min-w-0 overflow-y-auto pr-1 [overflow-anchor:none]"
      role="region"
      aria-label="Connections"
      tabIndex={0}
    >
      <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map(({ key, index, start }) => (
          <div
            key={key}
            data-index={index}
            ref={virtualizer.measureElement}
            className={`absolute inset-x-0 ${index > 0 ? "border-t border-black/[0.03] dark:border-white/[0.03]" : ""}`}
            style={{ top: start }}
          >
            {renderConnection(connections[index], index)}
          </div>
        ))}
      </div>
    </div>
  );
}
