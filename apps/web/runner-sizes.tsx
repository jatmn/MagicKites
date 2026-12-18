import { useQuery } from "@tanstack/react-query";
import { useId, useRef, useState, type FormEvent } from "react";
import {
  bytesPerMiB,
  parseRunnerSizeSettings,
  RUNNER_SIZE_PRESETS,
  type NamedRunnerSize,
  type RunnerSizeSettings,
  type RunnerSizeSettingsIssue,
} from "../../packages/control/store/runner-resources.ts";
import { formatCores, formatMemoryMiB } from "./format.ts";
import { queries } from "./queries.ts";
import { parseCpuCores, parseMemoryMiB } from "./runner-presets.ts";
import { setRunnerSizeCatalog } from "./runner-size-catalog.ts";
import {
  loadRunnerSizeCatalog,
  runnerSizesPath,
  type RunnerSizeSettingsView,
} from "./runner-size-settings.ts";
import { failure, send, type EditorSession } from "./settings.ts";
import {
  ActionButton,
  Alert,
  DataTable,
  EmptyState,
  FormField,
  FormSection,
  Input,
  Switch,
  UnavailableState,
} from "./ui/index.ts";

const sizeFieldLabels = {
  name: "Name",
  cpuMillis: "CPU (cores)",
  memoryMiB: "Memory (MB)",
  hiddenPresets: "Built-in sizes",
} as const;
type SizeField = "name" | "cpuMillis" | "memoryMiB";

const spec = (size: { cpuMillis: number; memoryMiB: number }) =>
  `${formatCores(size.cpuMillis / 1_000)} / ${formatMemoryMiB(size.memoryMiB)}`;

function presetSwitch(
  preset: { id: string; name: string },
  shown: boolean,
  disabled: boolean,
  toggle: (presetId: string, shown: boolean) => Promise<void>,
) {
  return (
    <Switch
      aria-label={`Show ${preset.name}`}
      checked={shown}
      disabled={disabled}
      onCheckedChange={(next) => void toggle(preset.id, next)}
    />
  );
}

function sizeActions(
  size: NamedRunnerSize & { index: number },
  disabled: boolean,
  edit: (index: number) => void,
  remove: (index: number) => Promise<void>,
) {
  return (
    <div className="flex flex-wrap justify-end gap-2">
      <ActionButton
        variant="outline"
        icon="edit"
        disabled={disabled}
        aria-label={`Edit ${size.name}`}
        onClick={() => edit(size.index)}
      >
        Edit
      </ActionButton>
      <ActionButton
        variant="destructive"
        icon="delete"
        disabled={disabled}
        aria-label={`Remove ${size.name}`}
        onClick={() => void remove(size.index)}
      >
        Remove
      </ActionButton>
    </div>
  );
}

/** Admin → Settings → Runner sizes. */
export default function RunnerSizes({ session }: { session: EditorSession }) {
  const view = useQuery(
    {
      queryKey: ["settings", "runner-sizes"],
      queryFn: ({ signal }) => loadRunnerSizeCatalog(signal),
      gcTime: 0,
    },
    queries,
  );
  if (view.isError)
    return (
      <UnavailableState
        message="Couldn’t read runner sizes."
        actionLabel="Retry"
        onAction={() => void view.refetch()}
      />
    );
  if (!view.data) return <EmptyState message="Loading runner sizes…" />;
  return <RunnerSizeEditor session={session} view={view.data} />;
}

export function RunnerSizeEditor({
  session,
  view,
}: {
  session: EditorSession;
  view: RunnerSizeSettingsView;
}) {
  const id = useId();
  const [editing, setEditing] = useState<{ index: number | null }>();
  const [fieldError, setFieldError] = useState<{
    field: SizeField;
    message: string;
  }>();
  const [message, setMessage] = useState<{ text: string; ok: boolean }>();
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const hidden = new Set<string>(view.hiddenPresets);

  /** Validate and save the whole document; returns the refusal to show, if any. */
  async function save(
    next: RunnerSizeSettings,
    done: string,
  ): Promise<RunnerSizeSettingsIssue | null> {
    const checked = parseRunnerSizeSettings(next, view.podCeiling);
    if ("issue" in checked) return checked.issue;
    if (busy.current) return null;
    busy.current = true;
    setPending(true);
    setMessage(undefined);
    try {
      const response = await send(runnerSizesPath, session, "PUT", {
        revision: view.revision,
        ...checked.value,
      }).catch(() => null);
      if (response?.ok) {
        const saved = (await response.json()) as RunnerSizeSettingsView;
        setRunnerSizeCatalog(saved);
        queries.setQueryData(["settings", "runner-sizes"], saved);
        setMessage({ text: done, ok: true });
        return null;
      }
      if (response?.status === 409) {
        void queries.invalidateQueries({
          queryKey: ["settings", "runner-sizes"],
        });
      }
      const body = (await response
        ?.clone()
        .json()
        .catch(() => null)) as { field?: unknown } | null;
      const text = response
        ? await failure(response, sizeFieldLabels)
        : "Couldn’t confirm the change. Refresh to verify.";
      return {
        field: typeof body?.field === "string" ? body.field : "",
        message: text,
      };
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  /** Show a refusal beside the field being edited, or above the sections. */
  function report(issue: RunnerSizeSettingsIssue | null, row?: number) {
    if (!issue) return;
    const match = /^namedSizes\.(\d+)\.(name|cpuMillis|memoryMiB)$/.exec(
      issue.field,
    );
    if (row !== undefined && match && Number(match[1]) === row)
      setFieldError({ field: match[2] as SizeField, message: issue.message });
    else setMessage({ text: issue.message, ok: false });
  }

  async function togglePreset(presetId: string, shown: boolean) {
    const hiddenPresets = RUNNER_SIZE_PRESETS.map((preset) => preset.id).filter(
      (other) => (other === presetId ? !shown : hidden.has(other)),
    );
    const name = RUNNER_SIZE_PRESETS.find((p) => p.id === presetId)?.name;
    report(
      await save(
        { namedSizes: view.namedSizes, hiddenPresets },
        `${name} ${shown ? "shown" : "hidden"}.`,
      ),
    );
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing) return;
    const fields = new FormData(event.currentTarget);
    const cores = parseCpuCores(String(fields.get("cpu") ?? ""));
    const memoryMiB = parseMemoryMiB(String(fields.get("memory") ?? ""));
    const size: NamedRunnerSize = {
      name: String(fields.get("name") ?? "").trim(),
      cpuMillis: cores === null ? NaN : Math.round(cores * 1_000),
      memoryMiB: memoryMiB ?? NaN,
    };
    const namedSizes =
      editing.index === null
        ? [...view.namedSizes, size]
        : view.namedSizes.map((entry, index) =>
            index === editing.index ? size : entry,
          );
    setFieldError(undefined);
    const issue = await save(
      { namedSizes, hiddenPresets: view.hiddenPresets },
      `${size.name} saved.`,
    );
    if (issue) report(issue, editing.index ?? view.namedSizes.length);
    else setEditing(undefined);
  }

  async function remove(index: number) {
    const name = view.namedSizes[index]?.name;
    // An open edit form points at a list position that is about to shift.
    setEditing(undefined);
    report(
      await save(
        {
          namedSizes: view.namedSizes.filter((_, other) => other !== index),
          hiddenPresets: view.hiddenPresets,
        },
        `${name} removed.`,
      ),
    );
  }

  function edit(index: number | null) {
    setEditing({ index });
    setFieldError(undefined);
    setMessage(undefined);
  }

  const current =
    editing?.index != null ? view.namedSizes[editing.index] : undefined;
  const maxCores = view.podCeiling.cpuMillis / 1_000;
  const maxMemoryMiB = Math.floor(view.podCeiling.memoryBytes / bytesPerMiB);
  const input = (
    name: string,
    field: SizeField,
    props: Partial<Parameters<typeof Input>[0]>,
  ) => {
    const inputId = `${id}-${field}`;
    const error = fieldError?.field === field ? fieldError.message : undefined;
    return (
      <FormField label={sizeFieldLabels[field]} htmlFor={inputId} error={error}>
        <Input
          id={inputId}
          name={name}
          autoComplete="off"
          required
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${inputId}-error` : undefined}
          {...props}
        />
      </FormField>
    );
  };

  return (
    <div className="grid min-w-0 gap-4">
      {message && (
        <Alert tone={message.ok ? "good" : "critical"}>{message.text}</Alert>
      )}
      <FormSection
        title="Built-in sizes"
        help="Hidden sizes leave Create pool and Runner setup. Runners already at that size keep it and its name."
      >
        <DataTable
          caption="Built-in runner sizes"
          rows={RUNNER_SIZE_PRESETS}
          rowKey={(preset) => preset.id}
          columns={[
            { id: "name", header: "Size", cell: (preset) => preset.name },
            { id: "spec", header: "CPU and memory", cell: spec },
            {
              id: "shown",
              header: "Shown",
              align: "right",
              cell: (preset) =>
                presetSwitch(
                  preset,
                  !hidden.has(preset.id),
                  pending,
                  togglePreset,
                ),
            },
          ]}
        />
      </FormSection>
      <FormSection
        title="Named sizes"
        help="Named sizes appear in Create pool and Runner setup, and name matching runners everywhere. Renaming or removing a size changes the name shown for existing runners, jobs and analytics with that spec; no runner limits change."
        headerAction={
          !editing && (
            <ActionButton
              icon="plus"
              disabled={pending}
              onClick={() => edit(null)}
            >
              Add size
            </ActionButton>
          )
        }
      >
        {editing && (
          <form
            key={editing.index ?? "new"}
            onSubmit={(event) => void submit(event)}
            noValidate
            inert={pending}
            className="grid gap-3 min-[34rem]:grid-cols-3"
            aria-label={current ? `Edit ${current.name}` : "Add size"}
          >
            {input("name", "name", {
              defaultValue: current?.name,
              maxLength: 32,
            })}
            {input("cpu", "cpuMillis", {
              type: "number",
              min: 0.001,
              max: maxCores,
              step: 0.001,
              inputMode: "decimal",
              defaultValue:
                current === undefined
                  ? undefined
                  : String(current.cpuMillis / 1_000),
            })}
            {input("memory", "memoryMiB", {
              type: "number",
              min: 1,
              max: maxMemoryMiB,
              step: 1,
              inputMode: "numeric",
              defaultValue:
                current === undefined ? undefined : String(current.memoryMiB),
            })}
            <div className="col-span-full flex flex-wrap justify-end gap-2">
              <ActionButton
                variant="outline"
                type="button"
                icon="close"
                onClick={() => {
                  setEditing(undefined);
                  setFieldError(undefined);
                }}
              >
                Cancel
              </ActionButton>
              <ActionButton type="submit" icon="save" disabled={pending}>
                Save size
              </ActionButton>
            </div>
          </form>
        )}
        <DataTable
          caption="Named runner sizes"
          rows={view.namedSizes.map((size, index) => ({ ...size, index }))}
          rowKey={(size) => size.name}
          empty={{ message: "No named sizes. Add one to offer it by name." }}
          columns={[
            { id: "name", header: "Size", cell: (size) => size.name },
            { id: "spec", header: "CPU and memory", cell: spec },
            {
              id: "actions",
              header: "Actions",
              align: "right",
              cell: (size) => sizeActions(size, pending, edit, remove),
            },
          ]}
        />
      </FormSection>
    </div>
  );
}
