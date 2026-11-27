import { type ReactNode, useEffect, useState } from "react";
import { ApiError } from "../../../shared/errors.ts";
import { formatDate } from "../../../shared/format.ts";
import {
  type DashboardOutput,
  type NotificationEvents,
  op,
  type PushDevice,
  type NotificationSettings as Settings,
} from "../../api.ts";
import { Button, Confirm, Empty, Page, Section, Truncate, useBusyAction } from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { queryClient, useOp } from "../../query.ts";
import { LoadFailure } from "../customers/load-failure.tsx";

const notSetUp = "Push notifications are not set up on this server yet.";
const settingsKey = ["notifications.getSettings", {}] as const;

const eventToggles: readonly [keyof NotificationEvents, string][] = [
  ["sales", "New sale"],
  ["renewals", "Renewal"],
  ["refunds", "Refund or chargeback"],
  ["subscriptions", "Subscription canceled or renewal failed"],
];

type Support = "ios-install" | "unsupported" | "supported";

function pushSupport(): Support {
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) {
    return "supported";
  }
  const ios =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone =
    (navigator as { standalone?: boolean }).standalone === true ||
    matchMedia("(display-mode: standalone)").matches;
  return ios && !standalone && !("PushManager" in window) ? "ios-install" : "unsupported";
}

async function currentSubscription() {
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

function fromBase64Url(text: string) {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const browsers: readonly [RegExp, string][] = [
  [/Edg(A|iOS)?\//, "Edge"],
  [/OPR\/|Opera/, "Opera"],
  [/Firefox\/|FxiOS/, "Firefox"],
  [/SamsungBrowser/, "Samsung Internet"],
  [/Chrome\/|CriOS/, "Chrome"],
  [/Safari\//, "Safari"],
];
const systems: readonly [RegExp, string][] = [
  [/iPhone/, "iPhone"],
  [/iPad/, "iPad"],
  [/Android/, "Android"],
  [/Windows/, "Windows"],
  [/CrOS/, "ChromeOS"],
  [/Mac OS X|Macintosh/, "macOS"],
  [/Linux/, "Linux"],
];

function deviceLabel(userAgent: string | null) {
  if (!userAgent) return "Unknown browser";
  const browser = browsers.find(([pattern]) => pattern.test(userAgent))?.[1] ?? "Unknown browser";
  const system = systems.find(([pattern]) => pattern.test(userAgent))?.[1];
  return system ? `${browser} on ${system}` : browser;
}

function refreshSettings() {
  return queryClient.invalidateQueries({ queryKey: settingsKey });
}

export function NotificationSettings() {
  const settings = useOp("notifications.getSettings", {});
  const [support] = useState(pushSupport);
  const [endpoint, setEndpoint] = useState<string | null | undefined>(
    support === "supported" ? undefined : null,
  );

  useEffect(() => {
    if (support !== "supported") return;
    let current = true;
    currentSubscription().then(
      (subscription) => current && setEndpoint(subscription?.endpoint ?? null),
      () => current && setEndpoint(null),
    );
    return () => {
      current = false;
    };
  }, [support]);

  return (
    <Page title="Notifications">
      {settings.error ? (
        <LoadFailure
          error={settings.error}
          retry={() => void settings.refetch({ cancelRefetch: false })}
        />
      ) : settings.data && endpoint !== undefined ? (
        <>
          <ThisDevice
            settings={settings.data}
            support={support}
            endpoint={endpoint}
            onEndpoint={setEndpoint}
          />
          <Events events={settings.data.events} />
          <Devices devices={settings.data.devices} endpoint={endpoint} />
        </>
      ) : (
        <Skeleton label="Loading notification settings…" />
      )}
    </Page>
  );
}

function ThisDevice({
  settings,
  support,
  endpoint,
  onEndpoint,
}: {
  settings: Settings;
  support: Support;
  endpoint: string | null;
  onEndpoint: (endpoint: string | null) => void;
}) {
  const action = useBusyAction();
  const [permission, setPermission] = useState(() =>
    support === "supported" ? Notification.permission : "default",
  );
  const device = settings.devices.find((item) => item.endpoint === endpoint);
  const pushKey = settings.push_key;

  async function turnOn(key: string) {
    // Safari shows the permission prompt only while the click is still the active gesture.
    const granted = await Notification.requestPermission();
    setPermission(granted);
    if (granted !== "granted") {
      throw new Error("Allow notifications for this site to turn on push on this device.");
    }
    await navigator.serviceWorker.register("/sw.js");
    const registration = await navigator.serviceWorker.ready;
    await (await registration.pushManager.getSubscription())?.unsubscribe();
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: fromBase64Url(key),
    });
    const { keys } = subscription.toJSON();
    if (!keys?.p256dh || !keys.auth) throw new Error("The browser returned no push keys.");
    await op("notifications.registerDevice", {
      endpoint: subscription.endpoint,
      p256dh: keys.p256dh,
      auth: keys.auth,
      user_agent: navigator.userAgent.slice(0, 300),
    });
    await refreshSettings();
    onEndpoint(subscription.endpoint);
  }

  async function turnOff(current: PushDevice) {
    await (await currentSubscription())?.unsubscribe();
    onEndpoint(null);
    await op("notifications.removeDevice", { device: current.id });
    await refreshSettings();
  }

  let body: ReactNode;
  if (support === "ios-install") {
    body = (
      <p className="text-muted">
        On iPhone or iPad, add Ownkey to the Home Screen (Share, then Add to Home Screen) and open
        it from there to turn on notifications.
      </p>
    );
  } else if (support === "unsupported") {
    body = <p className="text-muted">This browser does not support push notifications.</p>;
  } else if (pushKey === null) {
    body = <p className="text-muted">{notSetUp}</p>;
  } else if (permission === "denied") {
    body = (
      <p className="text-muted">
        Notifications are blocked for this site. Allow them in the browser's site settings, then
        reload.
      </p>
    );
  } else if (device) {
    body = (
      <DeviceOn
        device={device}
        turningOff={action.busy}
        onTurnOff={() => void action.run(() => turnOff(device))}
      />
    );
  } else {
    body = (
      <Button
        variant="primary"
        busy={action.busy}
        busyLabel="Turning on…"
        onClick={() => void action.run(() => turnOn(pushKey))}
      >
        Turn on push on this device
      </Button>
    );
  }

  return (
    <Section title="This device">
      <div className="grid justify-items-stretch gap-3 border-t border-border pt-4">
        <div className="justify-self-start">{body}</div>
        {action.error ? (
          <p className="ok-error wrap-anywhere" role="alert">
            {action.error}
          </p>
        ) : null}
      </div>
    </Section>
  );
}

function Events({ events }: { events: NotificationEvents }) {
  return (
    <Section title="Events">
      <div className="grid border-t border-border">
        {eventToggles.map(([event, label]) => (
          <EventToggle key={event} event={event} label={label} checked={events[event]} />
        ))}
      </div>
      <p className="mt-3 text-[13px] text-muted">
        Events you turn off still appear in Notifications.
      </p>
    </Section>
  );
}

function EventToggle({
  event,
  label,
  checked,
}: {
  event: keyof NotificationEvents;
  label: string;
  checked: boolean;
}) {
  const save = useBusyAction();
  const [pending, setPending] = useState<boolean | null>(null);

  async function change(next: boolean) {
    setPending(next);
    const result = await save.run(() => op("notifications.updateSettings", { [event]: next }));
    if (result.ok) {
      queryClient.setQueryData<Settings>(settingsKey, (current) =>
        current ? { ...current, events: { ...current.events, [event]: next } } : result.value,
      );
    }
    setPending(null);
  }

  return (
    <div className="border-b border-border py-3">
      <label className="flex cursor-pointer items-center justify-between gap-6 font-normal">
        <span className="min-w-0 wrap-anywhere">{label}</span>
        <input
          type="checkbox"
          className="size-4 shrink-0 cursor-pointer accent-(--primary) disabled:cursor-progress"
          checked={pending ?? checked}
          disabled={save.busy}
          aria-busy={save.busy || undefined}
          onChange={(input) => void change(input.target.checked)}
        />
      </label>
      {save.error ? (
        <p className="ok-error mt-1 wrap-anywhere" role="alert">
          {save.error}
        </p>
      ) : null}
    </div>
  );
}

type TestResult = DashboardOutput<"notifications.testDevice">;

function testText({ result, status }: TestResult) {
  if (result === "delivered") return "Sent";
  if (result === "removed") return "Removed: this device's subscription has expired";
  return `Failed (status ${status})`;
}

function useDeviceTest(device: PushDevice) {
  const action = useBusyAction();
  const [result, setResult] = useState<TestResult | null>(null);

  async function send() {
    setResult(null);
    const sent = await action.run(() =>
      op("notifications.testDevice", { device: device.id }).catch((failure: unknown) => {
        if (failure instanceof ApiError && failure.code === "push_unavailable") {
          throw new Error(notSetUp);
        }
        throw failure;
      }),
    );
    if (sent.ok) setResult(sent.value);
    if (sent.ok && sent.value.result === "removed") await refreshSettings();
  }

  const button =
    result?.result === "removed" ? null : (
      <Button size="sm" busy={action.busy} busyLabel="Sending…" onClick={() => void send()}>
        Send test
      </Button>
    );
  const message = action.error ? (
    <span className="ok-error wrap-anywhere" role="alert">
      {action.error}
    </span>
  ) : result ? (
    <span
      role="status"
      className={result.result === "delivered" ? "text-muted" : "ok-error wrap-anywhere"}
    >
      {testText(result)}
    </span>
  ) : null;
  return { button, message, expired: result?.result === "removed" };
}

function Devices({ devices, endpoint }: { devices: PushDevice[]; endpoint: string | null }) {
  return (
    <Section title="Devices">
      {devices.length === 0 ? (
        <Empty title="No devices receive push yet" />
      ) : (
        <div className="grid border-t border-border">
          {devices.map((device) => (
            <DeviceRow key={device.id} device={device} current={device.endpoint === endpoint} />
          ))}
        </div>
      )}
    </Section>
  );
}

function DeviceRow({ device, current }: { device: PushDevice; current: boolean }) {
  const test = useDeviceTest(device);
  return (
    <div className="flex items-start justify-between gap-4 border-b border-border py-3">
      <div className="grid min-w-0 gap-0.5">
        <Truncate>{deviceLabel(device.user_agent)}</Truncate>
        <span className="text-[13px] text-muted">
          {current ? "This device · " : null}Added {formatDate(device.created_at)}
        </span>
        {test.message ? <span className="text-[13px]">{test.message}</span> : null}
      </div>
      {test.expired ? null : (
        <div className="-my-[3px] flex shrink-0 items-center gap-1">
          {test.button}
          <Confirm
            title="Remove this device?"
            text="It stops receiving push notifications."
            confirm="Remove device"
            busyLabel="Removing…"
            trigger={
              <Button size="sm" variant="ghost">
                Remove
              </Button>
            }
            onConfirm={async () => {
              await op("notifications.removeDevice", { device: device.id });
              await refreshSettings();
            }}
          />
        </div>
      )}
    </div>
  );
}

function DeviceOn({
  device,
  turningOff,
  onTurnOff,
}: {
  device: PushDevice;
  turningOff: boolean;
  onTurnOff: () => void;
}) {
  const test = useDeviceTest(device);
  return (
    <div className="grid gap-3">
      <p>Push is on for this device.</p>
      <div className="flex flex-wrap items-center gap-2">
        {test.button}
        <Button size="sm" busy={turningOff} busyLabel="Turning off…" onClick={onTurnOff}>
          Turn off
        </Button>
      </div>
      {test.message ? <p className="text-[13px]">{test.message}</p> : null}
    </div>
  );
}
