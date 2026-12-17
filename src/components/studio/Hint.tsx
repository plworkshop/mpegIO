// A section's "how it works": a small ⓘ next to its title that shows the explanation on
// hover or focus, so the panel stays clean but the help is one glance away.

import { Info } from "lucide-react";

export function Hint({ children, label = "How it works" }: { children: React.ReactNode; label?: string }) {
  return (
    <span className="hint">
      <button type="button" className="hint-dot" aria-label={label}>
        <Info size={13} />
      </button>
      <span className="hint-pop" role="tooltip">
        {children}
      </span>
    </span>
  );
}

/** A panel section's title row: title, optional detail on the right, optional hint. */
export function SectionHead({ title, meta, hint }: { title: string; meta?: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="section-head">
      <h3>{title}</h3>
      {meta !== undefined && <span className="section-meta">{meta}</span>}
      {hint && <Hint>{hint}</Hint>}
    </div>
  );
}
