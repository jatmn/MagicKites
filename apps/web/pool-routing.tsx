import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";

export function PoolRouting({
  value,
  onChange,
  disabled,
}: {
  value: RoutingBackendId;
  onChange: (next: RoutingBackendId) => void;
  disabled?: boolean;
}) {
  return (
    <label className="field">
      Job routing
      <select
        name="routingBackend"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as RoutingBackendId)}
      >
        <option value="buildkite">Buildkite</option>
        <option value="github">GitHub Actions</option>
        <option value="shared">Shared (Buildkite and GitHub Actions)</option>
      </select>
      {value !== "buildkite" && (
        <span className="muted field-hint">
          Pin an image built with the github-actions-runner target and configure
          the HTTPS manager URL. Queue scaling counts eligible jobs and running
          work.
        </span>
      )}
    </label>
  );
}
