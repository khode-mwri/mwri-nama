/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Copyright (C) 2026 MwriFlix — https://mwri.app
 */

package app.mwri.flix.download;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * A single entry of the offline download queue.
 *
 * <p>Instances are mutable, but they are only ever mutated while the
 * {@link DownloadStatusStore} monitor is held. Anything handed to another
 * thread, to WorkManager or to the web layer must be a {@link #copy()}, so a
 * reader can never observe a half-updated item.</p>
 */
public final class DownloadItem {

    /** Waiting for a download slot / for its constraints to be met. */
    public static final String STATE_QUEUED = "QUEUED";
    /** Bytes are being transferred right now. */
    public static final String STATE_RUNNING = "RUNNING";
    /** Stopped by the user (or by the system); the partial file is kept. */
    public static final String STATE_PAUSED = "PAUSED";
    /** Complete; {@link #getPath()} points at the final file. */
    public static final String STATE_DONE = "DONE";
    /** Terminal failure (404, disk full, ...); a partial file may remain. */
    public static final String STATE_FAILED = "FAILED";
    /** Terminal, and the partial file has been deleted. */
    public static final String STATE_CANCELED = "CANCELED";

    private final String id;

    private String url = "";
    private String title = "";
    private String movieId = "";
    private String posterUrl = "";
    private String quality = "";
    private String kind = "";
    private String state = STATE_QUEUED;
    private String path = "";
    private String error = "";
    private long bytes;
    private long total;
    private boolean wifiOnly;
    private long createdAt;
    private long updatedAt;

    public DownloadItem(String id) {
        this.id = id == null ? "" : id;
        final long now = System.currentTimeMillis();
        this.createdAt = now;
        this.updatedAt = now;
    }

    private DownloadItem(DownloadItem other) {
        this.id = other.id;
        this.url = other.url;
        this.title = other.title;
        this.movieId = other.movieId;
        this.posterUrl = other.posterUrl;
        this.quality = other.quality;
        this.kind = other.kind;
        this.state = other.state;
        this.path = other.path;
        this.error = other.error;
        this.bytes = other.bytes;
        this.total = other.total;
        this.wifiOnly = other.wifiOnly;
        this.createdAt = other.createdAt;
        this.updatedAt = other.updatedAt;
    }

    /** Deep, immutable-in-practice snapshot for cross-thread use. */
    public DownloadItem copy() {
        return new DownloadItem(this);
    }

    public String getId() {
        return id;
    }

    public String getUrl() {
        return url;
    }

    void setUrl(String value) {
        this.url = value == null ? "" : value;
    }

    public String getTitle() {
        return title;
    }

    void setTitle(String value) {
        this.title = value == null ? "" : value;
    }

    public String getMovieId() {
        return movieId;
    }

    void setMovieId(String value) {
        this.movieId = value == null ? "" : value;
    }

    public String getPosterUrl() {
        return posterUrl;
    }

    void setPosterUrl(String value) {
        this.posterUrl = value == null ? "" : value;
    }

    public String getQuality() {
        return quality;
    }

    void setQuality(String value) {
        this.quality = value == null ? "" : value;
    }

    public String getKind() {
        return kind;
    }

    void setKind(String value) {
        this.kind = value == null ? "" : value;
    }

    public String getState() {
        return state;
    }

    void setState(String value) {
        this.state = value == null || value.isEmpty() ? STATE_QUEUED : value;
    }

    public String getPath() {
        return path;
    }

    void setPath(String value) {
        this.path = value == null ? "" : value;
    }

    public String getError() {
        return error;
    }

    void setError(String value) {
        this.error = value == null ? "" : value;
    }

    public long getBytes() {
        return bytes;
    }

    void setBytes(long value) {
        this.bytes = Math.max(0L, value);
    }

    public long getTotal() {
        return total;
    }

    void setTotal(long value) {
        this.total = Math.max(0L, value);
    }

    public boolean isWifiOnly() {
        return wifiOnly;
    }

    void setWifiOnly(boolean value) {
        this.wifiOnly = value;
    }

    public long getCreatedAt() {
        return createdAt;
    }

    public long getUpdatedAt() {
        return updatedAt;
    }

    void touch() {
        this.updatedAt = System.currentTimeMillis();
    }

    /** 0..100, or 0 while the total size is still unknown. */
    public int percent() {
        if (state != null && STATE_DONE.equals(state)) {
            return 100;
        }
        if (total <= 0L) {
            return 0;
        }
        final long p = (bytes * 100L) / total;
        if (p < 0L) {
            return 0;
        }
        return (int) Math.min(100L, p);
    }

    public boolean isActive() {
        return STATE_QUEUED.equals(state) || STATE_RUNNING.equals(state) || STATE_PAUSED.equals(state);
    }

    public boolean isTerminal() {
        return STATE_DONE.equals(state) || STATE_FAILED.equals(state) || STATE_CANCELED.equals(state);
    }

    public JSONObject toJson() throws JSONException {
        final JSONObject o = new JSONObject();
        o.put("id", id);
        o.put("url", url);
        o.put("title", title);
        o.put("movieId", movieId);
        o.put("posterUrl", posterUrl);
        o.put("quality", quality);
        o.put("kind", kind);
        o.put("state", state);
        o.put("path", path);
        o.put("error", error);
        o.put("bytes", bytes);
        o.put("total", total);
        o.put("wifiOnly", wifiOnly);
        o.put("createdAt", createdAt);
        o.put("updatedAt", updatedAt);
        return o;
    }

    /**
     * Rebuilds an item from persisted JSON.
     *
     * @return the item, or {@code null} when the payload has no usable id.
     */
    public static DownloadItem fromJson(JSONObject o) {
        if (o == null) {
            return null;
        }
        final String id = trimToEmpty(o.optString("id", ""));
        if (id.isEmpty()) {
            return null;
        }
        final DownloadItem item = new DownloadItem(id);
        item.setUrl(o.optString("url", ""));
        item.setTitle(o.optString("title", ""));
        item.setMovieId(o.optString("movieId", ""));
        item.setPosterUrl(o.optString("posterUrl", ""));
        item.setQuality(o.optString("quality", ""));
        item.setKind(o.optString("kind", ""));
        item.setState(o.optString("state", STATE_QUEUED));
        item.setPath(o.optString("path", ""));
        item.setError(o.optString("error", ""));
        item.setBytes(o.optLong("bytes", 0L));
        item.setTotal(o.optLong("total", 0L));
        item.setWifiOnly(o.optBoolean("wifiOnly", false));
        final long created = o.optLong("createdAt", 0L);
        final long updated = o.optLong("updatedAt", 0L);
        item.createdAt = created > 0L ? created : item.createdAt;
        item.updatedAt = updated > 0L ? updated : item.createdAt;
        return item;
    }

    private static String trimToEmpty(String value) {
        return value == null ? "" : value.trim();
    }

    @Override
    public String toString() {
        return "DownloadItem{" + id + ", " + state + ", " + bytes + "/" + total + "}";
    }
}
