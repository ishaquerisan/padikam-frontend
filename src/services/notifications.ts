import { apiClient } from './api/client';

export type BrowserPermissionState = NotificationPermission | 'unsupported';

export interface NotificationStatusResponse {
  configured: boolean;
  notificationsEnabled: boolean;
  reminderTime: string;
  timezone: string;
  activeSubscriptionsCount: number;
}

export interface SubscribeResult {
  ok: boolean;
  reason?: 'unsupported' | 'ios_not_installed' | 'not_configured' | 'denied' | 'dismissed' | 'error';
  message?: string;
  activeSubscriptionsCount?: number;
}

export function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) && !(window as any).MSStream;
}

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (window.navigator as any).standalone === true
  );
}

export function getBrowserNotificationPermission(): BrowserPermissionState {
  if (!isPushSupported()) return 'unsupported';
  return Notification.permission;
}

export function getDetectedTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
  } catch {
    return 'Asia/Kolkata';
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(new ArrayBuffer(rawData.length));
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    return await navigator.serviceWorker.ready;
  } catch {
    return null;
  }
}

export async function getCurrentDevicePushSubscription(): Promise<PushSubscription | null> {
  if (!isPushSupported()) return null;
  try {
    const registration = await registerServiceWorker();
    if (!registration) return null;
    return await registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export async function subscribeBrowserToPush(askPermission: boolean = true): Promise<SubscribeResult> {
  if (!isPushSupported()) {
    if (isIosDevice() && !isStandalonePwa()) {
      return {
        ok: false,
        reason: 'ios_not_installed',
        message: 'On iPhone/iPad, tap Share -> Add to Home Screen first, then open Padikam from your Home Screen to enable notifications.',
      };
    }
    return {
      ok: false,
      reason: 'unsupported',
      message: 'Push notifications are not supported in this browser.',
    };
  }

  let permission: NotificationPermission = Notification.permission;
  if (permission === 'default' && askPermission) {
    permission = await Notification.requestPermission();
  }

  if (permission === 'denied') {
    return {
      ok: false,
      reason: 'denied',
      message: 'Notifications are blocked in your browser settings. Please allow notifications for this site and try again.',
    };
  }

  if (permission !== 'granted') {
    return {
      ok: false,
      reason: 'dismissed',
      message: 'Notification permission was not granted.',
    };
  }

  try {
    const vapidRes = (await apiClient.get('/notifications/vapid-public-key')) as {
      configured: boolean;
      publicKey: string | null;
    };

    if (!vapidRes?.configured || !vapidRes?.publicKey) {
      return {
        ok: false,
        reason: 'not_configured',
        message: 'Server push notifications are not configured yet.',
      };
    }

    const registration = await registerServiceWorker();
    if (!registration) {
      return {
        ok: false,
        reason: 'error',
        message: 'Could not register service worker for notifications.',
      };
    }

    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidRes.publicKey),
      });
    }

    const subJson = subscription.toJSON();
    if (!subJson.endpoint || !subJson.keys?.p256dh || !subJson.keys?.auth) {
      return {
        ok: false,
        reason: 'error',
        message: 'Invalid browser push subscription payload.',
      };
    }

    const res = (await apiClient.post('/notifications/subscribe', {
      endpoint: subJson.endpoint,
      keys: {
        p256dh: subJson.keys.p256dh,
        auth: subJson.keys.auth,
      },
      timezone: getDetectedTimezone(),
      userAgent: navigator.userAgent,
    })) as { subscribed: boolean; activeSubscriptionsCount: number };

    return {
      ok: true,
      activeSubscriptionsCount: res.activeSubscriptionsCount,
    };
  } catch (err: any) {
    return {
      ok: false,
      reason: 'error',
      message: err?.message || 'Failed to subscribe this device for notifications.',
    };
  }
}

export async function unsubscribeBrowserFromPush(): Promise<void> {
  if (!isPushSupported()) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription) {
      const endpoint = subscription.endpoint;
      try {
        await apiClient.post('/notifications/unsubscribe', { endpoint });
      } catch {
        // Ignore API failure during cleanup
      }
      await subscription.unsubscribe();
    }
  } catch {
    // Ignore unsubscribe errors
  }
}

/**
 * Silently ensures service worker is registered and, if permission is already granted
 * and user has notifications enabled, syncs the browser push subscription with the backend.
 */
export async function syncPushSubscriptionSilently(notificationsEnabled: boolean = true): Promise<void> {
  if (!isPushSupported()) return;
  await registerServiceWorker();
  if (!notificationsEnabled) return;
  if (Notification.permission === 'granted') {
    await subscribeBrowserToPush(false);
  }
}

export function formatTime12h(time24: string): string {
  const [hStr, mStr] = (time24 || '18:00').split(':');
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr, 10);
  if (Number.isNaN(h) || Number.isNaN(m)) return '6:00 PM';
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${String(m).padStart(2, '0')} ${suffix}`;
}
