/**
 * Header Filter Store — Zustand-based reusable filter dropdown in Header.
 * Pages register options on mount, read value, unregister on unmount.
 */

import { create } from "zustand";

export const useHeaderFilterStore = create((set) => ({
  options: [],
  value: "",
  visible: false,

  setValue: (value) => set({ value }),

  register: (options = [], value = "") =>
    set({ visible: options.length > 0, options, value }),

  unregister: () => set({ visible: false, options: [], value: "" }),
}));
