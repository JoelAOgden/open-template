import { useEffect, useState } from "react";
import { X } from "lucide-react";
import type { ValidationProgress, ValidationReport, ValidationView } from "../../../shared/spec-validation";
import { providerLabel } from "../../../shared/agent-settings";
import { ErrorState, LoadingState } from "../../components/patterns/Feedback";
import { Actions, ViewHeader } from "../../components/patterns/View";
import { Button } from "../../components/ui/Button";
import { Dialog, useDialog } from "../../components/ui/Dialog";
import { StatusBadge } from "../../components/ui/StatusBadge";
import { Heading, Text } from "../../components/ui/Typography";
import { api } from "../../lib/api";
import { WorkshopRobot } from "../pipeline/WorkshopRobot";
import "./validation.css";

const endpoint = "/spec-validation";
const labels = { missing: "Missing", partial: "Partial", implemented: "Implemented" };
const failed = (error: unknown): ValidationView => ({ status: "failed", error: (error as Error).message });

function ReviewProgress({ reviewed, total, saved = false }: ValidationProgress & { saved?: boolean }) {
  const percent = saved ? 100 : Math.min(99, Math.round(reviewed / total * 100));
  return <div className="validation-progress">
    <progress aria-label="Specification review progress" value={percent} max={100} />
    <Text role="status" tone="muted">{reviewed} of {total} {total === 1 ? "document" : "documents"} reviewed · {percent}%</Text>
  </div>;
}

function ValidationResults({ report, stale }: { report: ValidationReport; stale: boolean }) {
  const counts = { missing: 0, partial: 0, implemented: 0 };
  const sections = new Map<string, { name: string; documents: ValidationReport["documents"] }>();
  for (const document of report.documents) {
    for (const finding of document.findings) counts[finding.status]++;
    const findings = document.findings.filter(finding => finding.status !== "implemented");
    if (!findings.length) continue;
    const section = sections.get(document.sectionId) ?? { name: document.section, documents: [] };
    section.documents.push({ ...document, findings });
    sections.set(document.sectionId, section);
  }
  return <>
    {stale
      ? <Text role="status" className="validation-stale">The specification or source has changed since this review. Run validation again for current results.</Text>
      : <ReviewProgress reviewed={report.documents.length} total={report.documents.length} saved />}
    <Text tone="muted">Reviewed by {providerLabel(report.provider)} · {new Date(report.checkedAt).toLocaleString()}</Text>
    <ul className="validation-counts" aria-label="Validation results">
      {Object.entries(counts).map(([status, count]) => <li key={status}><StatusBadge status={status}>{count} {labels[status as keyof typeof labels].toLowerCase()}</StatusBadge></li>)}
    </ul>
    {sections.size === 0 && <Text>The AI code review found all requirements implemented.</Text>}
    {[...sections].map(([id, section]) => <section key={id} className="validation-section" aria-labelledby={`validation-${id}`}>
      <Heading level={3} id={`validation-${id}`}>{section.name}</Heading>
      {section.documents.map(document => <div key={document.id}>
        <Heading level={4}>{document.title}</Heading>
        <ul className="validation-findings">
          {document.findings.map((finding, index) => <li key={index}>
            <div className="validation-finding-title">
              <StatusBadge status={finding.status}>{labels[finding.status]}</StatusBadge>
              <strong>{finding.requiredChange}</strong>
            </div>
            <Text tone="muted">{finding.requirement}</Text>
          </li>)}
        </ul>
      </div>)}
    </section>)}
  </>;
}

export function ValidationDialog({ onClose, onFix }: { onClose: () => void; onFix: (checkedAt: string) => Promise<void> }) {
  const dialog = useDialog();
  const [view, setView] = useState<ValidationView>();
  const [pending, setPending] = useState(false);
  const [fixing, setFixing] = useState(false);
  const [fixError, setFixError] = useState("");
  const running = view?.status === "running";
  const fixable = view?.status === "completed" && !view.stale &&
    view.report.documents.some(document => document.findings.some(finding => finding.status !== "implemented"));

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const current = await api<ValidationView>(endpoint);
        if (active) setView(current);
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
    setFixError("");
    setPending(true);
    try { setView(await api<ValidationView>(route, {})); }
    catch (error) { setView(failed(error)); }
    finally { setPending(false); }
  };
  const fix = async () => {
    if (!fixable || view.status !== "completed") return;
    setFixError("");
    setFixing(true);
    try { await onFix(view.report.checkedAt); }
    catch (error) { setFixError((error as Error).message); }
    finally { setFixing(false); }
  };

  return <Dialog ref={dialog} className="modal validation-dialog" aria-labelledby="spec-validation-title" onCancel={event => {
    event.preventDefault();
    if (!pending && !fixing) onClose();
  }}>
    <ViewHeader className="modal-heading">
      <Heading id="spec-validation-title">Specification validation</Heading>
      {running && <Button iconOnly aria-label="Close validation" disabled={pending} onClick={onClose}><X size={18} /></Button>}
    </ViewHeader>
    <Text tone="muted">The selected AI reviews the full specification against your source code and existing test code. This read-only review can take a while. The report lists changes needed to complete any partial or missing requirements.</Text>
    {!view && <LoadingState>Opening validation…</LoadingState>}
    {running && <div className="validation-review">
      <WorkshopRobot tool="lens" activity="inspect" />
      <LoadingState>{view.progress && view.progress.reviewed === view.progress.total
        ? "Preparing the report…" : "Reviewing the specification and project files…"}</LoadingState>
      {view.progress && <ReviewProgress {...view.progress} />}
    </div>}
    {view?.status === "failed" && <ErrorState>{view.error}</ErrorState>}
    {view?.status === "cancelled" && <Text role="status">Validation cancelled.</Text>}
    {view?.status === "completed" && <ValidationResults report={view.report} stale={view.stale} />}
    {fixError && <ErrorState>{fixError}</ErrorState>}
    <Actions className="validation-actions">
      {running ? <Button loading={pending} onClick={() => void action(`${endpoint}/cancel`)}>Cancel validation</Button> : <>
        <Button variant="quiet" disabled={pending || fixing} onClick={onClose}>Cancel</Button>
        <Button variant={fixable ? "secondary" : "primary"} loading={pending} disabled={!view || fixing} onClick={() => void action(endpoint)}>Validate</Button>
        {fixable && <Button variant="primary" loading={fixing} disabled={pending} onClick={() => void fix()}>Fix findings</Button>}
      </>}
    </Actions>
  </Dialog>;
}
