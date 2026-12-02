import { z } from "zod";
import type { Provider } from "./agent-settings.js";

export const ValidationFindingSchema = z.object({
  requirement: z.string().trim().min(1).max(2000),
  status: z.enum(["implemented", "partial", "missing", "unverified"]),
  evidence: z.string().trim().min(1).max(4000),
  files: z.array(z.string().min(1)).max(20),
}).strict();

export const ValidationOutputSchema = z.object({
  documents: z.array(z.object({
    documentId: z.string().uuid(),
    findings: z.array(ValidationFindingSchema).min(1),
  }).strict()),
}).strict();

export type ValidationFinding = z.infer<typeof ValidationFindingSchema>;
export type ValidationDocument = {
  id: string;
  title: string;
  sectionId: string;
  section: string;
  findings: ValidationFinding[];
};

export type ValidationReport = {
  provider: Provider;
  checkedAt: string;
  specificationHash: string;
  sourceHash: string;
  documents: ValidationDocument[];
};

export type ValidationView =
  | { status: "idle" | "running" | "cancelled" }
  | { status: "failed"; error: string }
  | { status: "completed"; report: ValidationReport; stale: boolean };
