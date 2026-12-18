import { z } from "zod";
import type { Provider } from "./agent-settings.js";

const findingDetails = {
  requirement: z.string().trim().min(1).max(2000),
  evidence: z.string().trim().min(1).max(4000),
  files: z.array(z.string().min(1)).max(20),
};

export const ValidationFindingSchema = z.discriminatedUnion("status", [
  z.object({ ...findingDetails, status: z.literal("implemented"), requiredChange: z.null() }).strict(),
  z.object({
    ...findingDetails, status: z.enum(["partial", "missing"]),
    requiredChange: z.string().trim().min(1).max(4000),
  }).strict(),
]);

export const ValidationOutputSchema = z.object({
  documents: z.array(z.object({
    documentId: z.string().uuid(),
    findings: z.array(ValidationFindingSchema),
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
  version: 2;
  provider: Provider;
  checkedAt: string;
  specificationHash: string;
  sourceHash: string;
  documents: ValidationDocument[];
};

export type ValidationProgress = { reviewed: number; total: number };

export type ValidationView =
  | { status: "idle" | "cancelled" }
  | { status: "running"; progress?: ValidationProgress }
  | { status: "failed"; error: string }
  | { status: "completed"; report: ValidationReport; stale: boolean };
