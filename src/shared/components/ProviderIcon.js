"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { getProviderIconSrc, markProviderIconMissing } from "@/shared/utils/providerIcon";

function resolveSrc(src, providerId) {
  if (providerId) return getProviderIconSrc(providerId);
  if (!src) return null;
  const m = String(src).match(/^\/providers\/([^/]+)\.png$/i);
  if (m) return getProviderIconSrc(m[1]);
  return src;
}

export default function ProviderIcon({
  src,
  providerId,
  alt,
  size = 32,
  className = "",
  fallbackText = "?",
  fallbackColor,
  framed = true,
}) {
  const effectiveSrc = resolveSrc(src, providerId);
  const [errored, setErrored] = useState(false);

  const innerSize = framed ? Math.max(12, Math.round(size * 0.78)) : size;

  if (!effectiveSrc || errored) {
    const fallback = (
      <span
        className={`inline-flex items-center justify-center font-bold ${className}`.trim()}
        style={{
          width: innerSize,
          height: innerSize,
          color: fallbackColor,
          fontSize: Math.max(10, Math.floor(innerSize * 0.38)),
        }}
      >
        {fallbackText}
      </span>
    );
    return framed ? (
      <span
        className={`provider-logo-frame inline-flex shrink-0 items-center justify-center ${className}`.trim()}
        style={{ width: size, height: size }}
      >
        {fallback}
      </span>
    ) : (
      fallback
    );
  }

  const icon = (
    <img
      src={effectiveSrc}
      alt={alt}
      width={innerSize}
      height={innerSize}
      className={`object-contain ${className || ""}`.trim()}
      loading="lazy"
      decoding="async"
      onError={() => {
        const m = effectiveSrc.match(/^\/providers\/([^/]+)\.png$/i);
        if (m) markProviderIconMissing(m[1]);
        if (providerId) markProviderIconMissing(providerId);
        setErrored(true);
      }}
    />
  );

  if (!framed) return icon;

  return (
    <span
      className={`provider-logo-frame inline-flex shrink-0 items-center justify-center ${className}`.trim()}
      style={{ width: size, height: size }}
    >
      {icon}
    </span>
  );
}

ProviderIcon.propTypes = {
  src: PropTypes.string,
  providerId: PropTypes.string,
  alt: PropTypes.string,
  size: PropTypes.number,
  className: PropTypes.string,
  fallbackText: PropTypes.string,
  fallbackColor: PropTypes.string,
  framed: PropTypes.bool,
};
