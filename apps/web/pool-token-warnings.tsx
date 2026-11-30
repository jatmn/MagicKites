export function PoolTokenWarnings({ warnings }: { warnings: string[] }) {
  return <div className="notice" data-tone="warning" role="status">
    <ul>{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
  </div>;
}
