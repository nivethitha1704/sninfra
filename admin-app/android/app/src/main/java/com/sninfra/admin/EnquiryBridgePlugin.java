package com.sninfra.admin;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;

import java.util.HashSet;
import java.util.Set;

@CapacitorPlugin(name = "EnquiryBridge")
public class EnquiryBridgePlugin extends Plugin {

    @PluginMethod
    public void syncConfig(PluginCall call) {
        String apiUrl = call.getString("apiUrl", "https://sninfra.onrender.com");
        String token = call.getString("token", "");
        JSArray seenArray = call.getArray("seenIds");

        SharedPreferences prefs = getContext().getSharedPreferences(EnquiryMonitorService.PREFS_NAME, Context.MODE_PRIVATE);
        SharedPreferences.Editor editor = prefs.edit();
        editor.putString(EnquiryMonitorService.KEY_API_URL, apiUrl);
        editor.putString(EnquiryMonitorService.KEY_TOKEN, token != null ? token : "");

        if (seenArray != null) {
            Set<String> merged = new HashSet<>();
            try {
                String existingRaw = prefs.getString(EnquiryMonitorService.KEY_SEEN_IDS, "[]");
                JSONArray existing = new JSONArray(existingRaw);
                for (int i = 0; i < existing.length(); i++) {
                    String id = existing.optString(i, "");
                    if (!id.isEmpty()) merged.add(id);
                }
            } catch (Exception ignored) {}

            for (int i = 0; i < seenArray.length(); i++) {
                String id = seenArray.optString(i, "");
                if (!id.isEmpty()) merged.add(id);
            }

            JSONArray out = new JSONArray();
            int count = 0;
            for (String id : merged) {
                if (count >= 500) break;
                out.put(id);
                count++;
            }
            editor.putString(EnquiryMonitorService.KEY_SEEN_IDS, out.toString());
        }
        editor.apply();

        if (token != null && !token.trim().isEmpty()) {
            Intent serviceIntent = new Intent(getContext(), EnquiryMonitorService.class);
            ContextCompat.startForegroundService(getContext(), serviceIntent);
        } else {
            getContext().stopService(new Intent(getContext(), EnquiryMonitorService.class));
        }

        call.resolve();
    }

    @PluginMethod
    public void stopMonitor(PluginCall call) {
        SharedPreferences prefs = getContext().getSharedPreferences(EnquiryMonitorService.PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().remove(EnquiryMonitorService.KEY_TOKEN).apply();
        getContext().stopService(new Intent(getContext(), EnquiryMonitorService.class));
        call.resolve();
    }

    @PluginMethod
    public void getInitialRoute(PluginCall call) {
        JSObject ret = new JSObject();
        String route = MainActivity.consumePendingRoute();
        ret.put("route", route != null ? route : "");
        call.resolve(ret);
    }

    public static void notifyRouteEvent(MainActivity activity, String route) {
        if (activity == null || activity.getBridge() == null) return;
        try {
            EnquiryBridgePlugin instance = (EnquiryBridgePlugin) activity.getBridge().getPlugin("EnquiryBridge").getInstance();
            if (instance != null) {
                JSObject data = new JSObject();
                data.put("route", route);
                instance.notifyListeners("openRoute", data);
            }
        } catch (Exception ignored) {}
    }
}
