package com.streamient.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Bundle;
import android.database.Cursor;
import android.provider.OpenableColumns;
import androidx.core.content.IntentCompat;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Android Sharesheet destination; the existing MainActivity still handles direct saves. */
public class EmailForwardingActivity extends Activity {
    private String selectedProjectId;
    private Uri attachment;

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putString("selectedProjectId", selectedProjectId);
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        String action = getIntent().getAction();
        if (!Intent.ACTION_SEND.equals(action)) {
            showMessage("Share one whole email as an .eml file to forward it.");
            return;
        }
        try {
            attachment = emailAttachment(getIntent());
        } catch (IOException | RuntimeException exception) {
            showMessage("Share one whole email as an .eml file to forward it.");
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

    private static boolean emailType(String type) {
        return "message/rfc822".equalsIgnoreCase(type) || "application/eml".equalsIgnoreCase(type) || "application/x-eml".equalsIgnoreCase(type);
    }

    private boolean emailDocument(Uri uri, String envelope) {
        String type = getContentResolver().getType(uri);
        // A wildcard is a resolver hint. Only a concrete matching provider type identifies the shared item.
        if (!emailType(envelope)) return emailType(type) && ClipDescription.compareMimeTypes(type.toLowerCase(Locale.ROOT), envelope.toLowerCase(Locale.ROOT));
        if (emailType(type)) return true;
        if (type != null && !"application/octet-stream".equalsIgnoreCase(type)) return false;
        try (Cursor cursor = getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor == null || !cursor.moveToFirst()) return false;
            String name = cursor.getString(0);
            return name != null && name.toLowerCase(Locale.ROOT).endsWith(".eml");
        }
    }

    private Uri emailAttachment(Intent source) throws IOException {
        String envelope = source.getType();
        boolean wildcard = "*/*".equals(envelope) || "message/*".equalsIgnoreCase(envelope) || "application/*".equalsIgnoreCase(envelope);
        if (!wildcard && !emailType(envelope)) throw new IOException("Expected email MIME type");
        Uri attachment = IntentCompat.getParcelableExtra(source, Intent.EXTRA_STREAM, Uri.class);
        ClipData clip = source.getClipData();
        if (clip != null) {
            if (clip.getItemCount() != 1) throw new IOException("Expected one email attachment");
            Uri clipUri = clip.getItemAt(0).getUri();
            if (clipUri == null || (attachment != null && !attachment.equals(clipUri))) throw new IOException("Inconsistent email attachment");
            attachment = clipUri;
        }
        if (attachment == null) throw new IOException("Missing email attachment");
        StreamientFileReaderPlugin.requireSharedUri(this, attachment);
        if (!emailDocument(attachment, envelope)) throw new IOException("Expected a whole email");
        return attachment;
    }

    private void openDraft(String address) {
        try {
            Intent source = getIntent();
            Intent draft = new Intent(Intent.ACTION_SEND).setType("message/rfc822")
                // Some mail apps reuse the last compose task for ACTION_SEND unless each draft is a new document.
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_DOCUMENT | Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
                .putExtra(Intent.EXTRA_STREAM, attachment);
            draft.setClipData(ClipData.newRawUri("Email", attachment));
            draft.putExtra(Intent.EXTRA_EMAIL, new String[] { address });
            CharSequence subject = source.getCharSequenceExtra(Intent.EXTRA_SUBJECT);
            if (subject == null) subject = source.getCharSequenceExtra(Intent.EXTRA_TITLE);
            if (subject != null) draft.putExtra(Intent.EXTRA_SUBJECT, subject.toString());
            CharSequence body = source.getCharSequenceExtra(Intent.EXTRA_TEXT);
            if (body != null) draft.putExtra(Intent.EXTRA_TEXT, body.toString());
            startActivity(chooseMailApp(draft, Uri.fromParts("mailto", address, null)));
            finish();
        } catch (ActivityNotFoundException exception) {
            showMessage("Install or enable an email app that can compose this message.");
        } catch (RuntimeException exception) {
            showMessage("Unable to open the shared email in a draft.");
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
