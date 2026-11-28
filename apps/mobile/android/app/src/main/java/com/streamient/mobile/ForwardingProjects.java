package com.streamient.mobile;

import android.content.Context;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class ForwardingProjects {
    private static AtomicFile file(Context context) {
        return new AtomicFile(new File(context.getNoBackupFilesDir(), "forwarding-projects.json"));
    }

    static synchronized void save(Context context, JSONArray projects, String activeId) throws IOException, JSONException {
        AtomicFile file = file(context);
        if (projects.length() == 0) {
            file.delete();
            return;
        }
        JSONObject snapshot = new JSONObject().put("projects", projects).put("activeProjectId", activeId);
        FileOutputStream stream = file.startWrite();
        try {
            stream.write(snapshot.toString().getBytes(StandardCharsets.UTF_8));
            file.finishWrite(stream);
        } catch (IOException exception) {
            file.failWrite(stream);
            throw exception;
        }
    }

    static synchronized JSONObject read(Context context) throws IOException, JSONException {
        try {
            return new JSONObject(new String(file(context).readFully(), StandardCharsets.UTF_8));
        } catch (FileNotFoundException exception) {
            return new JSONObject().put("projects", new JSONArray());
        }
    }
}
