import { useId } from "react";

/**
 * Sabr & Safar logo mark — recreated as SVG:
 * onion arch frame, Kaaba, clock tower, minarets, green dome,
 * crescents, gold swoosh and plane (matching the brand artwork).
 */
export function LogoMark({ className = "" }: { className?: string }) {
  const uid = useId().replace(/:/g, "");
  const sky = `sky-${uid}`;
  const gold = `gold-${uid}`;
  const dome = `dome-${uid}`;
  const clip = `clip-${uid}`;
  const cres = `cres-${uid}`;
  const arch =
    "M200 14 C 240 82 326 100 326 202 L 326 448 L 74 448 L 74 202 C 74 100 160 82 200 14 Z";

  return (
    <svg
      viewBox="0 0 400 470"
      className={className}
      role="img"
      aria-label="Sabr and Safar logo"
    >
      <defs>
        <linearGradient id={sky} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#0D5C43" />
          <stop offset="52%" stopColor="#3E8E6E" />
          <stop offset="100%" stopColor="#EBD9A6" />
        </linearGradient>
        <linearGradient id={gold} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#EBD49A" />
          <stop offset="50%" stopColor="#C6A15B" />
          <stop offset="100%" stopColor="#9C7A34" />
        </linearGradient>
        <linearGradient id={dome} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#1E7A5A" />
          <stop offset="100%" stopColor="#0B4A34" />
        </linearGradient>
        <clipPath id={clip}>
          <path d={arch} />
        </clipPath>
        <path id={cres} d="M7 -9 A 10 10 0 1 0 7 9 A 8 8 0 1 1 7 -9 Z" />
      </defs>

      {/* outer pine outline */}
      <path
        d={arch}
        fill="none"
        stroke="#0B3D2C"
        strokeWidth="2"
        opacity="0.25"
        transform="translate(200 231) scale(1.03) translate(-200 -231)"
      />

      {/* arch body */}
      <path d={arch} fill={`url(#${sky})`} />

      <g clipPath={`url(#${clip})`}>
        {/* sun glow */}
        <circle cx="200" cy="255" r="115" fill="#F7EBC0" opacity="0.4" />
        <circle cx="200" cy="255" r="70" fill="#FBF3D5" opacity="0.5" />

        {/* distant skyline */}
        <g fill="#0B3D2C" opacity="0.16">
          <rect x="74" y="362" width="30" height="86" />
          <rect x="110" y="342" width="22" height="106" />
          <rect x="268" y="348" width="26" height="100" />
          <rect x="300" y="368" width="26" height="80" />
        </g>

        {/* clock tower */}
        <g>
          <rect x="189" y="170" width="22" height="278" fill="#EFE6CC" />
          <path d="M185 170 L200 132 L215 170 Z" fill="#EFE6CC" />
          <circle cx="200" cy="194" r="9" fill="#0B3D2C" />
          <path
            d="M200 194 L200 188 M200 194 L204 196"
            stroke="#EFE6CC"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <use href={`#${cres}`} transform="translate(200 120)" fill={`url(#${gold})`} />
          <rect x="196" y="230" width="8" height="14" fill="#0B3D2C" opacity="0.25" />
          <rect x="196" y="262" width="8" height="14" fill="#0B3D2C" opacity="0.25" />
        </g>

        {/* minarets */}
        <g fill="#EFE6CC">
          <rect x="90" y="225" width="9" height="223" />
          <rect x="86" y="270" width="17" height="5" />
          <path d="M86 225 Q94.5 202 103 225 Z" />
          <rect x="301" y="205" width="9" height="243" />
          <rect x="297" y="255" width="17" height="5" />
          <path d="M297 205 Q305.5 182 314 205 Z" />
        </g>
        <path d="M94.5 202 L94.5 192 M305.5 182 L305.5 172" stroke="#EFE6CC" strokeWidth="2" />
        <use href={`#${cres}`} transform="translate(94.5 184) scale(0.7)" fill={`url(#${gold})`} />
        <use href={`#${cres}`} transform="translate(305.5 164) scale(0.7)" fill={`url(#${gold})`} />

        {/* green dome */}
        <path d="M258 336 A 32 32 0 0 1 322 336 Z" fill={`url(#${dome})`} />
        <rect x="254" y="336" width="72" height="8" fill="#0B3D2C" />
        <path d="M290 304 L290 292" stroke={`url(#${gold})`} strokeWidth="2" />
        <use href={`#${cres}`} transform="translate(290 284) scale(0.8)" fill={`url(#${gold})`} />

        {/* Kaaba */}
        <g>
          <polygon points="236,320 266,294 266,390 236,416" fill="#0E0E0E" />
          <polygon points="116,320 146,294 266,294 236,320" fill="#2E2E2E" />
          <rect x="116" y="320" width="120" height="96" fill="#1B1B1B" />
          <rect x="116" y="338" width="120" height="13" fill={`url(#${gold})`} />
          <rect x="116" y="320" width="120" height="3" fill={`url(#${gold})`} />
          <rect x="192" y="364" width="17" height="36" fill={`url(#${gold})`} />
          <rect
            x="224"
            y="338"
            width="10"
            height="13"
            fill="#000"
            stroke={`url(#${gold})`}
            strokeWidth="1"
          />
        </g>

        {/* crowd of pilgrims */}
        {Array.from({ length: 22 }, (_, i) => 84 + i * 11).map((x, i) => (
          <circle key={i} cx={x} cy={440 + (i % 2) * 3} r={3.4} fill="#0B3D2C" opacity={0.5} />
        ))}

        {/* birds */}
        <g stroke="#0B3D2C" strokeWidth="2" fill="none" strokeLinecap="round" opacity="0.55">
          <path d="M138 128 q7 -7 14 0 q7 -7 14 0" />
          <path d="M252 102 q5 -5 10 0 q5 -5 10 0" />
          <path d="M118 158 q4 -4 8 0 q4 -4 8 0" />
        </g>
      </g>

      {/* gold arch outline + inner line */}
      <path d={arch} fill="none" stroke={`url(#${gold})`} strokeWidth="5" />
      <path
        d={arch}
        fill="none"
        stroke="#0B3D2C"
        strokeWidth="1.5"
        opacity="0.35"
        transform="translate(200 231) scale(0.94) translate(-200 -231)"
      />

      {/* apex diamond */}
      <path
        d="M200 2 L208 16 L200 30 L192 16 Z"
        fill={`url(#${gold})`}
        stroke="#0B3D2C"
        strokeWidth="1"
      />

      {/* gold swoosh */}
      <path
        d="M18 458 C 140 415 265 320 330 128"
        stroke={`url(#${gold})`}
        strokeWidth="11"
        fill="none"
        strokeLinecap="round"
      />
      <path
        d="M18 458 C 140 415 265 320 330 128"
        stroke="#0B3D2C"
        strokeWidth="2"
        fill="none"
        opacity="0.2"
        transform="translate(0 7)"
      />

      {/* sparkles */}
      <path d="M118 402 l3 8 8 3 -8 3 -3 8 -3 -8 -8 -3 8 -3 Z" fill={`url(#${gold})`} />
      <path
        d="M228 296 l2.2 6 6 2.2 -6 2.2 -2.2 6 -2.2 -6 -6 -2.2 6 -2.2 Z"
        fill={`url(#${gold})`}
        opacity="0.9"
      />

      {/* plane */}
      <g transform="translate(312 66) rotate(42) scale(2.4)">
        <path
          d="M21.5 15.5v-2l-8.5-5V3.5a1.5 1.5 0 0 0-3 0v5L1.5 13.5v2l8.5-2.5v5L7 19.5V21l5-1.5 5 1.5v-1.5l-3-1.5v-5l8.5 2.5z"
          fill={`url(#${gold})`}
          stroke="#0B3D2C"
          strokeWidth="0.4"
        />
      </g>
    </svg>
  );
}
