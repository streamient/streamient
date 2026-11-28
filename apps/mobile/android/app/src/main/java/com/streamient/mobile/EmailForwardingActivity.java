package com.streamient.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Bundle;
import android.text.TextUtils;
import androidx.core.content.IntentCompat;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Android Sharesheet destination; the existing MainActivity still handles direct saves. */
public class EmailForwardingActivity extends Activity {
    private String selectedProjectId;

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putString("selectedProjectId", selectedProjectId);
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        String action = getIntent().getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            finish();
            return;
        }
        try {
            JSONObject snapshot = ForwardingProjects.read(this);
            JSONArray projects = snapshot.getJSONArray("projects");
            if (projects.length() == 0) {
                showMessage("Open Streamient and sign in to a project with email forwarding enabled.");
                return;
            }
            String[] names = new String[projects.length()];
            String[] addresses = new String[names.length];
            String[] ids = new String[names.length];
            selectedProjectId = state == null ? snapshot.optString("activeProjectId") : state.getString("selectedProjectId", snapshot.optString("activeProjectId"));
            int active = 0;
            for (int index = 0; index < names.length; index++) {
                JSONObject project = projects.getJSONObject(index);
                names[index] = project.getString("name");
                addresses[index] = project.getString("address");
                ids[index] = project.getString("id");
                if (ids[index].equals(selectedProjectId)) active = index;
            }
            AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle("Choose a Streamient project")
                .setSingleChoiceItems(names, active, (ignored, which) -> selectedProjectId = ids[which])
                .setNegativeButton(android.R.string.cancel, (ignored, which) -> finish())
                .setPositiveButton("Open email draft", (selected, which) -> {
                    int index = ((AlertDialog) selected).getListView().getCheckedItemPosition();
                    openDraft(addresses[index]);
                })
                .setOnCancelListener(ignored -> finish()).create();
            dialog.show();
        } catch (IOException | JSONException exception) {
            showMessage("Open Streamient to refresh the list of projects.");
        }
    }

    private void showMessage(String message) {
        new AlertDialog.Builder(this).setTitle(R.string.email_forwarding).setMessage(message)
            .setPositiveButton(android.R.string.ok, (ignored, which) -> finish())
            .setOnCancelListener(ignored -> finish()).show();
    }

    private void openDraft(String address) {
        try {
            Intent source = getIntent();
            Set<String> paragraphs = new LinkedHashSet<>();
            Set<Uri> streams = new LinkedHashSet<>();
            CharSequence text = source.getCharSequenceExtra(Intent.EXTRA_TEXT);
            if (text != null) paragraphs.add(text.toString());
            if (Intent.ACTION_SEND_MULTIPLE.equals(source.getAction())) {
                ArrayList<CharSequence> texts = source.getCharSequenceArrayListExtra(Intent.EXTRA_TEXT);
                if (texts != null) for (CharSequence value : texts) if (value != null) paragraphs.add(value.toString());
                ArrayList<Uri> uris = IntentCompat.getParcelableArrayListExtra(source, Intent.EXTRA_STREAM, Uri.class);
                if (uris != null) streams.addAll(uris);
            } else {
                Uri uri = IntentCompat.getParcelableExtra(source, Intent.EXTRA_STREAM, Uri.class);
                if (uri != null) streams.add(uri);
            }
            ClipData clip = source.getClipData();
            if (clip != null) {
                for (int index = 0; index < clip.getItemCount(); index++) {
                    ClipData.Item item = clip.getItemAt(index);
                    if (item.getText() != null) paragraphs.add(item.getText().toString());
                    Uri uri = item.getUri();
                    if (uri == null) continue;
                    if ("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme())) {
                        paragraphs.add(uri.toString());
                    } else {
                        streams.add(uri);
                    }
                }
            }

            String body = TextUtils.join("\n\n", paragraphs);
            CharSequence subject = source.getCharSequenceExtra(Intent.EXTRA_SUBJECT);
            if (subject == null) subject = source.getCharSequenceExtra(Intent.EXTRA_TITLE);
            Uri mailto = Uri.fromParts("mailto", address, null);
            Intent draft;
            if (streams.isEmpty()) {
                String query = new Uri.Builder().appendQueryParameter("subject", subject == null ? "" : subject.toString())
                    .appendQueryParameter("body", body).build().getEncodedQuery();
                draft = new Intent(Intent.ACTION_SENDTO, Uri.parse(mailto + "?" + query));
            } else {
                ArrayList<Uri> attachments = new ArrayList<>(streams);
                for (Uri uri : attachments) StreamientFileReaderPlugin.requireSharedUri(this, uri);
                String type = source.getType();
                draft = new Intent(attachments.size() == 1 ? Intent.ACTION_SEND : Intent.ACTION_SEND_MULTIPLE)
                    .setType(type == null ? "*/*" : type).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                if (attachments.size() == 1) draft.putExtra(Intent.EXTRA_STREAM, attachments.get(0));
                else draft.putParcelableArrayListExtra(Intent.EXTRA_STREAM, attachments);
                ClipData grants = ClipData.newRawUri("Attachment", attachments.get(0));
                for (int index = 1; index < attachments.size(); index++) grants.addItem(new ClipData.Item(attachments.get(index)));
                draft.setClipData(grants);
            }
            draft.putExtra(Intent.EXTRA_EMAIL, new String[] { address });
            if (subject != null) draft.putExtra(Intent.EXTRA_SUBJECT, subject.toString());
            if (!body.isEmpty()) draft.putExtra(Intent.EXTRA_TEXT, body);
            startActivity(streams.isEmpty() ? draft : chooseMailApp(draft, mailto));
            finish();
        } catch (ActivityNotFoundException exception) {
            showMessage("Install or enable an email app that can compose this message.");
        } catch (IOException | RuntimeException exception) {
            showMessage("Unable to open the shared content in an email draft.");
        }
    }

    private Intent chooseMailApp(Intent draft, Uri mailto) {
        // Limit attachment sharing to actual mail apps and respect the default mail app when possible.
        PackageManager manager = getPackageManager();
        Intent email = new Intent(Intent.ACTION_SENDTO, mailto);
        ResolveInfo preferred = manager.resolveActivity(email, PackageManager.MATCH_DEFAULT_ONLY);
        Set<String> packages = new LinkedHashSet<>();
        for (ResolveInfo handler : manager.queryIntentActivities(email, PackageManager.MATCH_DEFAULT_ONLY)) {
            packages.add(handler.activityInfo.packageName);
        }
        List<Intent> choices = new ArrayList<>();
        for (String name : packages) {
            Intent choice = new Intent(draft).setPackage(name);
            if (choice.resolveActivity(manager) == null) continue;
            if (preferred != null && name.equals(preferred.activityInfo.packageName)) return choice;
            choices.add(choice);
        }
        if (choices.isEmpty()) throw new ActivityNotFoundException();
        Intent first = choices.remove(0);
        if (choices.isEmpty()) return first;
        return Intent.createChooser(first, "Choose email app").putExtra(Intent.EXTRA_INITIAL_INTENTS, choices.toArray(new Intent[0]));
    }
}
