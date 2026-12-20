import type { ReactNode } from "react";
import { BRAND } from "../brand";

/** Standard page frame: breadcrumb, title, intro, content. */
export function Page({ crumb, title, intro, children, aside }: { crumb: string; title: string; intro?: ReactNode; children?: ReactNode; aside?: ReactNode }) {
  return (
    <div className="page">
      <div className="crumbs"><span>{BRAND.name}</span><i>/</i><b>{crumb}</b>{aside && <span className="grow" />}{aside}</div>
      <h1>{title}</h1>
      {intro && <p className="intro">{intro}</p>}
      {children}
    </div>
  );
}

export function Soon({ crumb, title, intro, plan }: { crumb: string; title: string; intro: ReactNode; plan: string[] }) {
  return (
    <Page crumb={crumb} title={title} intro={intro}>
      <section className="card plan-card">
        <header className="card-head"><span>Planned</span><span className="badge soft">Next release</span></header>
        <ul>
          {plan.map((p) => <li key={p}>{p}</li>)}
        </ul>
        <p className="footnote">Not built yet — nothing on this page runs.</p>
      </section>
    </Page>
  );
}
