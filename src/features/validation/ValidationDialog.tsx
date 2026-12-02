import { useEffect, useState } from "react";
import { X } from "lucide-react";
import type { ValidationReport, ValidationView } from "../../../shared/spec-validation";
import { providerLabel } from "../../../shared/agent-settings";
import { ErrorState, LoadingState } from "../../components/patterns/Feedback";
import { Actions, ViewHeader } from "../../components/patterns/View";
import { Button } from "../../components/ui/Button";
import { Dialog, useDialog } from "../../components/ui/Dialog";
import { StatusBadge } from "../../components/ui/StatusBadge";
import { Heading, Text } from "../../components/ui/Typography";
import { api } from "../../lib/api";
import "./validation.css";

const endpoint = "/spec-validation";
const labels = { missing: "Missing", partial: "Partial", unverified: "Unverified", implemented: "Implemented" };
const failed = (error: unknown): ValidationView => ({ status: "failed", error: (error as Error).message });

function ValidationResults({ report, stale, onOpenFile }: { report: ValidationReport; stale: boolean; onOpenFile: (file: string) => void }) {
  const [showImplemented, setShowImplemented] = useState(false);
  const counts = { missing: 0, partial: 0, unverified: 0, implemented: 0 };
  const sections = new Map<string, { name: string; documents: ValidationReport["documents"] }>();
  for (const document of report.documents) {
    for (const finding of document.findings) counts[finding.status]++;
    const findings = document.findings.filter(finding => showImplemented || finding.status !== "implemented");
    if (!findings.length) continue;
    const section = sections.get(document.sectionId) ?? { name: document.section, documents: [] };
    section.documents.push({ ...document, findings });
    sections.set(document.sectionId, section);
  }
  return <>
    {stale && <Text role="status" className="validation-stale">The specification or source has changed since this review. Run validation again for current results.</Text>}
    <Text tone="muted">Reviewed by {providerLabel(report.provider)} · {new Date(report.checkedAt).toLocaleString()}</Text>
    <ul className="validation-counts" aria-label="Validation results">
      {Object.entries(counts).map(([status, count]) => <li key={status}><StatusBadge status={status}>{count} {labels[status as keyof typeof labels].toLowerCase()}</StatusBadge></li>)}
    </ul>
    {counts.implemented > 0 && <Button variant="quiet" aria-pressed={showImplemented} onClick={() => setShowImplemented(!showImplemented)}>
      {showImplemented ? "Hide implemented findings" : "Show implemented findings"}
    </Button>}
    {sections.size === 0 && <Text>No gaps were reported in the source review.</Text>}
    {[...sections].map(([id, section]) => <section key={id} className="validation-section" aria-labelledby={`validation-${id}`}>
      <Heading level={3} id={`validation-${id}`}>{section.name}</Heading>
      {section.documents.map(document => <div key={document.id}>
        <Heading level={4}>{document.title}</Heading>
        <ul className="validation-findings">
          {document.findings.map((finding, index) => <li key={index}>
            <div className="validation-finding-title">
              <StatusBadge status={finding.status}>{labels[finding.status]}</StatusBadge>
              <strong>{finding.requirement}</strong>
            </div>
            <Text>{finding.evidence}</Text>
            {finding.files.length > 0 && <Actions>
              {finding.files.map(file => <Button variant="quiet" key={file} onClick={() => onOpenFile(file)}>{file}</Button>)}
            </Actions>}
          </li>)}
        </ul>
      </div>)}
    </section>)}
  </>;
}

export function ValidationDialog({ onClose, onOpenFile }: { onClose: () => void; onOpenFile: (file: string) => void }) {
  const dialog = useDialog();
  const [view, setView] = useState<ValidationView>();
  const [pending, setPending] = useState(false);
  const running = view?.status === "running";

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const current = await api<ValidationView>(endpoint);
        if (!active) return;
        const needsReview = current.status === "idle" || (current.status === "completed" && current.stale);
        const next = needsReview ? await api<ValidationView>(endpoint, {}) : current;
        if (active) setView(next);
      } catch (error) { if (active) setView(failed(error)); }
    };
    void load();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!running) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await api<ValidationView>(endpoint);
        if (!active) return;
        setView(next);
        if (next.status === "running") timer = setTimeout(poll, 900);
      } catch (error) { if (active) setView(failed(error)); }
    };
    timer = setTimeout(poll, 900);
    return () => { active = false; clearTimeout(timer); };
  }, [running]);

  const action = async (route: string) => {
    setPending(true);
    try { setView(await api<ValidationView>(route, {})); }
    catch (error) { setView(failed(error)); }
    finally { setPending(false); }
  };

  return <Dialog ref={dialog} className="modal validation-dialog" aria-labelledby="spec-validation-title" onCancel={event => { event.preventDefault(); onClose(); }}>
    <ViewHeader className="modal-heading">
      <Heading id="spec-validation-title">Specification validation</Heading>
      <Button iconOnly aria-label="Close validation" onClick={onClose}><X size={18} /></Button>
    </ViewHeader>
    <Text tone="muted">AI review of the current specification against project source. Runtime behavior is unverified where source alone cannot establish it.</Text>
    {(!view || running) && <LoadingState>{running ? "Reviewing the specification and project files…" : "Opening validation…"}</LoadingState>}
    {view?.status === "failed" && <ErrorState>{view.error}</ErrorState>}
    {view?.status === "cancelled" && <Text role="status">Validation cancelled.</Text>}
    {view?.status === "completed" && <ValidationResults key={view.report.checkedAt} report={view.report} stale={view.stale} onOpenFile={onOpenFile} />}
    {view && <Actions className="validation-actions">
      {running
        ? <Button loading={pending} onClick={() => void action(`${endpoint}/cancel`)}>Cancel validation</Button>
        : <Button variant="primary" loading={pending} onClick={() => void action(endpoint)}>Run validation again</Button>}
    </Actions>}
  </Dialog>;
}
