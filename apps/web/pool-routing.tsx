import type { RoutingBackendId } from "../../packages/control/store/contracts.ts";

export function PoolRouting({ value, onChange, disabled }: {
  value: RoutingBackendId;
  onChange: (next: RoutingBackendId) => void;
  disabled?: boolean;
}) {
  return <label className="field">Job routing
    <select name="routingBackend" value={value} disabled={disabled}
      onChange={(event) => onChange(event.target.value as RoutingBackendId)}>
      <option value="buildkite">Buildkite</option>
      <option value="github">GitHub Actions</option>
      <option value="shared">Shared (Buildkite and GitHub Actions)</option>
    </select>
    {value === "github" && <span className="muted field-hint">
      You can save this pool now. GitHub Actions dispatch is unavailable in this version.
    </span>}
    {value === "shared" && <span className="muted field-hint">
      Shared pools currently run Buildkite jobs only.
    </span>}
  </label>;
}
