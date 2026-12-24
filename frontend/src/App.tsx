import { HealthPanel } from './components/HealthPanel';

export function App() {
  return (
    <main className="app-shell">
      <header className="app-header">
        <p className="app-eyebrow">Non-commercial fan project</p>
        <h1 className="app-title">Secret Wars: Battleworld</h1>
        <p className="app-subtitle">Repo &amp; DevOps skeleton — gameplay arrives in a later slice.</p>
      </header>

      <HealthPanel />

      <footer className="app-footer">
        <p>
          Marvel characters are property of Marvel. This project is an unofficial, non-commercial fan
          work.
        </p>
      </footer>
    </main>
  );
}

export default App;
