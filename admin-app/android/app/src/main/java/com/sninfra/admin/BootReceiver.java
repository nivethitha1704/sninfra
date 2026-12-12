package com.sninfra.admin;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

import androidx.core.content.ContextCompat;

public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            return;
        }
        SharedPreferences prefs = context.getSharedPreferences(EnquiryMonitorService.PREFS_NAME, Context.MODE_PRIVATE);
        String token = prefs.getString(EnquiryMonitorService.KEY_TOKEN, "");
        if (token != null && !token.trim().isEmpty()) {
            ContextCompat.startForegroundService(context, new Intent(context, EnquiryMonitorService.class));
        }
    }
}
