export function InfoTip({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <span
      className="analytics-help"
      tabIndex={0}
      role="img"
      aria-label={text}
      title={text}
    >
      ?
    </span>
  );
}

export function MissingDash({ reason = "Not reported" }: { reason?: string }) {
  return (
    <span className="muted" title={reason} aria-label={reason}>
      —
    </span>
  );
}
