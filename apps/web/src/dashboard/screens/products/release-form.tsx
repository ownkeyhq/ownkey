import { type FormEvent, useContext, useState } from "react";
import { isVersion } from "../../../../../../packages/core/src/releases/semver.ts";
import { ApiError } from "../../../shared/errors.ts";
import type { DashboardInput } from "../../api.ts";
import {
  Button,
  Choice,
  DrawerForm,
  Field,
  Input,
  RoleContext,
  useBusyAction,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { useOpMutation } from "../../query.ts";
import { nativeSelectClass } from "../customers/action-form.tsx";

const maxVersionLength = 64;
const invalidVersion = "Enter a version such as 2.1.0.";

function nextPatch(version: string | undefined) {
  if (!version) return "1.0.0";
  const [core = ""] = version.split("-", 1);
  const [major, minor = "0", patch = "0"] = core.split(".");
  return `${major}.${minor}.${Number(patch) + 1}`;
}

export function ReleaseForm({
  product,
  stableVersion,
  onCreated,
}: {
  product: string;
  stableVersion: string | undefined;
  onCreated: (id: string) => void;
}) {
  const { back } = useDrawerView();
  const { canWrite } = useContext(RoleContext);
  const create = useOpMutation("releases.create", { invalidates: ["releases"] });
  const { busy, error, run, setError } = useBusyAction();
  const [version, setVersion] = useState("");
  const [channel, setChannel] =
    useState<NonNullable<DashboardInput<"releases.create">["channel"]>>("stable");
  const [notes, setNotes] = useState("");
  const [versionError, setVersionError] = useState<string>();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canWrite) return;

    const submittedVersion = version.trim();
    setError(null);
    if (submittedVersion.length > maxVersionLength || !isVersion(submittedVersion)) {
      setVersionError(invalidVersion);
      return;
    }
    setVersionError(undefined);
    const result = await run(async () => {
      try {
        return await create.mutateAsync({
          product,
          version: submittedVersion,
          channel,
          notes: notes.trim() || null,
        });
      } catch (failure) {
        if (!(failure instanceof ApiError)) throw failure;
        if (failure.status === 409) {
          setVersionError(`This product already has version ${submittedVersion}.`);
        } else if (
          failure.status === 400 &&
          failure.code === "invalid_input" &&
          failure.message.startsWith("version")
        ) {
          setVersionError(invalidVersion);
        } else {
          throw failure;
        }
        return null;
      }
    });
    if (result.ok && result.value) {
      onCreated(result.value.id);
      back();
    }
  }

  return (
    <DrawerForm
      title="Create release"
      lead="Add its files after it is created."
      busy={busy}
      onSubmit={submit}
      footer={
        <>
          {error ? (
            <p className="ok-error basis-full wrap-anywhere" role="alert">
              {error}
            </p>
          ) : null}
          <div className="ml-auto flex flex-wrap gap-2">
            <Button onClick={back} disabled={busy}>
              Cancel
            </Button>
            <WriteButton type="submit" variant="primary" busy={busy} busyLabel="Creating…">
              Create release
            </WriteButton>
          </div>
        </>
      }
    >
      <Field label="Version" help="Such as 2.1.0 or 2.1.0-beta.1." error={versionError}>
        {(attrs) => (
          <Input
            {...attrs}
            name="version"
            className="font-mono"
            value={version}
            placeholder={nextPatch(stableVersion)}
            maxLength={maxVersionLength}
            required
            readOnly={busy}
            onChange={(event) => {
              setVersion(event.target.value);
              setVersionError(undefined);
              setError(null);
            }}
          />
        )}
      </Field>
      <Choice
        legend="Channel"
        value={channel}
        onChange={setChannel}
        options={[
          { value: "stable", label: "Stable", hint: "Offered as an update", disabled: busy },
          { value: "beta", label: "Beta", hint: "Not offered as an update", disabled: busy },
        ]}
      />
      <Field label="Notes">
        {(attrs) => (
          <textarea
            {...attrs}
            name="notes"
            rows={4}
            maxLength={20_000}
            className={nativeSelectClass}
            value={notes}
            readOnly={busy}
            onChange={(event) => setNotes(event.target.value)}
          />
        )}
      </Field>
    </DrawerForm>
  );
}
