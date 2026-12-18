import type { ReactNode } from "react";

export function SiteHeader() {
  return (
    <header className="brand-bar">
      <p className="brand-word">
        AllShare<span className="brand-dot">.</span>
      </p>
      <p className="brand-note">共有ワークスペース</p>
    </header>
  );
}

export default function AuthShell({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="page-shell">
      <SiteHeader />
      <main className="auth-main">
        <section className="auth-section" aria-labelledby="auth-title">
          <h1 id="auth-title" className="auth-title">
            {title}
          </h1>
          {description ? <p className="auth-desc">{description}</p> : null}
          {children}
        </section>
        <aside aria-hidden="true" className="auth-aside">
          <div className="aside-sheet aside-sheet-a" />
          <div className="aside-sheet aside-sheet-b" />
          <div className="aside-ring" />
          <div className="aside-bar" />
        </aside>
      </main>
    </div>
  );
}
