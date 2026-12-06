package com.t3band.approver;

import android.app.Activity;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.xiaomi.xms.wearable.Status;
import com.xiaomi.xms.wearable.Wearable;
import com.xiaomi.xms.wearable.auth.AuthApi;
import com.xiaomi.xms.wearable.auth.Permission;
import com.xiaomi.xms.wearable.exception.AppNotInstalledException;
import com.xiaomi.xms.wearable.exception.DeviceDisconnectedException;
import com.xiaomi.xms.wearable.exception.PermissionDeniedException;
import com.xiaomi.xms.wearable.exception.SignatureVerifyFailedException;
import com.xiaomi.xms.wearable.message.MessageApi;
import com.xiaomi.xms.wearable.node.Node;
import com.xiaomi.xms.wearable.node.NodeApi;
import com.xiaomi.xms.wearable.tasks.Task;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.function.Consumer;

public final class ProbeActivity extends Activity {
    private final Button[] actions = new Button[3];
    private TextView logView;
    private ScrollView scroll;
    private NodeApi nodes;
    private AuthApi auth;
    private MessageApi messages;
    private String nodeId;
    private String listeningNode;
    private int counter;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        nodes = Wearable.getNodeApi(getApplicationContext());
        auth = Wearable.getAuthApi(getApplicationContext());
        messages = Wearable.getMessageApi(getApplicationContext());

        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        int inset = Math.round(16 * getResources().getDisplayMetrics().density);
        layout.setPadding(inset, inset, inset, inset);
        actions[0] = addButton(layout, "1. 查询已连接手环 (NodeApi)", () -> runOperation(this::discover));
        actions[1] = addButton(layout, "2. 检查/申请互联权限 (AuthApi)", () -> runOperation(this::authorize));
        actions[2] = addButton(layout, "3. 开启监听 + 发送 PING (MessageApi)", () -> runOperation(this::ping));
        addButton(layout, "清空日志", () -> logView.setText(""));

        scroll = new ScrollView(this);
        logView = new TextView(this);
        logView.setTextIsSelectable(true);
        scroll.addView(logView);
        layout.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(layout);
        setBusy(false);
    }

    private Button addButton(LinearLayout layout, String label, Runnable action) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setOnClickListener(view -> action.run());
        layout.addView(button);
        return button;
    }

    private void runOperation(Runnable operation) {
        setBusy(true);
        operation.run();
    }

    private void setBusy(boolean busy) {
        actions[0].setEnabled(!busy);
        actions[1].setEnabled(!busy && nodeId != null);
        actions[2].setEnabled(!busy && nodeId != null);
    }

    private void discover() {
        nodeId = null;
        if (listeningNode == null) {
            queryNodes();
        } else {
            observe("removeListener", messages.removeListener(listeningNode), ignored -> {
                listeningNode = null;
                queryNodes();
            });
        }
    }

    private void queryNodes() {
        log("getConnectedNodes 请求中…");
        observe("getConnectedNodes", nodes.getConnectedNodes(), this::selectNode);
    }

    private void selectNode(List<Node> found) {
        log("getConnectedNodes 成功，设备数=" + found.size());
        if (!found.isEmpty()) {
            Node selected = found.get(0);
            for (Node node : found) {
                log("设备 id=" + node.id + " name=" + node.name);
                String name = String.valueOf(node.name).toLowerCase(Locale.ROOT).replace(" ", "");
                if (name.contains("band10pro") || name.contains("手环10pro")) {
                    selected = node;
                }
            }
            nodeId = selected.id;
            log("已选中 " + selected.name + " (" + nodeId + ")");
        }
        setBusy(false);
    }

    private void authorize() {
        String target = nodeId;
        log("checkPermission DEVICE_MANAGER 请求中…");
        observe("checkPermission", auth.checkPermission(target, Permission.DEVICE_MANAGER), granted -> {
            log("checkPermission DEVICE_MANAGER = " + granted);
            if (granted) {
                setBusy(false);
                return;
            }
            log("requestPermission DEVICE_MANAGER 请求中…");
            observe("requestPermission", auth.requestPermission(target, Permission.DEVICE_MANAGER), permissions -> {
                log("requestPermission 已授权=" + Arrays.toString(permissions));
                setBusy(false);
            });
        });
    }

    private void ping() {
        String target = nodeId;
        if (target.equals(listeningNode)) {
            sendPing(target);
            return;
        }
        log("addListener 请求中…");
        messages.addListener(target, (source, bytes) -> log("接收 " + source + " ("
                + bytes.length + " 字节) " + new String(bytes, StandardCharsets.UTF_8)))
                .addOnSuccessListener(this::runOnUiThread, ignored -> {
                    if (isDestroyed()) {
                        messages.removeListener(target);
                        return;
                    }
                    listeningNode = target;
                    log("addListener 成功");
                    sendPing(target);
                })
                .addOnFailureListener(this::runOnUiThread, error -> fail("addListener", error));
    }

    private void sendPing(String target) {
        int number = ++counter;
        String payload = "{\"t\":\"ping\",\"n\":" + number + "}";
        log("发送 " + payload);
        observe("sendMessage PING #" + number, messages.sendMessage(target, payload.getBytes(StandardCharsets.UTF_8)),
                ignored -> {
                    log("sendMessage PING #" + number + " 成功，等待手环回复");
                    setBusy(false);
                });
    }

    private <T> void observe(String operation, Task<T> task, Consumer<T> success) {
        task.addOnSuccessListener(this::runOnUiThread, result -> {
            if (!isDestroyed()) success.accept(result);
        }).addOnFailureListener(this::runOnUiThread, error -> fail(operation, error));
    }

    private void fail(String operation, Exception error) {
        if (isDestroyed()) return;
        // SDK 1.4 converts these Status values to typed exceptions and drops the original code.
        Status status = null;
        if (error instanceof AppNotInstalledException) status = Status.RESULT_PACKAGE_NOT_INSTALLED;
        if (error instanceof DeviceDisconnectedException) status = Status.RESULT_DISCONNECTED;
        if (error instanceof PermissionDeniedException) status = Status.RESULT_PERMISSION_DENIED;
        if (error instanceof SignatureVerifyFailedException) status = Status.RESULT_SIGNATURE_VERIFY_FAILED;
        log(operation + " 失败" + (status == null ? "" : " code=" + status.getCode()) + " " + error);
        setBusy(false);
    }

    private void log(String line) {
        runOnUiThread(() -> {
            if (isDestroyed()) return;
            logView.append(line + "\n");
            scroll.post(() -> scroll.fullScroll(View.FOCUS_DOWN));
        });
    }

    @Override
    protected void onDestroy() {
        if (listeningNode != null) messages.removeListener(listeningNode);
        super.onDestroy();
    }
}
