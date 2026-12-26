import { type FormEvent, useRef, useState } from "react";
import { BusySwap } from "../shared/BusySwap.tsx";
import { ApiError, errorText } from "../shared/errors.ts";
import { formatDate } from "../shared/format.ts";
import { api } from "./api.ts";

type Step =
  | { kind: "entry"; code: string }
  | {
      kind: "review";
      code: string;
      preview: Awaited<ReturnType<typeof api.inspectDevice>>;
      license: string | null;
    }
  | { kind: "approved"; product: string };

function focusHeading(heading: HTMLHeadingElement | null) {
  heading?.focus();
}

export function DeviceApproval({
  brand,
  token,
  onSessionEnd,
}: {
  brand: string;
  token: string;
  onSessionEnd: () => void;
}) {
  const [step, setStep] = useState<Step>({ kind: "entry", code: "" });
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || step.kind === "approved") return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      if (step.kind === "entry") {
        const match = /^([a-z0-9]{4})-?([a-z0-9]{4})$/i.exec(step.code.trim());
        if (!match) {
          setError("Enter the eight letters or numbers shown in the app.");
          return;
        }
        const code = `${match[1]}-${match[2]}`.toUpperCase();
        const preview = await api.inspectDevice(token, { brand, user_code: code });
        const license = preview.licenses.length === 1 ? preview.licenses[0]?.license_id : null;
        setStep({ kind: "review", code, preview, license: license ?? null });
      } else if (step.license !== null) {
        const result = await api.approveDevice(token, {
          brand,
          user_code: step.code,
          license_id: step.license,
        });
        if (result.approved !== true) throw new Error("Device not approved");
        setStep({ kind: "approved", product: step.preview.product_name });
      }
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) onSessionEnd();
      else setError(errorText(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  if (step.kind === "approved") {
    return (
      <section className="stack wrap">
        <h1 ref={focusHeading} tabIndex={-1}>
          Device approved.
        </h1>
        <p>Return to {step.product} on your device to finish activation.</p>
      </section>
    );
  }

  const review = step.kind === "review";
  const eligible = review && step.preview.licenses.length > 0;
  return (
    <form key={step.kind} method="post" className="stack wrap" onSubmit={submit}>
      <h1 ref={focusHeading} tabIndex={-1}>
        Activate your device.{review && <span className="muted"> {step.preview.product_name}</span>}
      </h1>
      {!review ? (
        <label className="field">
          Enter the code shown in your desktop app
          <input
            className="input"
            name="user_code"
            placeholder="XXXX-XXXX"
            autoCapitalize="characters"
            autoComplete="off"
            spellCheck={false}
            required
            readOnly={busy}
            value={step.code}
            onChange={(event) => {
              setStep({ kind: "entry", code: event.target.value });
              setError(null);
            }}
          />
        </label>
      ) : eligible ? (
        <>
          <p>
            Only approve if you see <span className="mono">{step.code}</span> in the app on your own
            device.
          </p>
          <div className="section-stack" role="radiogroup" aria-labelledby="device-license">
            <h2 id="device-license">
              {step.preview.licenses.length === 1 ? "License" : "Choose a license"}
            </h2>
            <ul className="list-card">
              {step.preview.licenses.map(({ license_id, plan_name, paid_until, trial }) => (
                <li className="list-row" key={license_id}>
                  <label className="list-link">
                    <span>
                      {plan_name}
                      {trial && " · Trial"}
                      <span className="muted small purchase-item-term">
                        {paid_until === null ? "Lifetime" : `Until ${formatDate(paid_until)}`}
                        {step.preview.licenses.length > 1 && ` · ${license_id.slice(-8)}`}
                      </span>
                    </span>
                    <input
                      type="radio"
                      name="license_id"
                      value={license_id}
                      checked={step.license === license_id}
                      disabled={busy}
                      onChange={() => {
                        setStep({ ...step, license: license_id });
                        setError(null);
                      }}
                    />
                  </label>
                </li>
              ))}
            </ul>
          </div>
        </>
      ) : (
        <p>No eligible license for this app. Sign out and try the email you used to buy it.</p>
      )}
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      {(!review || eligible) && (
        <button
          type="submit"
          className="btn btn-primary btn-large"
          disabled={busy || (review && step.license === null)}
          aria-busy={busy || undefined}
        >
          <BusySwap busy={busy} label={review ? "Approving…" : "Checking…"}>
            {review ? "Approve device" : "Check code"}
          </BusySwap>
        </button>
      )}
      {review && (
        <button
          type="button"
          className="btn btn-ghost"
          disabled={busy}
          onClick={() => {
            setStep({ kind: "entry", code: "" });
            setError(null);
          }}
        >
          Enter another code
        </button>
      )}
    </form>
  );
}
