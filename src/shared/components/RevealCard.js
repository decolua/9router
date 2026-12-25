"use client";

import { motion, useReducedMotion } from "motion/react";

// Card entrance + restrained hover for workbench surfaces.
// Transform + opacity only, single easing, no looping motion.
export default function RevealCard({ children, className = "", delay = 0, as = "div", ...rest }) {
  const reduce = useReducedMotion();
  const Tag = motion[as] || motion.div;
  if (reduce) {
    const Plain = as;
    return <Plain className={className} {...rest}>{children}</Plain>;
  }
  return (
    <Tag
      className={`motion-card ${className}`}
      initial={{ opacity: 0, y: 8 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.15 }}
      transition={{ duration: 0.3, delay, ease: [0.22, 1, 0.36, 1] }}
      whileHover={{ y: -2 }}
      {...rest}
    >
      {children}
    </Tag>
  );
}
