import { StatusBadge } from "./ui/badge.tsx";
import { NativeSelect } from "./ui/select.tsx";
import { Textarea } from "./ui/input.tsx";
import {
  fieldClasses,
  formGridClasses,
  fieldErrorClasses,
} from "./ui/form-section.tsx";
import { Alert, FormField, InfoTip, Input } from "./ui/index.ts";
import { useRef } from "react";
import {
  ALLOWED_REMOTE_BUILDER_CREDENTIAL_KEYS,
  validateRemoteBuilder,
  type PodLayoutIssue,
  type PoolRemoteBuilder,
} from "../../packages/control/store/runner-resources.ts";
import { remoteBuilderLabels } from "./dashboard-labels.ts";
import { ActionButton } from "./ui/icon-button.tsx";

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
  const endpointError = (field: string) =>
    errors[field] ?? liveIssues.find((issue) => issue.field === field)?.message;
  const buildkitError = endpointError("remoteBuilder.buildkitHost");
  const dockerError = endpointError("remoteBuilder.dockerHost");
  const otherIssues = liveIssues.filter(
    (issue) =>
      issue.field !== "remoteBuilder.buildkitHost" &&
      issue.field !== "remoteBuilder.dockerHost",
  );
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
      <strong>
        Remote builder <InfoTip text={remoteBuilderLabels.noLocalDockerNote} />
      </strong>
      <div className={formGridClasses}>
        <FormField
          label={remoteBuilderLabels.buildkitHostLabel}
          htmlFor={`${idPrefix}-buildkit-host`}
          error={buildkitError}
          help={remoteBuilderLabels.buildkitHostHint}
        >
          <Input
            id={`${idPrefix}-buildkit-host`}
            name="remoteBuilderBuildkitHost"
            value={draft.buildkitHost}
            disabled={disabled}
            autoComplete="off"
            placeholder="tcp://buildkit.internal:1234"
            aria-invalid={buildkitError ? true : undefined}
            aria-describedby={
              buildkitError
                ? `${idPrefix}-buildkit-host-error ${idPrefix}-buildkit-host-help`
                : `${idPrefix}-buildkit-host-help`
            }
            onChange={(event) =>
              onChange({ ...draft, buildkitHost: event.target.value })
            }
          />
        </FormField>

        <FormField
          label={remoteBuilderLabels.dockerHostLabel}
          htmlFor={`${idPrefix}-docker-host`}
          error={dockerError}
          help={remoteBuilderLabels.dockerHostHint}
        >
          <Input
            id={`${idPrefix}-docker-host`}
            name="remoteBuilderDockerHost"
            value={draft.dockerHost}
            disabled={disabled}
            autoComplete="off"
            placeholder="tcp://builder.internal:2376"
            aria-invalid={dockerError ? true : undefined}
            aria-describedby={
              dockerError
                ? `${idPrefix}-docker-host-error ${idPrefix}-docker-host-help`
                : `${idPrefix}-docker-host-help`
            }
            onChange={(event) =>
              onChange({ ...draft, dockerHost: event.target.value })
            }
          />
        </FormField>
      </div>

      <div className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>
            {remoteBuilderLabels.credentialsHeading}{" "}
            <InfoTip text={remoteBuilderLabels.credentialsHint} />
          </strong>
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
              <ActionButton
                size="sm"
                variant="destructive"
                icon="delete"
                disabled={disabled}
                aria-label={remoteBuilderLabels.clearBuilder}
                onClick={() => onChange(emptyRemoteBuilderDraft())}
              >
                {remoteBuilderLabels.clearBuilder}
              </ActionButton>
            )}
          </div>
        </div>

        {draft.keepCredentialKeys.length > 0 && (
          <div className="grid gap-1">
            <span className="text-[var(--muted)]">
              {remoteBuilderLabels.savedCredentialsLabel}
            </span>
            <div className="flex flex-wrap gap-1">
              {draft.keepCredentialKeys.map((key) => (
                <StatusBadge key={key} wrap>
                  <code>{key}</code>{" "}
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    icon="close"
                    disabled={disabled}
                    aria-label={`Remove ${key}`}
                    onClick={() =>
                      onChange({
                        ...draft,
                        keepCredentialKeys: draft.keepCredentialKeys.filter(
                          (entry) => entry !== key,
                        ),
                      })
                    }
                  >
                    Remove
                  </ActionButton>
                </StatusBadge>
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
              <div className={formGridClasses}>
                <label
                  className={fieldClasses}
                  htmlFor={`${idPrefix}-cred-key-${row.id}`}
                >
                  {remoteBuilderLabels.variableLabel}
                  <NativeSelect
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
                  </NativeSelect>
                </label>

                <label
                  className={fieldClasses}
                  htmlFor={`${idPrefix}-cred-val-${row.id}`}
                >
                  {isReplacing
                    ? `New secret value for ${row.key}`
                    : remoteBuilderLabels.valueLabel}
                  {isMultiline ? (
                    <Textarea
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
                    <Input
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
                <ActionButton
                  size="sm"
                  variant="destructive"
                  icon="delete"
                  disabled={disabled}
                  aria-label={`Remove builder credential ${row.key || index + 1}`}
                  onClick={() =>
                    onChange({
                      ...draft,
                      credentialRows: draft.credentialRows.filter(
                        (entry) => entry.id !== row.id,
                      ),
                    })
                  }
                >
                  Remove builder credential
                </ActionButton>
              </div>
            </div>
          );
        })}

        {credentialsError && <Alert tone="critical">{credentialsError}</Alert>}
        {otherIssues.length > 0 && (
          <ul className={fieldErrorClasses} role="alert">
            {otherIssues.map((issue) => (
              <li key={`${issue.field}:${issue.message}`}>{issue.message}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
