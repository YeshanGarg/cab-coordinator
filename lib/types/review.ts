export type RiskLevel =
  | "LOW"
  | "MEDIUM"
  | "HIGH"
  | "CRITICAL";

export type Verdict =
  | "APPROVED"
  | "APPROVED_WITH_CONDITIONS"
  | "HUMAN_REVIEW_REQUIRED"
  | "REJECTED";

export type Environment =
  | "DEVELOPMENT"
  | "STAGING"
  | "PRODUCTION";

export type AgentName =
  | "Orchestrator"
  | "Risk Analyst"
  | "Impact Analyst"
  | "Recovery Analyst"
  | "Red Team Analyst"
  | "Policy Engine"
  | "System";

export type MessageTransport = "BAND";

export interface ChangeRequest {
  title: string;
  description: string;
  diff: string;
  environment: Environment;
  githubUrl?: string;
}

export interface AgentFinding {
  agentName: AgentName;
  summary: string;
  confidence: number;
  evidence: string[];
}

export interface AgentMessage {
  from: AgentName;
  to: AgentName;
  message: string;
  via: MessageTransport;
  timestamp: string;
}

export interface HumanGate {
  required: boolean;
  status: "NOT_REQUIRED" | "PENDING";
  reason?: string;
}

export interface ReviewResult {
  reviewId: string;
  chatRoomId?: string;
  riskLevel: RiskLevel;
  verdict: Verdict;
  humanGate: HumanGate;
  collaborationLayer: MessageTransport;
  findings: AgentFinding[];
  messages: AgentMessage[];
}
