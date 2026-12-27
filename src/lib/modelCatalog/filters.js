import { makeKv } from "../db/helpers/kvStore.js";

export const discoveryFilters = makeKv("providerDiscoveryFilter");
