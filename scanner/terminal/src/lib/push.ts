import { api } from "../api";

/** Web push for this device (the installed terminal). iOS needs the app on the Home Screen (16.4+). */
export const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

export const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;

export async function registration() {
  return (await navigator.serviceWorker.getRegistration("/app/")) || navigator.serviceWorker.register("/app/sw.js", { scope: "/app/" });
}

function urlKey(b64: string) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** This device's subscription and the alert kinds it receives (null = notifications off here). */
export async function deviceState(): Promise<{ endpoint: string; kinds: string[] } | null> {
  if (!pushSupported()) return null;
  const sub = await (await registration()).pushManager.getSubscription();
  if (!sub) return null;
  const r = await api.post<{ kinds: string[] | null }>("/push/device", { endpoint: sub.endpoint });
  return r.kinds ? { endpoint: sub.endpoint, kinds: r.kinds } : null;
}

export async function enablePush(kinds: string[]) {
  if (!pushSupported()) throw new Error("This browser can't receive notifications. On iPhone: Share → Add to Home Screen, then open Nova from there.");
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are blocked for this site in the browser settings.");
  const { key } = await api.get<{ key: string | null }>("/push/key");
  if (!key) throw new Error("Push is not set up on the server yet.");
  const reg = await registration();
  const sub = (await reg.pushManager.getSubscription()) || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlKey(key) }));
  return api.post<{ kinds: string[] }>("/push/subscribe", { subscription: sub.toJSON(), kinds });
}

export async function disablePush() {
  const sub = await (await registration()).pushManager.getSubscription();
  if (!sub) return;
  await api.post("/push/unsubscribe", { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe();
}
