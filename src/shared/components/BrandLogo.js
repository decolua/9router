"use client";

import PropTypes from "prop-types";
import { BRAND } from "@/shared/constants/brand";

// Agentopia Hub mark: an isometric voxel cube (the hub) linked to three nodes
// (Agora / Marketplace / Studio). Palette = canonical Agentopia tokens.
// variant="tile" draws the rounded midnight tile (default); "mark" is glyph only.
export default function BrandLogo({ size = 36, variant = "tile", className = "", title = BRAND.name }) {
  const id = `ah-bg-${variant}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label={title}
      className={className}
    >
      {variant === "tile" && (
        <>
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
              <stop stopColor="#262B45" />
              <stop offset="1" stopColor="#171A2B" />
            </linearGradient>
          </defs>
          <rect width="64" height="64" rx="14" fill={`url(#${id})`} />
        </>
      )}
      <path d="M32 15 L47 23.5 L32 32 L17 23.5 Z" fill="#00E5FF" />
      <path d="M17 23.5 L32 32 L32 50 L17 41.5 Z" fill="#4A5D70" />
      <path d="M32 32 L47 23.5 L47 41.5 L32 50 Z" fill="#9D4EDD" />
      <path d="M32 15 L47 23.5 L32 32 L17 23.5 Z" fill="none" stroke="#EAEFF2" strokeOpacity=".35" strokeWidth=".8" />
      <g stroke="#00F5D4" strokeWidth="1.4" strokeLinecap="round" opacity=".85">
        <path d="M17 23.5 L9 14" />
        <path d="M47 23.5 L55 14" />
        <path d="M32 50 L32 57" />
      </g>
      <g fill="#00F5D4">
        <rect x="6" y="11" width="6" height="6" rx="1.2" />
        <rect x="52" y="11" width="6" height="6" rx="1.2" />
        <rect x="29" y="55" width="6" height="6" rx="1.2" />
      </g>
    </svg>
  );
}

BrandLogo.propTypes = {
  size: PropTypes.number,
  variant: PropTypes.oneOf(["tile", "mark"]),
  className: PropTypes.string,
  title: PropTypes.string,
};
