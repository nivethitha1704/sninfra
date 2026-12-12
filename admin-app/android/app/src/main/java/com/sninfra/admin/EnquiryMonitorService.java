package com.sninfra.admin;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class EnquiryMonitorService extends Service {
    private static final String TAG = "EnquiryMonitorService";
    public static final String PREFS_NAME = "sninfra_bg_prefs";
    public static final String KEY_API_URL = "apiUrl";
    public static final String KEY_TOKEN = "token";
    public static final String KEY_SEEN_IDS = "seenIds";

    private static final String CHANNEL_MONITOR_ID = "sninfra_monitor_bg";
    private static final String CHANNEL_ALERT_ID = "enquiries_live_alerts";
    private static final int FOREGROUND_ID = 1001;

    private ScheduledExecutorService scheduler;

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannels();
        startForeground(FOREGROUND_ID, buildMonitorNotification());
        startPolling();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (scheduler == null || scheduler.isShutdown()) {
            startPolling();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        if (scheduler != null && !scheduler.isShutdown()) {
            scheduler.shutdownNow();
        }
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void startPolling() {
        if (scheduler != null && !scheduler.isShutdown()) {
            scheduler.shutdownNow();
        }
        scheduler = Executors.newSingleThreadScheduledExecutor();
        scheduler.scheduleWithFixedDelay(this::pollEnquiriesSafe, 5, 20, TimeUnit.SECONDS);
    }

    private void pollEnquiriesSafe() {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String token = prefs.getString(KEY_TOKEN, "");
            String apiUrl = prefs.getString(KEY_API_URL, "https://sninfra.onrender.com");

            if (token == null || token.trim().isEmpty()) {
                stopSelf();
                return;
            }

            String cleanUrl = apiUrl.trim().replaceAll("/+$", "");
            URL url = new URL(cleanUrl + "/api/enquiries");
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            conn.setRequestProperty("Accept", "application/json");

            int code = conn.getResponseCode();
            if (code == 401 || code == 403) {
                Log.w(TAG, "Auth token rejected (" + code + "), stopping background monitor");
                prefs.edit().remove(KEY_TOKEN).apply();
                conn.disconnect();
                stopSelf();
                return;
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                return;
            }

            BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream()));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line);
            }
            reader.close();
            conn.disconnect();

            JSONArray list = new JSONArray(sb.toString());
            Set<String> seenSet = loadSeenSet(prefs);
            boolean hadStoredHistory = prefs.contains(KEY_SEEN_IDS);

            List<String> currentIds = new ArrayList<>();
            List<JSONObject> newItems = new ArrayList<>();

            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                if (item == null) continue;
                String id = item.optString("_id", "");
                if (id.isEmpty()) continue;
                currentIds.add(id);
                if (hadStoredHistory && !seenSet.contains(id)) {
                    newItems.add(item);
                }
            }

            if (!hadStoredHistory) {
                saveSeenSet(prefs, currentIds, seenSet);
                return;
            }

            if (!newItems.isEmpty()) {
                saveSeenSet(prefs, currentIds, seenSet);
                for (int i = newItems.size() - 1; i >= 0; i--) {
                    showEnquiryAlert(newItems.get(i));
                }
            }
        } catch (Exception e) {
            Log.d(TAG, "Background poll error: " + e.getMessage());
        }
    }

    private Set<String> loadSeenSet(SharedPreferences prefs) {
        Set<String> set = new HashSet<>();
        String raw = prefs.getString(KEY_SEEN_IDS, "[]");
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                String id = arr.optString(i, "");
                if (!id.isEmpty()) set.add(id);
            }
        } catch (Exception ignored) {}
        return set;
    }

    private void saveSeenSet(SharedPreferences prefs, List<String> currentIds, Set<String> previousSet) {
        JSONArray out = new JSONArray();
        Set<String> merged = new HashSet<>(currentIds);
        merged.addAll(previousSet);
        int count = 0;
        for (String id : merged) {
            if (count >= 500) break;
            out.put(id);
            count++;
        }
        prefs.edit().putString(KEY_SEEN_IDS, out.toString()).apply();
    }

    private void showEnquiryAlert(JSONObject enquiry) {
        String name = enquiry.optString("name", "New Client");
        String phone = enquiry.optString("phone", "");
        String message = enquiry.optString("message", "Tap to view details");
        String id = enquiry.optString("_id", String.valueOf(System.currentTimeMillis()));

        String title = "New Enquiry: " + name;
        String body = (phone.isEmpty() ? "" : phone + " • ") + message;
        if (body.length() > 140) {
            body = body.substring(0, 137) + "...";
        }

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        openIntent.putExtra("openRoute", "/enquiries");

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(this, id.hashCode(), openIntent, flags);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ALERT_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent);

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.notify((int) (System.currentTimeMillis() % 2147483000), builder.build());
        }
    }

    private Notification buildMonitorNotification() {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pi = PendingIntent.getActivity(this, 0, openIntent, flags);

        return new NotificationCompat.Builder(this, CHANNEL_MONITOR_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("SN Infra Admin")
                .setContentText("Live enquiry alerts active")
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setSilent(true)
                .setOngoing(true)
                .setContentIntent(pi)
                .build();
    }

    private void createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;

            NotificationChannel monitorChannel = new NotificationChannel(
                    CHANNEL_MONITOR_ID,
                    "Background Enquiry Sync",
                    NotificationManager.IMPORTANCE_MIN
            );
            monitorChannel.setDescription("Keeps enquiry alerts active when app is in background");
            monitorChannel.setShowBadge(false);
            nm.createNotificationChannel(monitorChannel);

            NotificationChannel alertChannel = new NotificationChannel(
                    CHANNEL_ALERT_ID,
                    "New Customer Enquiries",
                    NotificationManager.IMPORTANCE_HIGH
            );
            alertChannel.setDescription("Instant alerts when a new customer query arrives");
            alertChannel.enableVibration(true);
            alertChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            AudioAttributes audioAttr = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build();
            alertChannel.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), audioAttr);
            nm.createNotificationChannel(alertChannel);
        }
    }
}
