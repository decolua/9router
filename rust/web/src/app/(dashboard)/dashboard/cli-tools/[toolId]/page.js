import { notFound, useParams } from "@/navigation.jsx";
import { CLI_TOOLS } from "@/shared/constants/cliTools";
import ToolDetailClient from "./ToolDetailClient";

export default function ToolDetailPage() {
  const { toolId } = useParams();
  if (!Object.hasOwn(CLI_TOOLS, toolId)) return notFound();
  const machineId = "";
  return <ToolDetailClient toolId={toolId} machineId={machineId} />;
}
