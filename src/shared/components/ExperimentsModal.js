"use client";

import PropTypes from "prop-types";
import dynamic from "next/dynamic";
import Modal from "./Modal";

// Heavy experiments workbench (motion, full component barrel, model picker)
// loads only when the floating menu is opened, not on every dashboard page.
const ExperimentsClient = dynamic(
  () => import("@/app/(dashboard)/dashboard/experiments/ExperimentsClient"),
  { ssr: false, loading: () => (
    <div className="flex min-h-[320px] w-full items-center justify-center">
      <div className="st-panel" style={{ padding: "24px 32px" }}>Loading experiments…</div>
    </div>
  ) },
);

// Same floating treatment as ChangelogModal: the experimental switches open
// in a dialog instead of navigating away from the current menu.
export default function ExperimentsModal({ isOpen, onClose }) {
  if (!isOpen) return null;

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Experimental features" size="full" footer={null}>
      <ExperimentsClient />
    </Modal>
  );
}

ExperimentsModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
};
