package com.yu.companion;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

public class MainActivity extends Activity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER);
        root.setBackgroundColor(Color.parseColor("#0B0714"));
        root.setPadding(80, 60, 80, 60);

        TextView title = new TextView(this);
        title.setText("YouTube Unchanged Companion");
        title.setTextColor(Color.parseColor("#FF5FD2"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 30);
        title.setGravity(Gravity.CENTER);
        root.addView(title);

        TextView status = new TextView(this);
        status.setText("Discord Rich Presence service for the YouTube Unchanged Android TV app.\n\nKeep this companion installed. It listens only on 127.0.0.1:8100 and stores Discord tokens privately in this app.\n\n1. Open YouTube Unchanged\n2. Settings > YouTube Unchanged Settings > Discord Rich Presence > Discord Account > Connect Discord Account\n3. Sign in to Discord in the browser that opens, then return to YouTube Unchanged.");
        status.setTextColor(Color.parseColor("#E8DDF9"));
        status.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18);
        status.setGravity(Gravity.CENTER);
        status.setPadding(0, 28, 0, 36);
        root.addView(status, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        Button openApp = new Button(this);
        openApp.setText("Open YouTube Unchanged");
        openApp.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                Intent launch = getPackageManager().getLaunchIntentForPackage("io.gh.reisxd.tizentube.cobalt");
                if (launch != null) {
                    launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(launch);
                }
            }
        });
        root.addView(openApp);

        Button restart = new Button(this);
        restart.setText("Restart Companion Service");
        restart.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                startService(new Intent(MainActivity.this, CompanionService.class));
            }
        });
        root.addView(restart);

        setContentView(root);
        startService(new Intent(this, CompanionService.class));
    }

    @Override
    protected void onResume() {
        super.onResume();
        startService(new Intent(this, CompanionService.class));
    }
}
