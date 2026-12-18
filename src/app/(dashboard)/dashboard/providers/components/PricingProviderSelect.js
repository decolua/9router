"use client";

import { useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import { Select } from "@/shared/components";

const AUTO_VALUE = "__auto__";

// Offers catalog provider ids synced into model-catalog.json. The value is
// optional: leaving it on Auto lets pricingRepo infer the provider from baseUrl.
export default function PricingProviderSelect({ isOpen, value, onChange }) {
  const [pricingProviders, setPricingProviders] = useState([]);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    fetch("/api/models/catalog-sync", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active) return;
        const providers = data?.catalog?.pricingProviders;
        if (Array.isArray(providers)) setPricingProviders(providers);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [isOpen]);

  const options = useMemo(() => {
    const names = new Set(pricingProviders);
    if (value) names.add(value);
    return [
      { value: AUTO_VALUE, label: "Auto-detect from Base URL" },
      ...[...names].sort().map((provider) => ({ value: provider, label: provider })),
    ];
  }, [pricingProviders, value]);

  return (
    <Select
      label="Pricing provider (optional)"
      placeholder="Select pricing provider"
      hint="Catalog provider used for cost estimates. Auto infers it from the Base URL; options come from the synced model catalog."
      options={options}
      value={value || AUTO_VALUE}
      onChange={(e) => onChange(e.target.value === AUTO_VALUE ? "" : e.target.value)}
    />
  );
}

PricingProviderSelect.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  value: PropTypes.string,
  onChange: PropTypes.func.isRequired,
};
