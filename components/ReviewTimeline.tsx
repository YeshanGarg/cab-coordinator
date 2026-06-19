import { AgentFinding } from "@/lib/types/review";

interface Props {
  findings: AgentFinding[];
}

export default function ReviewTimeline({ findings }: Props) {
  return (
    <div className="space-y-4">
      {findings.map((finding, index) => (
        <div
          key={`${finding.agentName}-${index}`}
          className="border rounded p-4"
        >
          <h3 className="font-bold">
            {finding.agentName}
          </h3>

          <p>{finding.summary}</p>
        </div>
      ))}
    </div>
  );
}