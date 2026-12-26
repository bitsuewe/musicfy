package com.musicfy.app;

import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeAudioPlugin.class);
        super.onCreate(savedInstanceState);

        // Enforce dark status & navigation bars with light icons, and disable edge-to-edge overlap
        Window window = getWindow();
        if (window != null) {
            int bgColor = Color.parseColor("#09090B");
            WindowCompat.setDecorFitsSystemWindows(window, true);
            window.setStatusBarColor(bgColor);
            window.setNavigationBarColor(bgColor);
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
            if (controller != null) {
                controller.setAppearanceLightStatusBars(false);
                controller.setAppearanceLightNavigationBars(false);
            }
        }

        // Physically inset the WebView wrapper below the status bar/notch and above the gesture bar
        applySystemBarInsets();

        // Handle Android hardware/gesture Back button via React Router history & overlays before minimizing
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = (getBridge() != null) ? getBridge().getWebView() : null;
                if (webView == null) {
                    moveTaskToBack(true);
                    return;
                }

                String js = "(function(){try{" +
                        "if(typeof window.__musicfyHandleBack==='function'){return window.__musicfyHandleBack();}" +
                        "var st=window.history.state;" +
                        "var path=window.location.pathname||'/';" +
                        "var isRoot=(path==='/'||path==='')&&!window.location.search;" +
                        "if((st&&typeof st.idx==='number'&&st.idx>0)||(!isRoot&&window.history.length>1)){window.history.back();return 'handled';}" +
                        "return isRoot?'exit':'handled';" +
                        "}catch(e){return 'fallback';}})()";

                webView.evaluateJavascript(js, value -> {
                    String result = (value != null) ? value.replace("\"", "").trim() : "fallback";
                    if ("handled".equals(result)) {
                        return;
                    }
                    if ("exit".equals(result)) {
                        // Minimize like Home button so background audio & Activity state survive
                        moveTaskToBack(true);
                        return;
                    }
                    if (webView.canGoBack()) {
                        webView.goBack();
                    } else {
                        moveTaskToBack(true);
                    }
                });
            }
        });

        // Request notification permission for Android 13+ (API 33+)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 101);
            }
        }

        if (getBridge() != null && getBridge().getWebView() != null) {
            WebView webView = getBridge().getWebView();
            webView.getSettings().setMediaPlaybackRequiresUserGesture(false);
            webView.getSettings().setDomStorageEnabled(true);
            webView.getSettings().setDatabaseEnabled(true);
            webView.getSettings().setJavaScriptEnabled(true);
            webView.setKeepScreenOn(false);
            webView.setBackgroundColor(Color.parseColor("#09090B"));
        }
    }

    private void applySystemBarInsets() {
        final View target = (getBridge() != null && getBridge().getWebView() != null && getBridge().getWebView().getParent() instanceof View)
                ? (View) getBridge().getWebView().getParent()
                : findViewById(android.R.id.content);

        if (target == null) return;
        final int bgColor = Color.parseColor("#09090B");
        final View contentRoot = findViewById(android.R.id.content);
        if (contentRoot != null) {
            contentRoot.setBackgroundColor(bgColor);
        }
        target.setBackgroundColor(bgColor);

        ViewCompat.setOnApplyWindowInsetsListener(target, (v, windowInsets) -> {
            Insets insets = windowInsets.getInsets(
                    WindowInsetsCompat.Type.statusBars() |
                    WindowInsetsCompat.Type.navigationBars() |
                    WindowInsetsCompat.Type.displayCutout()
            );

            ViewGroup.LayoutParams lp = v.getLayoutParams();
            if (lp instanceof ViewGroup.MarginLayoutParams) {
                ViewGroup.MarginLayoutParams mlp = (ViewGroup.MarginLayoutParams) lp;
                if (mlp.topMargin != insets.top || mlp.bottomMargin != insets.bottom || mlp.leftMargin != insets.left || mlp.rightMargin != insets.right) {
                    mlp.setMargins(insets.left, insets.top, insets.right, insets.bottom);
                    v.setLayoutParams(mlp);
                }
            } else {
                v.setPadding(insets.left, insets.top, insets.right, insets.bottom);
            }
            return WindowInsetsCompat.CONSUMED;
        });

        target.post(() -> ViewCompat.requestApplyInsets(target));
    }

    @Override
    public void onResume() {
        super.onResume();
        applySystemBarInsets();
    }

    @Override
    public void onPause() {
        super.onPause();
        // Prevent Android from freezing web audio timers when minimized or locked
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().resumeTimers();
        }
    }

    @Override
    public void onStop() {
        super.onStop();
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().resumeTimers();
        }
    }
}
