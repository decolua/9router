"use client";

import { motion } from "framer-motion";
import PropTypes from "prop-types";

const SPRING = { type: "spring", stiffness: 320, damping: 26, mass: 0.85 };

// Interactive Agentopia Hub mascot inspired by Agentopia's /immigration bot.
// States: "idle" | "password" (hands cover eyes) | "error" | "happy"
export default function HubMascot({ state = "idle" }) {
  const isPassword = state === "password";
  const isError = state === "error";
  const isHappy = state === "happy";

  return (
    <div className="flex justify-center mb-1" aria-hidden="true">
      <motion.svg
        viewBox="0 0 140 108"
        width="132"
        height="102"
        animate={
          isError
            ? { x: [0, -6, 6, -4, 4, 0] }
            : isHappy
            ? { y: [0, -6, 0] }
            : { y: [0, -3, 0] }
        }
        transition={
          isError
            ? { duration: 0.45 }
            : isHappy
            ? { duration: 0.6, ease: "easeOut" }
            : { duration: 3.4, repeat: Infinity, ease: "easeInOut" }
        }
      >
        <defs>
          <linearGradient id="hub-bot-body" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#3c4c63" />
            <stop offset="100%" stopColor="#222a3b" />
          </linearGradient>
          <linearGradient id="hub-bot-visor" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#172033" />
            <stop offset="100%" stopColor="#0f1726" />
          </linearGradient>
        </defs>

        {/* Antenna */}
        <line
          x1="70"
          y1="22"
          x2="70"
          y2="10"
          stroke="#7c8da6"
          strokeWidth="3.5"
          strokeLinecap="round"
        />
        <motion.circle
          cx="70"
          cy="8"
          r="5"
          fill={isError ? "#ffad42" : isHappy ? "#00F5D4" : "#00E5FF"}
          animate={{ scale: isPassword ? 0.85 : [1, 1.2, 1], opacity: [0.85, 1, 0.85] }}
          transition={{ duration: 2.2, repeat: Infinity, ease: "easeInOut" }}
        />

        {/* Mini torso */}
        <rect
          x="38"
          y="84"
          width="64"
          height="24"
          rx="12"
          fill="url(#hub-bot-body)"
          stroke="#4c607c"
          strokeWidth="1.5"
        />
        <circle
          cx="70"
          cy="96"
          r="4"
          fill={isHappy ? "#00F5D4" : "#00E5FF"}
          opacity="0.85"
        />

        {/* Ears */}
        <rect x="22" y="42" width="10" height="26" rx="5" fill="#526580" />
        <rect x="108" y="42" width="10" height="26" rx="5" fill="#526580" />

        {/* Rounded voxel head */}
        <g>
          <rect
            x="30"
            y="22"
            width="80"
            height="64"
            rx="20"
            fill="url(#hub-bot-body)"
            stroke="#627898"
            strokeWidth="2"
          />
          <rect
            x="40"
            y="34"
            width="60"
            height="36"
            rx="12"
            fill="url(#hub-bot-visor)"
            stroke={isError ? "#ffad42" : "#00E5FF"}
            strokeOpacity="0.6"
            strokeWidth="1.6"
          />

          {/* Brows */}
          <motion.path
            d="M49 43 Q55 41 61 43"
            fill="none"
            stroke="#8ad8ff"
            strokeWidth="2.2"
            strokeLinecap="round"
            animate={{ y: isError ? -2 : 0, rotate: isError ? -10 : 0 }}
            transition={SPRING}
          />
          <motion.path
            d="M79 43 Q85 41 91 43"
            fill="none"
            stroke="#8ad8ff"
            strokeWidth="2.2"
            strokeLinecap="round"
            animate={{ y: isError ? -2 : 0, rotate: isError ? 10 : 0 }}
            transition={SPRING}
          />

          {/* Eyes */}
          <motion.g
            animate={{ scaleY: isPassword ? 0.2 : 1 }}
            style={{ originY: "51px" }}
            transition={SPRING}
          >
            <ellipse
              cx="55"
              cy="51"
              rx="5.5"
              ry="6"
              fill={isError ? "#ffad42" : "#00E5FF"}
            />
            <ellipse
              cx="85"
              cy="51"
              rx="5.5"
              ry="6"
              fill={isError ? "#ffad42" : "#00E5FF"}
            />
            <circle cx="57" cy="49" r="1.8" fill="#EAEFF2" />
            <circle cx="87" cy="49" r="1.8" fill="#EAEFF2" />
          </motion.g>

          {/* Mouth */}
          {isError ? (
            <path
              d="M60 66 Q70 57 80 66"
              fill="none"
              stroke="#ffad42"
              strokeWidth="2.6"
              strokeLinecap="round"
            />
          ) : isHappy ? (
            <path
              d="M58 60 Q70 70 82 60"
              fill="none"
              stroke="#00F5D4"
              strokeWidth="2.8"
              strokeLinecap="round"
            />
          ) : (
            <path
              d="M62 63 L78 63"
              fill="none"
              stroke="#58e6ff"
              strokeWidth="2.4"
              strokeLinecap="round"
            />
          )}

          {/* Blush when happy */}
          <motion.ellipse
            cx="46"
            cy="59"
            rx="4.5"
            ry="2.5"
            fill="#00F5D4"
            animate={{ opacity: isHappy ? 0.85 : 0 }}
            transition={SPRING}
          />
          <motion.ellipse
            cx="94"
            cy="59"
            rx="4.5"
            ry="2.5"
            fill="#00F5D4"
            animate={{ opacity: isHappy ? 0.85 : 0 }}
            transition={SPRING}
          />
        </g>

        {/* Left hand (slides up over eyes during password input) */}
        <motion.g
          animate={
            isPassword
              ? { x: 18, y: -38, rotate: -12 }
              : { x: 0, y: 0, rotate: 0 }
          }
          transition={SPRING}
        >
          <rect
            x="24"
            y="80"
            width="24"
            height="22"
            rx="9"
            fill="#465874"
            stroke="#7d95b5"
            strokeWidth="1.6"
          />
          <rect x="29" y="86" width="14" height="5" rx="2.5" fill="#00E5FF" opacity="0.65" />
        </motion.g>

        {/* Right hand */}
        <motion.g
          animate={
            isPassword
              ? { x: -18, y: -38, rotate: 12 }
              : { x: 0, y: 0, rotate: 0 }
          }
          transition={SPRING}
        >
          <rect
            x="92"
            y="80"
            width="24"
            height="22"
            rx="9"
            fill="#465874"
            stroke="#7d95b5"
            strokeWidth="1.6"
          />
          <rect x="97" y="86" width="14" height="5" rx="2.5" fill="#00E5FF" opacity="0.65" />
        </motion.g>
      </motion.svg>
    </div>
  );
}

HubMascot.propTypes = {
  state: PropTypes.oneOf(["idle", "password", "error", "happy"]),
};
