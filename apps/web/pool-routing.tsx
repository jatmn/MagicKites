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
      GitHub Actions dispatch is unavailable in this version. Choose Fixed or Activity scaling.
      Upgrade all standby and rollback managers to a version supporting GitHub-only pools before saving.
    </span>}
    {value === "shared" && <span className="muted field-hint">
      Shared pools currently run Buildkite jobs only.
    </span>}
  </label>;
}
