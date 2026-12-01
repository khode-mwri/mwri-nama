/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.download;

import android.content.Context;
import android.os.Environment;
import android.util.Log;
import android.webkit.MimeTypeMap;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Collection;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * File layout helpers for offline downloads.
 *
 * <p>Target directory: {@code getExternalFilesDir(Environment.DIRECTORY_MOVIES)/MwriFlix}.
 * The partial file is {@code <id>.part} and is renamed onto the final name only
 * after a successful transfer, so a half-downloaded file is never visible under
 * the user-facing name.</p>
 */
final class DownloadPaths {

    private static final String TAG = "MwriDownloadPaths";

    static final String DIR_NAME = "MwriFlix";
    static final String PART_SUFFIX = ".part";
    /** Used when the URL carries no usable extension. */
    private static final String DEFAULT_EXTENSION = "mp4";
    private static final int MAX_BASE_NAME = 80;
    private static final Pattern URL_EXTENSION =
            Pattern.compile("\\.([A-Za-z0-9]{1,5})$");
    private static final Pattern INVALID_FILENAME_CHARS =
            Pattern.compile("[\\\\/:*?\"<>|\\p{Cntrl}]");
    private static final Pattern WHITESPACE = Pattern.compile("\\s+");
    private static final Pattern TRAILING_EXTENSION =
            Pattern.compile("\\.(mkv|mp4|m4v|avi|webm|mov|ts|m2ts|flv|wmv|mp3|m4a|aac|flac|ogg|opus)$",
                    Pattern.CASE_INSENSITIVE);

    private DownloadPaths() {
    }

    /**
     * Where downloads live. External app-specific storage is preferred; the
     * internal app directory is the fallback when no external volume is mounted,
     * so an enqueue never fails just because the SD card is busy.
     */
    static File downloadsDir(Context context) {
        if (context == null) {
            return null;
        }
        File base = null;
        try {
            base = context.getExternalFilesDir(Environment.DIRECTORY_MOVIES);
        } catch (RuntimeException e) {
            Log.w(TAG, "getExternalFilesDir failed", e);
        }
        if (base == null) {
            final File internal = context.getFilesDir();
            if (internal == null) {
                return null;
            }
            base = new File(internal, "Movies");
        }
        return new File(base, DIR_NAME);
    }

    static File partFile(File dir, String id) {
        return new File(dir, id + PART_SUFFIX);
    }

    /**
     * Final file for an item: the path stored on the item when it is still
     * usable, a freshly computed unique name otherwise.
     */
    static File targetFile(File dir, DownloadItem item) {
        if (dir == null || item == null) {
            return null;
        }
        final String stored = item.getPath();
        if (stored != null && !stored.isEmpty()) {
            final File candidate = new File(stored);
            final File parent = candidate.getParentFile();
            if (parent != null && parent.isDirectory()) {
                return candidate;
            }
        }
        final File dir2 = ensureDir(dir);
        if (dir2 == null) {
            return null;
        }
        return uniqueTarget(dir2, baseNameFor(item.getTitle(), item.getUrl(), item.getId()),
                extensionFor(item.getUrl()), null);
    }

    static File ensureDir(File dir) {
        if (dir == null) {
            return null;
        }
        if (dir.isDirectory()) {
            return dir;
        }
        return dir.mkdirs() || dir.isDirectory() ? dir : null;
    }

    /**
     * @param reserved absolute paths already claimed by other queue items
     *                 (checked in addition to the filesystem).
     */
    static File uniqueTarget(File dir, String baseName, String extension,
                             Collection<String> reserved) {
        final String base = sanitizeBaseName(baseName).isEmpty() ? "video" : sanitizeBaseName(baseName);
        final String ext = extension == null || extension.isEmpty() ? DEFAULT_EXTENSION : extension;
        String candidateName = base + "." + ext;
        File candidate = new File(dir, candidateName);
        int suffix = 2;
        while (candidate.exists() || isReserved(candidate, reserved)) {
            candidateName = base + " (" + suffix + ")." + ext;
            candidate = new File(dir, candidateName);
            suffix++;
            if (suffix > 200) {
                candidate = new File(dir, base + "-" + System.currentTimeMillis() + "." + ext);
                break;
            }
        }
        return candidate;
    }

    private static boolean isReserved(File candidate, Collection<String> reserved) {
        if (reserved == null || reserved.isEmpty()) {
            return false;
        }
        final String path = candidate.getAbsolutePath();
        for (String other : reserved) {
            if (other != null && other.equals(path)) {
                return true;
            }
        }
        return false;
    }

    /** Filesystem-safe, human readable base name (extension stripped). */
    static String baseNameFor(String title, String url, String id) {
        String name = sanitizeBaseName(title);
        name = TRAILING_EXTENSION.matcher(name).replaceAll("");
        name = sanitizeBaseName(name);
        if (name.isEmpty()) {
            final String tail = lastPathSegment(url);
            name = sanitizeBaseName(tail);
            name = TRAILING_EXTENSION.matcher(name).replaceAll("");
        }
        if (name.isEmpty()) {
            name = "video-" + (id == null ? "0" : id.substring(0, Math.min(8, id.length())));
        }
        return name;
    }

    static String sanitizeBaseName(String raw) {
        if (raw == null) {
            return "";
        }
        String value = INVALID_FILENAME_CHARS.matcher(raw).replaceAll(" ");
        value = WHITESPACE.matcher(value).replaceAll(" ").trim();
        while (value.startsWith(".")) {
            value = value.substring(1).trim();
        }
        while (value.endsWith(".")) {
            value = value.substring(0, value.length() - 1).trim();
        }
        if (value.length() > MAX_BASE_NAME) {
            value = value.substring(0, MAX_BASE_NAME).trim();
        }
        return value;
    }

    /** Lower-case media extension taken from the URL path, no leading dot. */
    static String extensionFor(String url) {
        final String path = pathOf(url);
        if (path == null || path.isEmpty()) {
            return DEFAULT_EXTENSION;
        }
        final Matcher matcher = URL_EXTENSION.matcher(path);
        if (!matcher.find()) {
            return DEFAULT_EXTENSION;
        }
        final String ext = matcher.group(1).toLowerCase(Locale.US);
        return isKnownMediaExtension(ext) ? ext : DEFAULT_EXTENSION;
    }

    private static boolean isKnownMediaExtension(String ext) {
        switch (ext) {
            case "mkv":
            case "mp4":
            case "m4v":
            case "avi":
            case "webm":
            case "mov":
            case "ts":
            case "m2ts":
            case "flv":
            case "wmv":
            case "mp3":
            case "m4a":
            case "aac":
            case "flac":
            case "ogg":
            case "opus":
                return true;
            default:
                return false;
        }
    }

    private static String pathOf(String url) {
        if (url == null) {
            return "";
        }
        String value = url;
        final int hash = value.indexOf('#');
        if (hash >= 0) {
            value = value.substring(0, hash);
        }
        final int query = value.indexOf('?');
        if (query >= 0) {
            value = value.substring(0, query);
        }
        final int scheme = value.indexOf("://");
        if (scheme >= 0) {
            final int slash = value.indexOf('/', scheme + 3);
            value = slash >= 0 ? value.substring(slash) : "";
        }
        return value;
    }

    static String lastPathSegment(String url) {
        final String path = pathOf(url);
        if (path == null || path.isEmpty()) {
            return "";
        }
        final int slash = path.lastIndexOf('/');
        return slash >= 0 ? path.substring(slash + 1) : path;
    }

    static String mimeTypeFor(File file) {
        final String name = file == null ? "" : file.getName();
        final int dot = name.lastIndexOf('.');
        String ext = dot >= 0 ? name.substring(dot + 1).toLowerCase(Locale.US) : "";
        if (!ext.isEmpty()) {
            final String resolved = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (resolved != null && !resolved.isEmpty()) {
                return resolved;
            }
        }
        switch (ext) {
            case "mkv":
                return "video/x-matroska";
            case "m4v":
                return "video/x-m4v";
            case "avi":
                return "video/x-msvideo";
            case "ts":
            case "m2ts":
                return "video/mp2t";
            case "flv":
                return "video/x-flv";
            case "wmv":
                return "video/x-ms-wmv";
            case "opus":
                return "audio/opus";
            default:
                return "video/*";
        }
    }

    static long usableSpace(File dir) {
        if (dir == null) {
            return 0L;
        }
        try {
            return dir.getUsableSpace();
        } catch (RuntimeException e) {
            Log.w(TAG, "getUsableSpace failed", e);
            return 0L;
        }
    }

    static void deleteQuietly(File file) {
        if (file == null) {
            return;
        }
        try {
            if (file.exists() && !file.delete() && file.exists()) {
                Log.w(TAG, "could not delete " + file.getAbsolutePath());
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "could not delete " + file, e);
        }
    }

    /**
     * Atomically publishes {@code part} as {@code target}. A plain rename is used
     * (same directory, therefore atomic on every Android filesystem); if the
     * rename is refused we fall back to a stream copy so the user does not lose a
     * completed download.
     */
    static boolean moveIntoPlace(File part, File target) {
        if (part == null || target == null || !part.isFile()) {
            return false;
        }
        if (target.exists() && !target.delete()) {
            Log.w(TAG, "cannot replace " + target.getAbsolutePath());
            return false;
        }
        if (part.renameTo(target)) {
            return true;
        }
        Log.w(TAG, "rename failed, falling back to copy: " + part.getAbsolutePath());
        final File parent = target.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) {
            return false;
        }
        InputStream in = null;
        OutputStream out = null;
        try {
            in = new FileInputStream(part);
            out = new FileOutputStream(target);
            final byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            out.flush();
            if (out instanceof FileOutputStream) {
                ((FileOutputStream) out).getFD().sync();
            }
        } catch (IOException e) {
            Log.e(TAG, "copy fallback failed", e);
            closeQuietly(in);
            closeQuietly(out);
            deleteQuietly(target);
            return false;
        } finally {
            closeQuietly(in);
            closeQuietly(out);
        }
        deleteQuietly(part);
        return true;
    }

    static void closeQuietly(java.io.Closeable closeable) {
        if (closeable == null) {
            return;
        }
        try {
            closeable.close();
        } catch (IOException ignored) {
            // nothing useful to do while unwinding
        } catch (RuntimeException ignored) {
            // nothing useful to do while unwinding
        }
    }
}
