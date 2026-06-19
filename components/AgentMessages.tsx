import { AgentMessage } from "@/lib/types/review";

interface Props {
  messages: AgentMessage[];
}

export default function AgentMessages({
  messages,
}: Props) {
  return (
    <div className="space-y-3">
      {messages.map((message, index) => (
        <div
          key={index}
          className="border rounded p-3"
        >
          <p className="font-bold">
            {message.from} → {message.to}
          </p>

          <p>{message.message}</p>

          <p className="text-xs opacity-70 mt-1">
            {message.via} · {new Date(message.timestamp).toLocaleString()}
          </p>
        </div>
      ))}
    </div>
  );
}