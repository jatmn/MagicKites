import { useRef } from "react";
import {
  ALLOWED_REMOTE_BUILDER_CREDENTIAL_KEYS,
  validateRemoteBuilder,
  type PodLayoutIssue,
  type PoolRemoteBuilder,
} from "../../packages/control/store/runner-resources.ts";
import { remoteBuilderLabels } from "./dashboard-labels.ts";
import { ActionButton, IconButton } from "./ui/icon-button.tsx";

export interface RemoteBuilderCredentialRow {
  id: number;
  key: string;
  value: string;
}

export interface RemoteBuilderDraft {
  dockerHost: string;
  buildkitHost: string;
  keepCredentialKeys: string[];
  credentialRows: RemoteBuilderCredentialRow[];
}

const multilineCredentialKeys = new Set<string>([
  "BUILDKIT_TLS_CA",
  "BUILDKIT_TLS_CERT",
  "BUILDKIT_TLS_KEY",
  "DOCKER_TLS_CA",
  "DOCKER_TLS_CERT",
  "DOCKER_TLS_KEY",
  "DOCKER_AUTH_CONFIG",
  "BUILDX_BUILDER_SSH_KEY",
  "BUILDX_BUILDER_KNOWN_HOSTS",
]);

export function emptyRemoteBuilderDraft(): RemoteBuilderDraft {
  return {
    dockerHost: "",
    buildkitHost: "",
    keepCredentialKeys: [],
    credentialRows: [],
  };
}

export function remoteBuilderDraftFromConfig(
  builder?: PoolRemoteBuilder | null,
): RemoteBuilderDraft {
  if (!builder) return emptyRemoteBuilderDraft();
  return {
    dockerHost: builder.dockerHost ?? "",
    buildkitHost: builder.buildkitHost ?? "",
    keepCredentialKeys: [...(builder.credentialKeys ?? [])],
    credentialRows: [],
  };
}

export function buildRemoteBuilderPayload(
  draft: RemoteBuilderDraft,
): PoolRemoteBuilder | null {
  const dockerHost = draft.dockerHost.trim();
  const buildkitHost = draft.buildkitHost.trim();
  const credentials: Record<string, string> = {};
  for (const row of draft.credentialRows) {
    const key = row.key.trim();
    if (!key && !row.value) continue;
    if (key) credentials[key] = row.value;
  }
  const keepCredentialKeys = [...new Set(draft.keepCredentialKeys)].filter(
    (key) => !Object.hasOwn(credentials, key),
  );
  if (
    !dockerHost &&
    !buildkitHost &&
    Object.keys(credentials).length === 0 &&
    keepCredentialKeys.length === 0
  ) {
    return null;
  }
  return {
    ...(dockerHost ? { dockerHost } : {}),
    ...(buildkitHost ? { buildkitHost } : {}),
    ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
    ...(keepCredentialKeys.length > 0 ? { keepCredentialKeys } : {}),
  };
}

export function validateRemoteBuilderDraft(
  draft: RemoteBuilderDraft,
): PodLayoutIssue[] {
  const issues: PodLayoutIssue[] = [];
  const seenKeys = new Set<string>();
  for (const row of draft.credentialRows) {
    const key = row.key.trim();
    if (!key && !row.value) continue;
    if (!key) {
      issues.push({
        field: "remoteBuilder.credentials",
        code: "invalid-remote-builder",
        message: "Choose a credential variable name for each builder secret.",
      });
      break;
    }
    if (!row.value) {
      issues.push({
        field: "remoteBuilder.credentials",
        code: "invalid-remote-builder",
        message: `Enter a secret value for ${key}, or remove the row.`,
      });
      break;
    }
    if (seenKeys.has(key)) {
      issues.push({
        field: "remoteBuilder.credentials",
        code: "invalid-remote-builder",
        message: `Credential variable "${key}" is listed more than once.`,
      });
      break;
    }
    seenKeys.add(key);
  }
  const payload = buildRemoteBuilderPayload(draft);
  if (payload) {
    for (const issue of validateRemoteBuilder(payload)) {
      if (
        !issues.some(
          (existing) =>
            existing.field === issue.field &&
            existing.message === issue.message,
        )
      ) {
        issues.push(issue);
      }
    }
  }
  return issues;
}

export function RemoteBuilderFields({
  draft,
  disabled = false,
  errors = {},
  idPrefix = "remote-builder",
  onChange,
}: {
  draft: RemoteBuilderDraft;
  disabled?: boolean;
  errors?: Partial<Record<string, string>>;
  idPrefix?: string;
  onChange: (next: RemoteBuilderDraft) => void;
}) {
  const nextRowId = useRef(
    draft.credentialRows.reduce((max, row) => Math.max(max, row.id), 0) + 1,
  );
  const liveIssues = validateRemoteBuilderDraft(draft);
  const hasAnyValue = Boolean(
    draft.dockerHost.trim() ||
    draft.buildkitHost.trim() ||
    draft.keepCredentialKeys.length > 0 ||
    draft.credentialRows.length > 0,
  );
  const buildkitError = errors["remoteBuilder.buildkitHost"];
  const dockerError = errors["remoteBuilder.dockerHost"];
  const credentialsError =
    errors["remoteBuilder.credentials"] ??
    errors["remoteBuilder.keepCredentialKeys"];
  const usedCredentialKeys = new Set<string>([
    ...draft.keepCredentialKeys,
    ...draft.credentialRows.map((row) => row.key),
  ]);
  const unusedCredentialKeys = ALLOWED_REMOTE_BUILDER_CREDENTIAL_KEYS.filter(
    (key) => !usedCredentialKeys.has(key),
  );

  function updateRow(id: number, patch: Partial<RemoteBuilderCredentialRow>) {
    onChange({
      ...draft,
      credentialRows: draft.credentialRows.map((row) =>
        row.id === id ? { ...row, ...patch } : row,
      ),
    });
  }

  function addCredentialRow() {
    const nextKey = unusedCredentialKeys[0];
    if (!nextKey) return;
    onChange({
      ...draft,
      credentialRows: [
        ...draft.credentialRows,
        { id: nextRowId.current++, key: nextKey, value: "" },
      ],
    });
  }

  return (
    <div className="grid gap-3">
      <p className="muted field-hint">
        {remoteBuilderLabels.noLocalDockerNote}
      </p>

      <div className="form-grid">
        <label className="field" htmlFor={`${idPrefix}-buildkit-host`}>
          {remoteBuilderLabels.buildkitHostLabel}
          <input
            id={`${idPrefix}-buildkit-host`}
            name="remoteBuilderBuildkitHost"
            value={draft.buildkitHost}
            disabled={disabled}
            autoComplete="off"
            placeholder="tcp://buildkit.internal:1234"
            aria-invalid={buildkitError ? true : undefined}
            aria-describedby={`${idPrefix}-buildkit-hint${buildkitError ? ` ${idPrefix}-buildkit-error` : ""}`}
            onChange={(event) =>
              onChange({ ...draft, buildkitHost: event.target.value })
            }
          />
          <span className="muted field-hint" id={`${idPrefix}-buildkit-hint`}>
            {remoteBuilderLabels.buildkitHostHint}
          </span>
          {buildkitError && (
            <span className="field-error" id={`${idPrefix}-buildkit-error`}>
              {buildkitError}
            </span>
          )}
        </label>

        <label className="field" htmlFor={`${idPrefix}-docker-host`}>
          {remoteBuilderLabels.dockerHostLabel}
          <input
            id={`${idPrefix}-docker-host`}
            name="remoteBuilderDockerHost"
            value={draft.dockerHost}
            disabled={disabled}
            autoComplete="off"
            placeholder="tcp://builder.internal:2376"
            aria-invalid={dockerError ? true : undefined}
            aria-describedby={`${idPrefix}-docker-hint${dockerError ? ` ${idPrefix}-docker-error` : ""}`}
            onChange={(event) =>
              onChange({ ...draft, dockerHost: event.target.value })
            }
          />
          <span className="muted field-hint" id={`${idPrefix}-docker-hint`}>
            {remoteBuilderLabels.dockerHostHint}
          </span>
          {dockerError && (
            <span className="field-error" id={`${idPrefix}-docker-error`}>
              {dockerError}
            </span>
          )}
        </label>
      </div>

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>{remoteBuilderLabels.credentialsHeading}</strong>
          <div className="flex flex-wrap items-center gap-1.5">
            <ActionButton
              icon="plus"
              variant="outline"
              disabled={disabled || unusedCredentialKeys.length === 0}
              className="!min-h-7 !px-2.5 !py-1 !text-xs"
              onClick={addCredentialRow}
            >
              {remoteBuilderLabels.addCredential}
            </ActionButton>
            {hasAnyValue && (
              <IconButton
                icon="delete"
                size="card"
                tone="danger"
                disabled={disabled}
                label={remoteBuilderLabels.clearBuilder}
                tooltip={remoteBuilderLabels.clearBuilder}
                onClick={() => onChange(emptyRemoteBuilderDraft())}
              />
            )}
          </div>
        </div>

        <p className="muted field-hint">
          {remoteBuilderLabels.credentialsHint}
        </p>

        {draft.keepCredentialKeys.length > 0 && (
          <div className="grid gap-1">
            <span className="muted field-hint">
              {remoteBuilderLabels.savedCredentialsLabel}
            </span>
            <div className="flex flex-wrap gap-1">
              {draft.keepCredentialKeys.map((key) => (
                <span key={key} className="badge">
                  <code>{key}</code>{" "}
                  <IconButton
                    icon="close"
                    size="row"
                    tone="ghost"
                    className="!h-5 !w-5"
                    disabled={disabled}
                    label={`Remove ${key}`}
                    tooltip={`Remove ${key}`}
                    onClick={() =>
                      onChange({
                        ...draft,
                        keepCredentialKeys: draft.keepCredentialKeys.filter(
                          (entry) => entry !== key,
                        ),
                      })
                    }
                  />
                </span>
              ))}
            </div>
          </div>
        )}

        {draft.credentialRows.map((row, index) => {
          const isMultiline = multilineCredentialKeys.has(row.key);
          const isReplacing = draft.keepCredentialKeys.includes(row.key);
          return (
            <div
              key={row.id}
              className="grid gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] p-2.5"
            >
              <div className="form-grid">
                <label
                  className="field"
                  htmlFor={`${idPrefix}-cred-key-${row.id}`}
                >
                  {remoteBuilderLabels.variableLabel}
                  <select
                    id={`${idPrefix}-cred-key-${row.id}`}
                    name={`remoteBuilderCredKey${index}`}
                    value={row.key}
                    disabled={disabled}
                    onChange={(event) =>
                      updateRow(row.id, { key: event.target.value })
                    }
                  >
                    {ALLOWED_REMOTE_BUILDER_CREDENTIAL_KEYS.map((key) => (
                      <option key={key} value={key}>
                        {key}
                      </option>
                    ))}
                  </select>
                </label>

                <label
                  className="field"
                  htmlFor={`${idPrefix}-cred-val-${row.id}`}
                >
                  {isReplacing
                    ? `New secret value for ${row.key}`
                    : remoteBuilderLabels.valueLabel}
                  {isMultiline ? (
                    <textarea
                      id={`${idPrefix}-cred-val-${row.id}`}
                      name={`remoteBuilderCredVal${index}`}
                      rows={3}
                      value={row.value}
                      disabled={disabled}
                      autoComplete="off"
                      placeholder={
                        row.key.endsWith("_KEY") ||
                        row.key.endsWith("_CERT") ||
                        row.key.endsWith("_CA")
                          ? "-----BEGIN ...-----"
                          : "Enter secret value"
                      }
                      onChange={(event) =>
                        updateRow(row.id, { value: event.target.value })
                      }
                    />
                  ) : (
                    <input
                      id={`${idPrefix}-cred-val-${row.id}`}
                      name={`remoteBuilderCredVal${index}`}
                      type="password"
                      value={row.value}
                      disabled={disabled}
                      autoComplete="new-password"
                      placeholder="Enter secret value"
                      onChange={(event) =>
                        updateRow(row.id, { value: event.target.value })
                      }
                    />
                  )}
                </label>
              </div>
              <div className="flex justify-end">
                <IconButton
                  icon="delete"
                  size="row"
                  tone="danger"
                  disabled={disabled}
                  label={`Remove builder credential ${row.key || index + 1}`}
                  tooltip="Remove builder credential"
                  onClick={() =>
                    onChange({
                      ...draft,
                      credentialRows: draft.credentialRows.filter(
                        (entry) => entry.id !== row.id,
                      ),
                    })
                  }
                />
              </div>
            </div>
          );
        })}

        {credentialsError && (
          <p className="field-error" role="alert">
            {credentialsError}
          </p>
        )}
        {liveIssues.length > 0 && (
          <ul className="field-error" role="alert">
            {liveIssues.map((issue) => (
              <li key={`${issue.field}:${issue.message}`}>{issue.message}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
