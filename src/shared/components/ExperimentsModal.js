"use client";

import PropTypes from "prop-types";
import Modal from "./Modal";
import ExperimentsClient from "@/app/(dashboard)/dashboard/experiments/ExperimentsClient";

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
