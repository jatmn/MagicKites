export const agentTokenPreflightHint =
  "On save, the manager checks the token against the Buildkite organization, cluster and queue. " +
  "If it’s unverified, confirm the first runner registers before scaling out.";

export function PoolTokenWarnings({ warnings }: { warnings: string[] }) {
  return <div className="notice" data-tone="warning" role="status">
    <ul>{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
  </div>;
}
