import DashboardLayout from "@/shared/components/layouts/DashboardLayout";

// Import the layout directly: the "@/shared/components" barrel re-exports every
// dialog and widget (and through them the whole provider/model registry), which
// would put ~400KB of tables into the chunk every dashboard page loads.
export default function DashboardRootLayout({ children }) {
  return <DashboardLayout>{children}</DashboardLayout>;
}
