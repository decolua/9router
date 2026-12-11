import PropTypes from "prop-types";
import { CAPACITY_META } from "@/shared/constants/models";
import { formatTokenLimit } from "@/shared/utils/modelTokenLimits";

// "· ctx 200k max 64k"; a limit nothing states for this model shows as "-".
// The dot separates it from the capability badges, so it needs one to be shown.
export default function ModelLimits({ caps, limits, className = "" }) {
  const hasBadges = Object.keys(CAPACITY_META).some((key) => caps?.[key]);
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap ${className}`}>
      {hasBadges && <span className="font-bold">·</span>}
      <span>ctx {formatTokenLimit(limits?.contextWindow)}</span>
      <span>max {formatTokenLimit(limits?.maxOutput)}</span>
    </span>
  );
}

ModelLimits.propTypes = {
  caps: PropTypes.object,
  limits: PropTypes.shape({
    contextWindow: PropTypes.number,
    maxOutput: PropTypes.number,
  }),
  className: PropTypes.string,
};
