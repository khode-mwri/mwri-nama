package app.mwri.flix;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

import app.mwri.flix.download.MwriDownloadPlugin;
import app.mwri.flix.player.MwriPlayerPlugin;
import app.mwri.flix.secure.MwriSecurePlugin;

/**
 * MwriFlix Android shell.
 *
 * Plugins must be registered BEFORE super.onCreate(), because BridgeActivity
 * builds the plugin registry during its own onCreate().
 */
public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(MwriPlayerPlugin.class);
        registerPlugin(MwriDownloadPlugin.class);
        registerPlugin(MwriSecurePlugin.class);

        super.onCreate(savedInstanceState);
    }
}
