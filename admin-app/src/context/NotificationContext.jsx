import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import axios from 'axios';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { useAuth } from './AuthContext';
import { useApiConfig } from './ApiConfigContext';

const EnquiryBridge = registerPlugin('EnquiryBridge');

const NotificationContext = createContext();

export const useNotifications = () => useContext(NotificationContext);

const SEEN_IDS_KEY = 'sninfra_seen_enquiry_ids';
const POLL_INTERVAL_MS = 15000;

/** Plays a subtle two-tone alert chime using Web Audio API when allowed. */
const playAlertChime = () => {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    [660, 880].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.14);
      gain.gain.setValueAtTime(0.08, now + idx * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.14 + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.14);
      osc.stop(now + idx * 0.14 + 0.26);
    });
  } catch {
    // Ignore autoplay restriction errors
  }
};

export const NotificationProvider = ({ children }) => {
  const { user, token } = useAuth();
  const { apiUrl } = useApiConfig();
  const [newEnquiriesCount, setNewEnquiriesCount] = useState(0);
  const [latestAlert, setLatestAlert] = useState(null);
  const [pendingRoute, setPendingRoute] = useState(null);
  const permissionRequestedRef = useRef(false);

  const syncNativeBackgroundMonitor = useCallback(async (seenIds) => {
    if (!Capacitor.isNativePlatform()) return;
    try {
      if (user && token) {
        await EnquiryBridge.syncConfig({
          apiUrl,
          token,
          seenIds: Array.isArray(seenIds) ? seenIds : undefined
        });
      } else {
        await EnquiryBridge.stopMonitor();
      }
    } catch (err) {
      console.warn('Native background monitor sync failed:', err?.message || err);
    }
  }, [user, token, apiUrl]);

  const requestNotificationPermission = useCallback(async () => {
    if (permissionRequestedRef.current) return;
    permissionRequestedRef.current = true;

    try {
      if (Capacitor.isNativePlatform()) {
        const perm = await LocalNotifications.checkPermissions();
        if (perm.display !== 'granted') {
          await LocalNotifications.requestPermissions();
        }
      } else if ('Notification' in window && Notification.permission === 'default') {
        await Notification.requestPermission();
      }
    } catch (err) {
      console.warn('Notification permission check failed:', err?.message || err);
    }
  }, []);

  const triggerWebNotification = useCallback((enquiry) => {
    if (Capacitor.isNativePlatform()) return; // Native foreground service handles Android system notifications
    const title = `New Enquiry: ${enquiry.name}`;
    const body = `${enquiry.phone ? `${enquiry.phone} • ` : ''}${enquiry.message || 'Tap to view in Enquiries Inbox'}`;
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(title, { body: body.slice(0, 140) });
      } catch {
        // Ignore browser notification errors
      }
    }
  }, []);

  const checkEnquiries = useCallback(async ({ notify = true } = {}) => {
    if (!user || !token) return;

    try {
      const res = await axios.get('/api/enquiries');
      const list = Array.isArray(res.data) ? res.data : [];
      const unreadCount = list.filter((item) => item.status === 'New').length;
      setNewEnquiriesCount(unreadCount);

      const storedRaw = localStorage.getItem(SEEN_IDS_KEY);
      const currentIds = list.map((item) => item._id).filter(Boolean);

      if (storedRaw === null) {
        localStorage.setItem(SEEN_IDS_KEY, JSON.stringify(currentIds));
        await syncNativeBackgroundMonitor(currentIds);
        return;
      }

      const seenSet = new Set(JSON.parse(storedRaw));
      const incoming = list.filter((item) => item._id && !seenSet.has(item._id));

      if (incoming.length > 0) {
        const mergedIds = Array.from(new Set([...currentIds, ...seenSet])).slice(0, 500);
        localStorage.setItem(SEEN_IDS_KEY, JSON.stringify(mergedIds));
        await syncNativeBackgroundMonitor(mergedIds);

        if (notify) {
          const newest = incoming[0];
          setLatestAlert({
            id: newest._id,
            name: newest.name,
            phone: newest.phone,
            message: newest.message,
            count: incoming.length,
            receivedAt: Date.now()
          });
          playAlertChime();
          triggerWebNotification(newest);
        }
      } else {
        await syncNativeBackgroundMonitor(currentIds);
      }
    } catch (err) {
      console.warn('Enquiry polling failed:', err?.message || err);
    }
  }, [user, token, syncNativeBackgroundMonitor, triggerWebNotification]);

  // Listen for notification tap routes from native Android service
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let routeListener = null;

    EnquiryBridge.getInitialRoute().then((res) => {
      if (res?.route) setPendingRoute(res.route);
    }).catch(() => {});

    EnquiryBridge.addListener('openRoute', (data) => {
      if (data?.route) setPendingRoute(data.route);
    }).then((handle) => {
      routeListener = handle;
    }).catch(() => {});

    return () => {
      if (routeListener?.remove) routeListener.remove();
    };
  }, []);

  // Poll while foregrounded and keep native background monitor synced
  useEffect(() => {
    if (!user || !token) {
      setNewEnquiriesCount(0);
      setLatestAlert(null);
      syncNativeBackgroundMonitor([]);
      return;
    }

    requestNotificationPermission().then(() => {
      checkEnquiries({ notify: true });
    });

    const intervalId = setInterval(() => {
      checkEnquiries({ notify: true });
    }, POLL_INTERVAL_MS);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        checkEnquiries({ notify: true });
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [user, token, requestNotificationPermission, checkEnquiries, syncNativeBackgroundMonitor]);

  const dismissAlert = () => setLatestAlert(null);
  const clearPendingRoute = () => setPendingRoute(null);

  return (
    <NotificationContext.Provider
      value={{
        newEnquiriesCount,
        latestAlert,
        pendingRoute,
        dismissAlert,
        clearPendingRoute,
        refreshEnquiryBadge: () => checkEnquiries({ notify: false })
      }}
    >
      {children}
    </NotificationContext.Provider>
  );
};
