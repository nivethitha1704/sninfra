package com.sninfra.admin;

import android.content.Intent;
import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static String pendingRoute = null;

    public static String consumePendingRoute() {
        String r = pendingRoute;
        pendingRoute = null;
        return r;
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(EnquiryBridgePlugin.class);
        super.onCreate(savedInstanceState);
        handleIntentRoute(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntentRoute(intent);
    }

    private void handleIntentRoute(Intent intent) {
        if (intent == null) return;
        String route = intent.getStringExtra("openRoute");
        if (route != null && !route.isEmpty()) {
            pendingRoute = route;
            EnquiryBridgePlugin.notifyRouteEvent(this, route);
        }
    }
}
