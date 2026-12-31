package com.streamient.mobile;

import android.content.ClipData;
import android.content.Context;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.provider.OpenableColumns;
import android.util.AtomicFile;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.PluginMethod;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Comparator;
import java.util.UUID;

@CapacitorPlugin(name = "StreamientFileReader")
public class StreamientFileReaderPlugin extends Plugin {
    private static final int MAX_CHUNK_BYTES = 20_000_000;

    @PluginMethod
    public void androidVersion(PluginCall call) {
        call.resolve(new JSObject().put("sdk", Build.VERSION.SDK_INT));
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return;
        getBridge().execute(() -> {
            try {
                saveShare(intent);
                getActivity().runOnUiThread(() -> {
                    if (getActivity().getIntent() == intent) getActivity().setIntent(new Intent(Intent.ACTION_MAIN));
                });
                notifyListeners("shareAvailable", new JSObject());
            } catch (Exception exception) {
                notifyListeners("shareAvailable", new JSObject().put("error", "Unable to copy the shared item."), true);
            }
        });
    }

    @PluginMethod
    public void setForwardingProjects(PluginCall call) {
        try {
            ForwardingProjects.save(getContext(), call.getArray("projects", new JSArray()), call.getString("activeProjectId", ""));
            call.resolve();
        } catch (Exception exception) {
            call.reject("Unable to update forwarding projects", exception);
        }
    }

    @PluginMethod
    public void getPendingShares(PluginCall call) {
        try {
            JSArray shares = new JSArray();
            File[] folders = incomingFolder().listFiles();
            if (folders != null) {
                Arrays.sort(folders, Comparator.comparingLong(File::lastModified).thenComparing(File::getName));
                for (File folder : folders) {
                    if (!validId(folder.getName())) continue;
                    File metadata = new File(folder, "share.json");
                    if (metadata.isFile()) {
                        JSObject share = new JSObject(new String(new AtomicFile(metadata).readFully(), StandardCharsets.UTF_8));
                        shares.put(share);
                    }
                }
            }
            call.resolve(new JSObject().put("shares", shares));
        } catch (Exception exception) {
            call.reject("Unable to load pending shares", exception);
        }
    }

    @PluginMethod
    public void acknowledgeShare(PluginCall call) {
        String id = call.getString("id", "");
        if (!validId(id)) { call.reject("Invalid share ID"); return; }
        try {
            File folder = new File(incomingFolder(), id);
            deleteIfPresent(new File(folder, "share.json"));
            removeEmptyFolder(folder);
            call.resolve();
        } catch (IOException exception) {
            call.reject("Unable to acknowledge the shared item", exception);
        }
    }

    @PluginMethod
    public void removeSharedFile(PluginCall call) {
        try {
            Uri uri = Uri.parse(call.getString("uri", ""));
            String filename = uri.getScheme() == null ? uri.toString() : ("file".equals(uri.getScheme()) ? uri.getPath() : null);
            if (filename != null && !filename.isEmpty()) {
                File file = new File(filename).getCanonicalFile();
                File folder = file.getParentFile();
                if (folder != null && incomingFolder().getCanonicalFile().equals(folder.getParentFile()) && validId(folder.getName()) && file.getName().equals("document")) {
                    deleteIfPresent(file);
                    removeEmptyFolder(folder);
                }
            }
            call.resolve();
        } catch (IOException exception) {
            call.reject("Unable to remove the shared copy", exception);
        }
    }

    private void saveShare(Intent intent) throws Exception {
        ClipData clip = intent.getClipData();
        ClipData.Item clipItem = clip != null && clip.getItemCount() > 0 ? clip.getItemAt(0) : null;
        Uri clipUri = clipItem == null ? null : clipItem.getUri();
        boolean isClipLink = clipUri != null && ("https".equalsIgnoreCase(clipUri.getScheme()) || "http".equalsIgnoreCase(clipUri.getScheme()));
        Uri uri = sharedUri(intent, isClipLink ? null : clipUri);
        CharSequence body = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        if (body == null && clipItem != null) body = clipItem.getText();
        CharSequence subject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT);
        CharSequence title = intent.getCharSequenceExtra(Intent.EXTRA_TITLE);
        if (uri == null && !isClipLink && (body == null || body.toString().trim().isEmpty()) && (subject == null || subject.toString().trim().isEmpty())) throw new IOException("Empty share");

        String id = UUID.randomUUID().toString();
        File folder = new File(incomingFolder(), id);
        if (!folder.mkdirs()) throw new IOException("Unable to create share folder");
        File destination = new File(folder, "document");
        AtomicFile metadata = new AtomicFile(new File(folder, "share.json"));
        try {
            JSArray files = new JSArray();
            if (uri != null) {
                ContentResolver resolver = getContext().getContentResolver();
                String name = sharedName(resolver, uri);
                String mimeType = resolver.getType(uri);
                if (mimeType == null || mimeType.equals("application/octet-stream")) mimeType = intent.getType();
                try (InputStream input = resolver.openInputStream(uri); FileOutputStream output = new FileOutputStream(destination)) {
                    if (input == null) throw new IOException("Unable to open shared document");
                    byte[] buffer = new byte[64 * 1024];
                    int count;
                    while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
                }
                files.put(new JSObject().put("uri", Uri.fromFile(destination).toString()).put("name", name).put("mimeType", mimeType == null ? "application/octet-stream" : mimeType));
            }
            JSArray texts = new JSArray();
            if (body != null) texts.put(body.toString());
            JSArray links = new JSArray();
            if (isClipLink) links.put(clipUri.toString());
            boolean email = "message/rfc822".equalsIgnoreCase(intent.getType()) || intent.hasExtra(Intent.EXTRA_EMAIL);
            JSObject share = new JSObject().put("id", id).put("createdAt", System.currentTimeMillis()).put("title", title != null ? title.toString() : subject != null ? subject.toString() : "")
                .put("subject", subject == null ? "" : subject.toString()).put("email", email).put("texts", texts).put("links", links).put("files", files);
            FileOutputStream output = metadata.startWrite();
            try {
                output.write(share.toString().getBytes(StandardCharsets.UTF_8));
                metadata.finishWrite(output);
            } catch (Exception exception) {
                metadata.failWrite(output);
                throw exception;
            }
        } catch (Exception exception) {
            metadata.delete();
            deleteIfPresent(destination);
            removeEmptyFolder(folder);
            throw exception;
        }
    }

    @SuppressWarnings("deprecation")
    private Uri sharedUri(Intent intent, Uri clipUri) throws IOException {
        Uri uri = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
            : intent.getParcelableExtra(Intent.EXTRA_STREAM);
        if (uri == null) uri = clipUri;
        return uri == null ? null : requireSharedUri(getContext(), uri);
    }

    static Uri requireSharedUri(Context context, Uri uri) throws IOException {
        if (!ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) || uri.getAuthority() == null) throw new IOException("Unsupported shared URI");
        if (context.getPackageName().concat(".fileprovider").equals(uri.getAuthority())) throw new IOException("App-private shared URI");
        ProviderInfo provider = context.getPackageManager().resolveContentProvider(uri.getAuthority(), 0);
        if (provider != null && context.getPackageName().equals(provider.packageName)) throw new IOException("App-private shared URI");
        if (context.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED) throw new IOException("Shared URI lacks read permission");
        return uri;
    }

    private String sharedName(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null) {
                    String clean = name.replace('\\', '/');
                    clean = clean.substring(clean.lastIndexOf('/') + 1).replaceAll("[\\p{Cntrl}]", "").trim();
                    if (!clean.isEmpty() && !clean.equals(".") && !clean.equals("..")) return clean;
                }
            }
        } catch (RuntimeException exception) {
            // Document providers can grant reads without providing metadata.
        }
        return "Shared document";
    }

    private File incomingFolder() {
        return new File(getContext().getNoBackupFilesDir(), "Incoming");
    }

    private static boolean validId(String id) {
        return id.matches("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}");
    }

    private static void deleteIfPresent(File file) throws IOException {
        if (file.exists() && !file.delete()) throw new IOException("Unable to delete shared file");
    }

    private static void removeEmptyFolder(File folder) throws IOException {
        String[] entries = folder.list();
        if (entries != null && entries.length == 0) deleteIfPresent(folder);
    }

    @PluginMethod
    public void stat(PluginCall call) {
        String rawUri = call.getString("uri", "");
        try {
            long size = resolveSize(rawUri);
            if (size < 0) {
                call.reject("The shared file size is unavailable");
                return;
            }
            JSObject result = new JSObject();
            result.put("size", size);
            call.resolve(result);
        } catch (Exception exception) {
            call.reject("Unable to inspect the shared file", exception);
        }
    }

    @PluginMethod
    public void readChunk(PluginCall call) {
        String rawUri = call.getString("uri", "");
        long offset = call.getLong("offset", 0L);
        int requestedLength = call.getInt("length", 0);
        if (offset < 0 || requestedLength < 1 || requestedLength > MAX_CHUNK_BYTES) {
            call.reject("Invalid chunk range");
            return;
        }
        try (InputStream input = openInput(rawUri)) {
            skipFully(input, offset);
            byte[] buffer = new byte[requestedLength];
            int total = 0;
            while (total < requestedLength) {
                int read = input.read(buffer, total, requestedLength - total);
                if (read < 0) break;
                total += read;
            }
            byte[] value = total == buffer.length ? buffer : Arrays.copyOf(buffer, total);
            JSObject result = new JSObject();
            result.put("data", Base64.encodeToString(value, Base64.NO_WRAP));
            result.put("bytesRead", total);
            call.resolve(result);
        } catch (Exception exception) {
            call.reject("Unable to read the shared file", exception);
        }
    }

    private InputStream openInput(String rawUri) throws Exception {
        Uri uri = Uri.parse(rawUri);
        if (uri.getScheme() == null || "file".equals(uri.getScheme())) return new FileInputStream(uri.getScheme() == null ? rawUri : uri.getPath());
        InputStream input = getContext().getContentResolver().openInputStream(uri);
        if (input == null) throw new IllegalArgumentException("Shared URI cannot be opened");
        return input;
    }

    private long resolveSize(String rawUri) throws Exception {
        Uri uri = Uri.parse(rawUri);
        if (uri.getScheme() == null || "file".equals(uri.getScheme())) return new File(uri.getScheme() == null ? rawUri : uri.getPath()).length();
        try (ParcelFileDescriptor descriptor = getContext().getContentResolver().openFileDescriptor(uri, "r")) {
            if (descriptor != null && descriptor.getStatSize() >= 0) return descriptor.getStatSize();
        }
        try (Cursor cursor = getContext().getContentResolver().query(uri, new String[] { OpenableColumns.SIZE }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) return cursor.getLong(0);
        }
        return -1;
    }

    private void skipFully(InputStream input, long bytes) throws Exception {
        long remaining = bytes;
        while (remaining > 0) {
            long skipped = input.skip(remaining);
            if (skipped > 0) {
                remaining -= skipped;
                continue;
            }
            if (input.read() < 0) throw new IllegalArgumentException("Chunk offset exceeds the shared file");
            remaining--;
        }
    }
}
