import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { ProjectChooser, ProjectsDialog, type ProjectList } from '../features/projects/ProjectsDialog';
import { useNativeFileMenu, type ProjectAction } from '../features/projects/project-actions';
import { Heading } from '../components/ui/Typography';
import { Button } from '../components/ui/Button';
import { ErrorState, LoadingState } from '../components/patterns/Feedback';
import { useDesktopGuards } from './useDesktopGuards';

function ProjectSetup() {
  const [error, setError] = useState('');
  const [mode, setMode] = useState<"new" | "open">("new");
  const [pending, setPending] = useState(false);
  const [recent, setRecent] = useState(false);
  const open = (action: ProjectAction) => {
    if (pending || recent) return;
    if (action === "recent") setRecent(true);
    else setMode(action);
  };
  useNativeFileMenu(open);
  useDesktopGuards('All changes saved', async () => true, setError);
  return <main className="project-setup"><section className="projects-dialog project-setup-panel">
    <Heading level={1}>open-template</Heading>
    {error && <ErrorState>{error}</ErrorState>}
    <ProjectChooser key={mode} mode={mode} onModeChange={setMode} onPending={setPending} />
    {recent && <ProjectsDialog mode="recent" onClose={() => setRecent(false)} />}
  </section></main>;
}
export function ProjectGate({ children }: { children: ReactNode }) {
  const [selected, setSelected] = useState<boolean | null>(null);
  const [error, setError] = useState('');
  useEffect(() => { void api<ProjectList>('/projects').then(result => setSelected(!!result.current)).catch(error => setError(error.message)); }, []);
  if (error) return <main className="project-setup"><ErrorState>{error}</ErrorState><Button onClick={() => location.reload()}>Retry</Button></main>;
  if (selected === null) return <LoadingState>Opening open-template…</LoadingState>;
  return selected ? children : <ProjectSetup />;
}
